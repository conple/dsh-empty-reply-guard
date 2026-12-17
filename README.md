# dsh-empty-reply-guard

用 DSH 的 `llm/stream` 瀑布流给每一次模型调用加一道保险：**如果这次调用只写了思考（reasoning），没有可见正文、也没有工具调用，就在同一轮里静默重发同一条请求**（默认最多 2 次）。

要求：DSH **0.2.0 及以上**（`llm/stream` 瀑布流自 0.2.0 起提供；实测桌面 0.2.3-alpha.2、手机 0.2.2-rc.2）。

## 它解决什么

DSH 自带的 `EMPTY_RESPONSE` 分类只覆盖「一个 content block 都没有」的完成；而实际遇到的空回复往往带着一段 reasoning，于是流正常结束，用户只看到一条空消息。这个插件就在适配器之上补上这一判定。

## 机制

- 挂在 `llm/stream` 上，每次调用结束时统计：有没有非空白 `text-delta` / `text` block、有没有 `tool-call`、reasoning 累计长度。
- 正常调用：除 `finish` 外的 chunk 全部实时透传，流式体验不变；`finish` 在判定后原样交出。
- 判定为空：丢弃这次 `finish`，再调用一次 `llm.stream(options)`。cordis 的瀑布流 `next` 是**一次性**的（第二次调用会抛 `next() called multiple times`），所以重发必须走一次新的 `llm/stream` dispatch——它会新建 `next` 并真正再发一次模型请求。
- 用一个以请求对象为键的 `WeakMap` 记住剩余重发次数，递归深度因此被限制在 `maxRetries` 以内，也避免了自己拦截到自己造成无限递归。
- 重发产生的 chunk 会带索引偏移，避免和上一次的 block 索引撞车。
- 插件每次加载成功会先往日志写一行 `{"event":"armed",...}`，用来确认它真的挂上了（不用等空回复）。
- **思考打转**：除了「结束后判空」，插件还在流式过程中盯着 reasoning。如果最近 `loopWindowChars` 个字符里，某一行重复出现 ≥ `loopMinRepeat` 次、且重复行占全部非空行的比例 ≥ `loopRepeatRatio`（默认 **10%**，可自己调），就判定为打转：**立刻切掉这条流，再用同一条请求重新发起一次**（`{"event":"loop-cut",...}`）。只在还没有可见正文、也没有工具调用时动手，次数由 `maxLoopCuts` 限制。默认值偏向「宁可早切」；想保守一点就把 `loopRepeatRatio` 往上调（0.5 相当于旧版行为），或直接 `loopGuard: false` 关掉。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `maxRetries` | `2` | 最多补发几次（0–5） |
| `minReasoningChars` | `32` | reasoning 少于这个长度不算空回复 |
| `logFile` | `auto` | 每次判定追加一行 JSON；`auto` = `$DSH_HOME/empty-reply-guard.jsonl`，留空则只打控制台 |
| `maxLogBytes` | `2097152` | 日志超过这个字节数就转存成 `<logFile>.1`（只留一代）；`0` 关闭轮转 |
| `fallbackText` | 空 | 重试用尽仍空时注入的可见文本（中性文案，例如「（这次没有生成正文，可以再问一次。）」）；留空则不注入 |
| `loopGuard` | `true` | 思考打转时切流重发 |
| `loopWindowChars` | `1200` | 判打转时回看的 reasoning 字符数（200–20000） |
| `loopMinLines` | `8` | 窗口内非空行少于此数不判打转 |
| `loopMinRepeat` | `5` | 某一行至少重复这么多次才算 |
| `loopRepeatRatio` | `0.1` | 重复行占窗口内非空行的最低比例（0.01–1；`0.1` = 10%） |
| `maxLoopCuts` | `1` | 每次调用最多切几次（0–3） |
| `loopSteer` | `true` | 切流后重发时，在请求末尾追加一条提示，把重复的那行告诉模型（作用于该次请求的副本；原请求不改）。设成 `false` 回到「原样重发」 |
| `dirtyTextDetect` | `true` | 只观测：回复正文里若有一行**整行就是**残留标记（`Good.`、`输出。` 这类），或**以 `end.` 结尾**，记一条 `dirty-text`；只是提到标记的句子（带反引号/表格/加粗）不算。**不改输出、不重发** |
| `stripTailMarkers` | `["end."]` | 可见正文**结尾**若是这些标记之一，就在送到界面前剥掉（连同前面的空白）。只动尾部；正文中间的 `Good. Short.` 不碰。`[]` 关闭剥离 |
| `stripHoldbackChars` | `16` | 流式输出时扣住的尾部字符数（0..64）。扣住这几字才能在句尾识别出标记；不足时按最长标记自动加长 |
| `testForceEmptyAttempts` | `0` | **仅测试用**：假装前 N 次是空的 |

