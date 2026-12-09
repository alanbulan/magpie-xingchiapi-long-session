# 星辰 / Omini / Chatflow 长会话与模型校验 · MagPie 中间件

默认处理实际供应商 **`xingchiapi`（星辰）、`omini`（Omini）与 `chatflow`（Chatflow）** 的 **OpenAI Responses / Anthropic Messages** 请求。**0.6.0** 增加供应商与模型范围配置、Responses 输出项保护、持久窗口计数，以及可选的 Codex 原生压缩信号。

默认的结构归档模式在 **95 个 assistant 连续段或 95 个 Responses 模型输出项**时触发。思考、助手消息、工具调用和条目引用分别计入输出项，因此 34 段但已有 102 项的工具密集历史也能提前处理。Anthropic 继续按连续段归档，工具与签名思考保护沿用原算法。

需要让 Codex 生成摘要、实际缩短上下文时，在原插件选项中合并 `{"codexCompaction":"usage-signal"}`。此模式默认关闭：它通过把成功响应的 `usage.total_tokens` 提高到 1,000,000,000 来触发下一次采样前的压缩，**会影响客户端 total token 显示**。原输入、输出和缓存用量字段不变。用法、恢复条件与验证见 [双计数与原生压缩](docs/双计数与原生压缩.md)。

**0.5.0** 默认开启响应模型校验：例如本次向上游请求 `gpt-6.1-sol`，上游却声明 `gpt-5.6-luna`，插件会拒收该响应。流式首个业务事件中的模型不匹配时，正文、工具调用及完成事件均不下发；下次请求恢复匹配即放行。整包响应不匹配时替换为错误对象。缺少可核对的模型身份也拒收；有明确同模型快照别名时可配置精确白名单。同时将图片编码依赖升级为 `sharp@0.35.6`，修复旧版所带原生图像库的已知漏洞。

**本功能是响应拒收。** 每次仍需向上游发请求才能知道实际模型；没有跨请求停发、后台恢复探测或自动重试，不能避免检测请求的计费。MagPie 0.1.5560 的响应中间件保留 HTTP 状态和 SSE `event:` 名，Anthropic 客户端可能显示流未完成，整包仍为 HTTP 200 + 错误对象；不要依赖 HTTP 状态判断拒收。完整行为、恢复方式和宿主限制见 [替代模型响应拒收](docs/替代模型响应拒收.md)。

**0.4.0** 增加内联图片字节预算保护：对三家实际供应商的 Responses / Anthropic 请求处理当前及历史图片，默认超过 1 MiB 才尝试压到 900 KiB。优先无损重压，再保留分辨率转 JPEG（4:4:4，质量 90 起）；真的透明图片保持 PNG。仅改变图片编码，不摘要或删除图片、不改工具调用、模型或流式设置。新增 Bun 异步编码钩子及固定 `sharp@0.34.5` 依赖；只改源码版本不代表已加载。详见 [图片字节预算](docs/图片字节预算.md)。

**0.3.2** 将同一保护扩展到 Chatflow（实际 ID 为 `chatflow`）。沿用原插件、两种协议适配器及默认 95 段阈值，保留星辰与 Omini 支持。已有安装从 MagPie 原插件页面更新即可；不改供应商地址、模型路由、上下文边界、压缩阈值或流式设置。验证范围见 [Chatflow 供应商扩展](docs/Chatflow供应商扩展.md)。

**0.3.1** 将同一保护扩展到 Omini，按 MagPie 实际供应商 ID 精确匹配；原有星辰支持保留，其他供应商与 Chat / Gemini 协议不处理。无需复制插件或调整供应商地址、模型路由、上下文边界、压缩阈值和流式设置。原包名、入口文件、归档标记及诊断状态键保持兼容，已有 GitHub 安装可直接更新。Omini 专项验证与限制见 [Omini 供应商扩展](docs/Omini供应商扩展.md)。

