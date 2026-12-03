# dsh-empty-reply-guard

用 DSH 的 `llm/stream` 瀑布流给每一次模型调用加一道保险：**如果这次调用只写了思考（reasoning），没有可见正文、也没有工具调用，就在同一轮里静默重发同一条请求**（默认最多 2 次）。

> A DeepSeek Harness Host plugin: when one model call ends with reasoning but no visible reply, re-issue the same request from inside the `llm/stream` waterfall (up to 2 retries by default). Built and tested against DSH `0.2.3-alpha.2`.

## 安装

这是一个普通 DSH bundle（Host-only，无依赖、无构建）：

1. 把整个目录放到本地任意位置；
2. 在 DSH 的 **Plugins** 页选择「Add plugin」并指向该目录（或让 `plugin_manager` 用 `install_bundle` 安装本地目录）；
3. 插件行出现「空回复重发」即生效，默认配置已可用。

也可以在 profile 里用本地 link 安装：

```powershell
dsh plugin --profile <profile> add C:\path\to\dsh-empty-reply-guard
```

然后确认 `package.json` 的 `dsh.profile.bundles` 里出现了 `dsh-empty-reply-guard`。

## 开发 / 测试

```powershell
node test/guard.test.mjs
```

测试不依赖 DSH 运行时，用假的 `llm` 服务模拟嵌套 dispatch。

## 它解决什么

DSH 自带的 `EMPTY_RESPONSE` 分类只覆盖「一个 content block 都没有」的完成；而实际遇到的空回复往往带着一段 reasoning，于是流正常结束，用户只看到一条空消息。这个插件就在适配器之上补上这一判定。

## 机制

- 挂在 `llm/stream` 上，每次调用结束时统计：有没有非空白 `text-delta` / `text` block、有没有 `tool-call`、reasoning 累计长度。
- 正常调用：除 `finish` 外的 chunk 全部实时透传，流式体验不变；`finish` 在判定后原样交出。
- 判定为空：丢弃这次 `finish`，再调用一次 `llm.stream(options)`。cordis 的瀑布流 `next` 是**一次性**的（第二次调用会抛 `next() called multiple times`），所以重发必须走一次新的 `llm/stream` dispatch——它会新建 `next` 并真正再发一次模型请求。
- 用一个以请求对象为键的 `WeakMap` 记住剩余重发次数，递归深度因此被限制在 `maxRetries` 以内，也避免了自己拦截自己造成无限递归。
- 重发产生的 chunk 会带索引偏移，避免和上一次的 block 索引撞车。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `maxRetries` | `2` | 最多补发几次（0–5） |
| `minReasoningChars` | `32` | reasoning 少于这个长度不算空回复 |
| `logFile` | `auto` | 每次判定追加一行 JSON；`auto` = `$DSH_HOME/empty-reply-guard.jsonl`，留空则只打控制台 |
| `testForceEmptyAttempts` | `0` | **仅测试用**：假装前 N 次是空的 |

## 已知边界

- 重发用的是同一条请求；如果模型反复只思考不写正文，最多补发 `maxRetries` 次后按原样结束。
- 失败那次尝试的 reasoning 已经实时发出，会保留在同一条消息里（重发成功时消息里可能看到两段思考）。
- 只处理 `finish.reason.kind === "stop"` 的情况；`error` / `aborted` / `max-tokens` 不重发。
- 用户主动中止（`options.signal.aborted`）时不重发。
