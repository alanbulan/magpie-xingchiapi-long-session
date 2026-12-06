# 星辰 / Omini / Chatflow 长会话 · MagPie 中间件

仅处理实际供应商 **`xingchiapi`（星辰）、`omini`（Omini）与 `chatflow`（Chatflow）** 的 **OpenAI Responses / Anthropic Messages** 请求，与 CASA Gemini 插件独立。默认在完整输入达到 **95 个 assistant 连续段**时归档旧记录，使出站原生输出段维持在阈值以下。

**0.3.2** 将同一保护扩展到 Chatflow（实际 ID 为 `chatflow`）。沿用原插件、两种协议适配器及默认 95 段阈值，保留星辰与 Omini 支持。已有安装从 MagPie 原插件页面更新即可；不改供应商地址、模型路由、上下文边界、压缩阈值或流式设置。验证范围见 [Chatflow 供应商扩展](docs/Chatflow供应商扩展.md)。

**0.3.1** 将同一保护扩展到 Omini，按 MagPie 实际供应商 ID 精确匹配；原有星辰支持保留，其他供应商与 Chat / Gemini 协议不处理。无需复制插件或调整供应商地址、模型路由、上下文边界、压缩阈值和流式设置。原包名、入口文件、归档标记及诊断状态键保持兼容，已有 GitHub 安装可直接更新。Omini 专项验证与限制见 [Omini 供应商扩展](docs/Omini供应商扩展.md)。

**0.3.0 正式版** 增加 Anthropic Messages 适配器，处理 Claude Code / Claude Desktop 的完整 `messages`，保留当前工具调用与结果配对、当前 thinking/signature、图片、文档、工具发现和不透明状态；系统提示、工具定义、推理强度、输出上限和响应流不变。默认启用 Anthropic 处理，可用 `anthropicEnabled: false` 关闭。

本地 Node／Bun 各143项和同版 moejs 引擎9项通过；100 / 120 段候选路径的真实 Claude Code 工具调用与执行成功，但94段边界样本、188段媒体与工具闭环样本仍收到上游 `refusal`，早期方案也发生过超时。**过滤原因没有定位，因此不能声称所有安全拒绝或工具问题已经解决。** 本版发布完整适配器及已验证修复，同时保留失败样本与复验方法，详见 [Anthropic 长会话与工具诊断](docs/Anthropic长会话与工具诊断.md)。

**0.2.0 是对历史故障的统一重构。** 分类、依赖分析、容量规划、编码和配置各自分离；Goal、子代理、工具发现、图片结果及未知扩展不再各自触发整单旁路。完整测试方法和实际安装状态见 [整体审计与验收](docs/整体审计与验收.md)。旧版的成功与失败证据仍保留在 [历史验收记录](docs/验收记录.md)。

0.2.0 的历史验收：Node／Bun各109项、moejs 7项及GitHub CI通过；9份固定历史快照的151个高轮数窗口全部可处理、逐项还原无误。当时已从MagPie前端通过GitHub更新，随后17项未经预归档的实际backend流式请求通过，包括100轮图片结果的最早图像识别、约550万字符、临界点及两个分支的工具闭环。运行源码提交`0322536`；这些是 Responses 历史证据，不代替 0.3.0 的 Anthropic 验收，也不证明用户业务任务已恢复。

这是出站请求的**结构归档**，不是调用 Codex 的 `/compact`，也不请求模型生成摘要。客户端保留完整原始历史，内置容量压缩照常工作。插件不控制 Goal 预算，不恢复已停下的任务。

## 处理方式

```text
(xingchiapi、omini 或 chatflow) + responses/input 或 anthropic/messages 完整数组
              │
       外壳与内容分类
              │
      输出段 / 工具 / 引用依赖图
              │
      固定批次 + 实际容量规划
              │
   历史资料编码 + 原生媒体附件 + 原生状态岛
              │
      再分析：段数、配对、问题计数与预算
              │
           原通道发送
```

- 只导出 `onProvider`，按入口仅修改 `input` 或 `messages`。模型、工具定义、`instructions` / `system`、推理强度、输出上限、`stream`、用量和响应事件由原链路处理。
- 普通旧记录完整编码为 user 历史资料；正文不摘要、不截断，参数字符串不重新序列化。可逐条解包核对原记录。
- system/developer、工具发现定义、`additional_tools`、具名 Goal 上下文、compaction 及不透明状态保持原生。
- 当前窗口、未完成或跨编码单元的调用、引用目标及其相关调用／结果保持原生；同段并行工具一起保护。
- 旧的已完成图片、文件、音频结果允许归档其记录外壳，媒体块仍按原数据作为原生输入发送。确定的位置映射支持完整还原；不会把 Base64 放进 JSON 文字冒充图像。
- 未知／异常项保持原生，其依赖不被拆开；其他安全部分继续归档。插件不修造非法参数，也不声称上游必然接受原本非法的记录。
- 默认字符预算从 200 万调整为 **800 万 UTF-16 字符**，覆盖本次历史中约 524 万字符的有效窗口；仍核验编码后大小，不删正文来凑预算。

## 95 段如何生效

以下阶梯表描述 Responses。Anthropic 在达到阈值后滚动归档所有可完成的旧单元，相邻归档资料共享一个 user 消息外壳，至少保留最近 `keepRecentRuns` 段和相关原生状态；不会只降低 assistant 数、却留下很多归档消息。

这里数的是实际完整 input 的 **assistant 连续段**，不是 HTTP 次数、工具数或 token 数。连续 message／reasoning／工具调用属于一个输出段，用户输入、子代理来信和工具结果形成边界。没有上游计数查询接口，未知外壳按保守方式计数。

普通完整文本／工具历史的常规批次为 94 段：