## 日志事件

| event | 含义 |
|---|---|
| `armed` | 插件挂载成功（每次 DSH 启动一条） |
| `retry` | 判定空回复，重发一次 |
| `loop-cut` | 判定思考打转，切流并重发 |
| `recovered` | 重发那次拿到了正文（救回来了）；`via` 说明是靠 `retry` 还是 `loop-cut`，`elapsedMs` 是整条链的耗时 |
| `reasoning-only-accepted` | 次数用尽仍只有思考（或已中止），按原样接受 |
| `fallback-injected` | 接受的同时按 `fallbackText` 补了一句可见文本（这时看到的那句话是插件写的，不是模型写的） |
| `dirty-text` | 正文里发现了残留的思考标记（`markers` 列出命中的几行，`preview` 是正文前 80 字）。**只记录，不改输出、不重发** |

同一次模型调用的所有事件共享一个 `episode` 编号，所以「一次失败有没有被救回」不用人工配对：

```bash
grep '"event":"recovered"' ~/.dsh/empty-reply-guard.jsonl | wc -l
grep '"event":"loop-cut"' ~/.dsh/empty-reply-guard.jsonl | wc -l
```

> 调灵敏度的经验：`loopMinRepeat` 是**主闸门**，`loopRepeatRatio` 一般不起决定作用。2026-12-06 手机端 37 次真实打转，触发时 `topLineCount` 全部恰好等于 5——也就是说都是「某一行第 5 次出现」那一下触发的。想更早拦就降 `loopMinRepeat`，想更保守就加它。

## 已知边界

- 重发用的是同一条请求；如果模型反复只思考不写正文，最多补发 `maxRetries` 次后按原样结束。
- 失败那次尝试的 reasoning 已经实时发出，会保留在同一条消息里（重发成功时消息里可能看到两段思考）。
- 只处理 `finish.reason.kind === "stop"` 的情况；`error` / `aborted` / `max-tokens` 不重发。
- 用户主动中止（`options.signal.aborted`）时不重发。
- 打转判定只看「短行高频重复」这一种形态；纯长段落反复、或每次只改一两个字的循环，命中率会下降。
- 切流会丢弃这次已经流出的一半思考（它本来就停在那儿了），随后重新发起请求；`maxLoopCuts` 用尽后不再切，交给结束后的空回复判定。
- 打转判定只数**含字母/数字/汉字**的行；纯标点、括号、代码块符号（`}`、`});`、` ``` `）会被忽略——JSON/代码写多了不算卡住。
- `dirty-text` 只是旁听：它不改输出、不触发重发，也不占用 `maxRetries` / `maxLoopCuts` 的预算。它看到的是**剥离前**的原文——`stripTailMarkers` 已经把句尾的 `end.` 去掉时，`dirty-text` 仍会记一条，用来继续追踪「模型还在不在吐」。
- `stripTailMarkers` 只剥**句尾**的完整标记：正文中间的 `Good. Short.`、段落中间的 `end.` 不碰；一条回复如果本来就以 `end.` 结尾会被误削（概率低）。剥离生效时正文最后若干个字符要等块结束才显示（`stripHoldbackChars`，默认 16），流式观感有轻微延迟。
- 开启 `loopSteer` 时，那条提示只加进**本次重发的请求副本**，原请求不受影响；但有的模型会先解释一句「我没有重复」再继续，这一句也算输出，未必划算——所以默认开着（多回一句的代价很小）；想和「原样重发」对比就把 `loopSteer` 设成 `false`，两种模式靠 `loop-cut` 事件里的 `steer` 字段区分。