**0.3.0 正式版** 增加 Anthropic Messages 适配器，处理 Claude Code / Claude Desktop 的完整 `messages`，保留当前工具调用与结果配对、当前 thinking/signature、图片、文档、工具发现和不透明状态；系统提示、工具定义、推理强度、输出上限和响应流不变。默认启用 Anthropic 处理，可用 `anthropicEnabled: false` 关闭。

本地 Node／Bun 各143项和同版 moejs 引擎9项通过；100 / 120 段候选路径的真实 Claude Code 工具调用与执行成功，但94段边界样本、188段媒体与工具闭环样本仍收到上游 `refusal`，早期方案也发生过超时。**过滤原因没有定位，因此不能声称所有安全拒绝或工具问题已经解决。** 本版发布完整适配器及已验证修复，同时保留失败样本与复验方法，详见 [Anthropic 长会话与工具诊断](docs/Anthropic长会话与工具诊断.md)。

**0.2.0 是对历史故障的统一重构。** 分类、依赖分析、容量规划、编码和配置各自分离；Goal、子代理、工具发现、图片结果及未知扩展不再各自触发整单旁路。完整测试方法和实际安装状态见 [整体审计与验收](docs/整体审计与验收.md)。旧版的成功与失败证据仍保留在 [历史验收记录](docs/验收记录.md)。

0.2.0 的历史验收：Node／Bun各109项、moejs 7项及GitHub CI通过；9份固定历史快照的151个高轮数窗口全部可处理、逐项还原无误。当时已从MagPie前端通过GitHub更新，随后17项未经预归档的实际backend流式请求通过，包括100轮图片结果的最早图像识别、约550万字符、临界点及两个分支的工具闭环。运行源码提交`0322536`；这些是 Responses 历史证据，不代替 0.3.0 的 Anthropic 验收，也不证明用户业务任务已恢复。

默认模式执行出站请求的**结构归档**，正文仍完整发送，体积可能因 JSON 转义增大。可选原生模式由 Codex 生成摘要，旧正文不再逐字保留。两种模式都不控制 Goal 预算。

## 结构归档的处理方式