| 完整历史段数 | 出站原生段数 |
| ---: | ---: |
| 94 | 94，尚不归档 |
| 95 | 1 |
| 100 | 6 |
| 188 | 94 |
| 189 | 1 |

有原生状态岛时，不能只套用这张表。规划器根据**实际可归档段数**提前扩展下一批，确保改写后低于 95；不会等到固定下一批才处理。每个原始输出段形成独立的确定编码单元，追加新单元不会合并重写此前单元。迟到结果仍保护原调用；新增加的引用或客户端修改历史可能改变所需保护范围。

每个请求从自身历史推导计划，无跨会话全局计数，无磁盘状态。重试不重复累加；父子代理交错不会串用轮数。客户端 compact 后，以新的完整 input 自然重计。

## 安装、更新与停用

在 MagPie「插件 → 安装」中使用 GitHub 来源：

```text
https://github.com/alanbulan/magpie-xingchiapi-long-session
```

稳定版安装标识为 `github:alanbulan/magpie-xingchiapi-long-session`，稳定分支和 `v0.3.2` 正式 Release 包含星辰、Omini 与 Chatflow 支持。已有安装在 MagPie 插件页面通过 GitHub 来源更新即可，不需要重复安装。确认插件类型为中间件、入口为 `onProvider`，并在 MagPie 中启用网关中间件功能。

这是 **middleware-only** 包：没有 `main`／`exports`、Bun 常驻宿主、本地 HTTP 桥、第三方运行依赖或安装脚本。安装无需改供应商地址或模型设置；停用后不再变换请求，不会留下端口或端点恢复问题。

开发及实际宿主契约已核对 MagPie **0.1.5225**：其 `moejs v0.1.0` 与开发引擎测试一致。更新包版本、实际加载源码以及实际请求验收分开检查，不能仅凭界面版本宣称生效。

## 配置

```json
{
  "activateAtRuns": 95,
  "keepRecentRuns": 1,
  "maxInputItems": 20000,
  "maxInputCharacters": 8000000,
  "dryRun": false,
  "diagnostics": false,
  "anthropicEnabled": true
}
```

`activateAtRuns < 100`，`keepRecentRuns < activateAtRuns`。字符预算不是 token 上下文上限，修改预算不会触发 Codex 容量压缩。若旧配置显式写了 200 万，升级包不会替你覆盖该自定义值；应按实际宿主能力调整。

`dryRun` 仅诊断。`diagnostics` 输出固定原因及结构计数，不打印正文、工具参数、ID、图像、路径或密钥。高轮数未能变换时仍警告；成功保护原生异常岛时通过 `preservedIssues`／`issueCounts` 报告，不把原错误伪装为已修好。完整配置见 `config.schema.json`。

## 开发与复验

```sh
npm test
npm run test:bun
npm run test:engine
npm run pack:check
```

GitHub Actions 在 Node 24／26、Bun 1.4.5 和固定 moejs 引擎上验证。Actions 引用固定到已核对的提交；CI 不含任何 Key，不自动发送付费请求或安装到用户电脑。

本地只读回放：

```sh
node scripts/inspect.mjs < request.json
node scripts/inspect.mjs --anthropic < messages-request.json
node scripts/replay-history.mjs 本机scope.json 脱敏结果.json
```

scope 为 `[{"path":"本机日志路径","bytes":快照字节数}]`，可附 `agentPath` 标记分支。回放遇 `compacted.replacement_history` 重置有效历史，再追加新记录；不把全文件误当一个窗口，不读快照之后的活动内容，不写回会话日志。不要提交 scope 或业务请求。

真实流式验收需要显式设置 `XINGCHI_BASE_URL`、`XINGCHI_API_KEY` 和可选的 `XINGCHI_MODEL`。通过本机 MagPie 的实际 Codex 入口时，Base URL 使用 `http://127.0.0.1:端口/backend-api/codex`，模型使用 `xingchiapi/gpt-6.1-sol`：

```sh
# 默认发送原始完整历史，由实际安装的中间件处理。
npm run probe:integration
npm run probe:subagents

# 仅开发阶段显式预转换；不能据此声称安装生效。
npm run probe:integration -- --prepare
```

整体脚本最多 10 次请求，覆盖 94／95／96／99／100、原生岛的下一批临界点、100 次图片结果的最早图像识别、约 550 万字符、必填工具参数和结果回传。子代理脚本另有 7 次交错分支验收。均为合成历史，不创建真实子代理，不执行 shell、不读写业务文件。默认失败即停止，不通过自动重试掩盖失败。

## 能力边界

JSON 完整可还原不等于原生角色、加密推理状态或模型理解绝对等价。旧 assistant/tool 被表示为 user 历史资料；当前与相关原生状态仍保留。媒体资源是否有效由上游判断，插件不下载、解码或伪造资源。

仅支持 Responses 的完整 `input` 或 Anthropic 的完整 `messages` 数组；字符串 input、`previous_response_id`／`conversation` 服务端续接、Chat / Gemini 协议不改。不可归档状态过多、原始或编码后超预算、宿主钩子超时仍可能无法保护；MagPie 对钩子错误采用 fail-open，插件不能强行指挥客户端 `/compact`。这些边界会报告，不能保证任意 Goal 无限运行。

`stop_reason: refusal` 与明确的轮数错误分别处理。插件不会删掉安全分类提示、伪造成功、把 `tool_choice: none` 强改为可调用，也不能保证模型不再声称“工具被禁用”。应核查真实请求中的工具定义、工具选择以及上游返回，不能只凭模型正文判断工具权限。

首次归档及必要的新引用保护会改变前缀。插件不估算缓存、不伪造 `cached_tokens`，计费只看原始上游 usage。Responses 真流式保留，早期非流式测试失败的历史记录也保留，未声称同步链路已经解决。