```text
命中 providers/origins 与 models 范围 + responses/input 或 anthropic/messages 完整数组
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

- 同步 `onRequest` 接收异步图片候选并立即移除内部交接字段、还原原图；`onProvider` 按实际供应商仅修改 `input` 或 `messages`，并记录本次尝试的模型身份。模型、工具定义、`instructions` / `system`、推理强度、输出上限和 `stream` 由原链路处理；默认模式保留上游用量，可选原生模式仅在触发时提高 `total_tokens`；`onEvent` / `onResponse` 优先拒收替代模型，再处理可选压缩信号。
- 普通旧记录完整编码为 user 历史资料；正文不摘要、不截断，参数字符串不重新序列化。可逐条解包核对原记录。
- system/developer、工具发现定义、`additional_tools`、具名 Goal 上下文、compaction 及不透明状态保持原生。
- 当前窗口、未完成或跨编码单元的调用、引用目标及其相关调用／结果保持原生；同段并行工具一起保护。
- 旧的已完成图片、文件、音频结果允许归档其记录外壳，媒体块仍作为原生输入发送。0.4 的超限图片可先重编码；归档可还原的是重编码后的记录，不再承诺超限图片像素/字节无损。文件、音频和未处理图片保持原数据；不会把 Base64 放进 JSON 文字冒充图像。
- 未知／异常项保持原生，其依赖不被拆开；其他安全部分继续归档。插件不修造非法参数，也不声称上游必然接受原本非法的记录。
- 默认字符预算从 200 万调整为 **800 万 UTF-16 字符**，覆盖本次历史中约 524 万字符的有效窗口；仍核验编码后大小，不删正文来凑预算。

## 95 段如何生效

以下阶梯表描述 Responses。Anthropic 在达到阈值后滚动归档所有可完成的旧单元，相邻归档资料共享一个 user 消息外壳，至少保留最近 `keepRecentRuns` 段和相关原生状态；不会只降低 assistant 数、却留下很多归档消息。

归档器分别计算实际完整 input 的 **assistant 连续段**和 **模型输出项**。段数不是 HTTP 次数或 token 数。连续 message／reasoning／工具调用属于一个输出段，用户输入、子代理来信和工具结果形成边界。没有上游计数查询接口，未知外壳按保守方式计数。

普通完整文本／工具历史的常规批次为 94 段：

| 完整历史段数 | 出站原生段数 |
| ---: | ---: |
| 94 | 94，尚不归档 |
| 95 | 1 |
| 100 | 6 |
| 188 | 94 |
| 189 | 1 |

这张表适用于每段一个输出项的普通历史。多项输出或有原生状态岛时，需要同时检查段数和输出项数。规划器根据**实际可归档段数**提前扩展下一批，确保改写后低于 95；不会等到固定下一批才处理。每个原始输出段形成独立的确定编码单元，追加新单元不会合并重写此前单元。迟到结果仍保护原调用；新增加的引用或客户端修改历史可能改变所需保护范围。

结构归档仍从每次完整历史推导计划；另外，Bun 钩子按网关 key ID、线程 ID 和窗口 ID 持久记录请求尝试。失败和客户端重试不退回计数，MagPie 内部的供应商回退不重复累加。父子线程隔离，用历史回复组补算中途安装或重启期间的计数。只有新窗口才从该窗口历史重新开始；发出压缩信号不会清零。

## 安装、更新与停用

在 MagPie「插件 → 安装」中使用 GitHub 来源：

```text
https://github.com/alanbulan/magpie-xingchiapi-long-session
```

安装标识仍为 `github:alanbulan/magpie-xingchiapi-long-session`，默认分支 `main` 提供 **0.6.0** 源码。已有安装由用户在 MagPie 插件页面通过原 GitHub 来源更新，不需要重复安装；`responseModelGuard` 默认开启，`codexCompaction` 默认关闭。提交、推送和 CI 均不会替换本机已安装目录，也不会自动改插件选项。

这是 **middleware + async hooks** 包：没有 `main`／`exports` 供应商入口，不新建本地 HTTP 桥或端口；图片编码在 Magpie 的 Bun 宿主执行，唯一运行依赖为固定版本 `sharp@0.35.6`，没有安装脚本。更新后应加载异步 `onRequest` / `onResponse` 和同步 `onRequest` / `onProvider` / `onEvent` / `onResponse`，并启用 Magpie 网关中间件。模型校验使用同步钩子，不依赖图片编码或异步预算。

**更新后还需设置异步预算：** 在原插件 options 中保留已有配置，再合并 `{"gatewayTimeoutMs":30000,"imageCompression":true}`。仅包内默认值不足以改变宿主的 1 秒默认预算；30 秒是允许的上限，不是每次请求固定延迟。停用整个插件后不再变换请求；不要只关内置 JS middleware 却保留图片钩子。具体宿主配置限制、质量边界和验证范围见 [图片字节预算](docs/图片字节预算.md)。

响应中间件契约已按 MagPie **0.1.5560** 官方源码核对，开发引擎沿用 `moejs v0.1.0`。更新包版本、实际加载源码以及实际请求验收分开检查，不能仅凭界面版本宣称生效。

## 配置

```json
{
  "activateAtRuns": 95,
  "keepRecentRuns": 1,
  "maxInputItems": 20000,
  "maxInputCharacters": 8000000,
  "dryRun": false,
  "diagnostics": false,
  "anthropicEnabled": true,
  "imageCompression": true,
  "maxImageBytes": 1048576,
  "imageTargetBytes": 921600,
  "imageMinQuality": 82,
  "imageMinEdge": 1280,
  "gatewayTimeoutMs": 30000,
  "responseModelGuard": true,
  "responseModelAliases": {},
  "providers": ["xingchiapi", "omini", "chatflow"],
  "origins": [],
  "models": [],
  "turnLimit": 95,
  "modelItemLimit": 95,
  "historyRecovery": true,
  "codexCompaction": "off"
}
```

`activateAtRuns < 100`，`keepRecentRuns < activateAtRuns`。字符预算不是 token 上下文上限，修改预算不会触发 Codex 容量压缩。若旧配置显式写了 200 万，升级包不会替你覆盖该自定义值；应按实际宿主能力调整。

`dryRun` 仅诊断，不写计数、不改请求或响应。`diagnostics` 输出固定原因、请求次数、输出项数、窗口状态、JSON UTF-8 前后字节数与图片编码结果，不打印正文、工具参数、ID、图像、路径或密钥。高轮数未能变换时仍警告；成功保护原生异常岛时通过 `preservedIssues`／`issueCounts` 报告，不把原错误伪装为已修好。完整配置见 `config.schema.json`。

`providers` 与 `origins` 按 OR 匹配，再由 `models` 精确筛选实际上游模型；空 `models` 表示全部模型。供应商范围统一作用于归档、图片、模型校验和压缩信号。origin 不带 `/v1` 等路径；默认只启用原来的三家 ID，不自动添加 CASA。

`responseModelGuard: false` 可单独关闭模型拒收，归档与图片预算继续使用原配置。`dryRun: true` 不拒收响应；`anthropicEnabled: false` 同时关闭 Anthropic 的归档、图片替换及模型拒收。模型别名白名单以 `供应商ID/上游请求模型` 为键，只填写已经核实的同一模型 ID；插件不会把 `mini`、旧代模型或任意日期后缀自动当作同一模型。

## 开发与复验

```sh
npm test
npm run test:bun
npm run test:engine
npm run pack:check
npm run test:native
```

GitHub Actions 在 Node 24／26、Bun 1.4.5 和固定 moejs 引擎上验证。Actions 引用固定到已核对的提交；CI 不含任何 Key，不自动发送付费请求或安装到用户电脑。

`test:native` 需本机已有 `codex`、`magpie`、`bun`，使用临时配置和本地固定响应上游验证压缩、窗口切换和继续回复；不调用云模型，详见 [原生压缩验收](docs/双计数与原生压缩.md#验证)。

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

JSON 完整可还原不等于原生角色、加密推理状态或模型理解绝对等价。旧 assistant/tool 被表示为 user 历史资料；当前与相关原生状态仍保留。媒体资源是否有效最终由上游判断。图片钩子只解码请求内已有的 PNG/JPEG/WebP/静态 GIF；不下载 URL、不读取图片路径、不伪造媒体。动画和无法安全处理的图片保留原样并警告。

结构归档仅支持 Responses 的完整 `input` 或 Anthropic 的完整 `messages` 数组；字符串 input、`previous_response_id`／`conversation` 服务端续接不归档，Chat / Gemini 协议不处理。原生信号只用于有稳定线程/窗口标识且计数钩子生效的 Responses 请求。不可归档状态过多、原始或编码后超预算、宿主钩子超时仍可能无法保护；MagPie 对钩子错误采用 fail-open，插件不能强行指挥客户端 `/compact`。这些边界会报告，不能保证任意 Goal 无限运行。

`stop_reason: refusal` 与明确的轮数错误分别处理。插件不会删掉安全分类提示、伪造成功、把 `tool_choice: none` 强改为可调用，也不能保证模型不再声称“工具被禁用”。应核查真实请求中的工具定义、工具选择以及上游返回，不能只凭模型正文判断工具权限。

首次归档及必要的新引用保护会改变前缀。插件不估算缓存、不伪造 `cached_tokens`，输入、输出和缓存计费字段仍看原始上游 usage；启用 `usage-signal` 后，客户端显示的 total token 不可当作真实消耗。Responses 真流式保留，早期非流式测试失败的历史记录也保留，未声称同步链路已经解决。

模型校验依赖上游如实声明模型。若首帧声明正确、到后续帧才改名，发现后会拒收剩余响应，已发出的增量无法追回。宿主对中间件错误或超时采用 fail-open，压缩响应、非 JSON SSE 数据及不完整帧可能绕过回调；本插件不能提供对恶意或异常传输的强隔离。需要“故障后完全停发、统一 503、标准 SSE 错误及后台恢复探测”时，须由 MagPie 增加发送前共享状态与可终止的响应接口。
