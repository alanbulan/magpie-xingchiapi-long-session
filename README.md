# 星辰长会话 · MagPie 中间件

独立于 CASA 插件，仅处理实际供应商 ID 为 **`xingchiapi`**、入口协议为 **OpenAI Responses** 的请求。默认在有效历史达到 **95 个 assistant 连续段**时归档较早记录，为中转站的 100 段限制保留余量。

**本插件做的是出站历史的结构归档，不是触发 Codex 内置 `/compact`，也不调用模型生成摘要。** 客户端仍保存原始完整历史，插件为每次出站请求重新计算有效窗口。它不能控制客户端自己的上下文压缩、Goal 预算或执行轮数上限。

**0.1.1 修复 Codex 多代理历史漏处理。** 0.1.0 遇到 `agent_message` 会把整份请求原样旁路，导致启用插件的多代理任务仍触发 100 段限制。新版明确支持文本子代理来信，将其作为输入边界计数，完整保留字段与顺序；当前来信和工具链继续作为原生后缀发送。故障与验证过程见 [多代理历史漏处理修复](docs/多代理历史漏处理修复.md)。

已通过 MagPie 前端从 GitHub 更新、启用 0.1.1，安装源码与发布源码一致。最终四次原始完整历史验收通过：100/189 段多代理回忆、100 段多代理工具调用、完整工具结果回传，均保持 Responses 真流式；第二轮也完整回传了上游真实生成的加密推理项。此前一次超时和合成样本格式错误均保留在验收报告中，不算通过。尚未重跑用户的实际 Goal。

## 计数与重新累计

按用户提供的实测规则：连续 assistant message、reasoning、function_call、custom_tool_call 算一段；user、system、developer、子代理来信 `agent_message` 和工具结果打断连续段。这里数的是输入结构，**不是 HTTP 请求数、消息条数或 token 数**。

默认固定批次为 94 段，达到第 95 段时归档前 94 段，至少保留当前 1 段及相关原生工具链。归档部分以 user 资料块发送，不再贡献原生 assistant 段；新的有效窗口重新累计。普通文本或完整工具轮次示例：

| 客户端完整历史 | 已归档的 assistant 段 | 上游原生 assistant 段 |
| --- | ---: | ---: |
| 94 | 0 | 94 |
| 95 | 94 | 1 |
| 96 | 94 | 2 |
| 100 | 94 | 6 |
| 188 | 94 | 94 |
| 189 | 188 | 1 |
| 200 | 188 | 12 |

保留当前 1 段是为了保护正在进行的工具调用，不能机械地清空为零。跨越批次边界的并行调用会回退到安全切口；没有安全切口或无法降到阈值以下时，整个请求保持原样。

同一个完整 input 总能推导出相同批次。重试不额外计数，不使用全局会话计数器，不把不同会话混在一起。客户端自行 compact、清空或分支历史后，直接以新的 input 重新计算。

## 做了什么

- 仅导出 `onProvider`，使用实际尝试的供应商 ID 匹配；路由池回退到其他供应商时不修改其请求。
- 已完成的较早文本、子代理来信、函数调用、工具结果、reasoning 记录按原顺序编码成可还原的 JSON 资料；正文不摘要、不截断。
- 参数本来是字符串时保留原字符串，包括空格和键顺序；不会解析并重写 `arguments`。
- 归档中的对象键确定性排序；固定批次不会每轮滑动重写，诊断轮数、时间等不会插入请求头部。
- system/developer 保持原生角色和相对顺序；用户的 `input_image` / `input_file` 消息及已有 `compaction` 状态保持原生。
- 当前原生后缀保留调用 ID、参数、工具结果和 opaque reasoning 字段；不拆开未闭合工具调用。
- 不改模型、tools、instructions、reasoning effort、输出上限、stream、用量或响应事件。

## 必须了解的边界

**可还原原始 JSON，不代表角色或推理状态完全等价。** 归档后的 assistant/tool 记录是 user 角色中的历史资料，模型可能以不同方式理解。旧 reasoning 的加密字段如存在，也只作为记录数据保存，不会被解码；这些数据不能替代原生加密推理状态。当前原生窗口不作这种转换。需要严格依赖完整原生加密状态的任务应保持插件停用。

首次归档必然改变出站历史表示，可能影响前缀缓存；不承诺“缓存命中率绝不降低”。固定批次只能减少后续无谓的前缀改写，实际计费只看上游返回的原始 `usage`，插件不估算 cached_tokens。

当前不处理 Chat、Anthropic、Gemini 客户端入口，不根据它们最终会转到 Responses 就擅自改写。字符串 input、`previous_response_id` / `conversation` 续接、未知内置工具、非文本工具结果、配对错误或超预算请求也保持原样，**这些请求仍可能遇到中转站原有限制**。本版本不能保证任意 Goal 永不停止。

## 安装与停用

这是 **middleware-only** 包：

- `package.json` 通过 `magpie.middleware` 指向 `xingchiapi.middleware.mjs`。
- 没有 `main` / `exports`，不会启动 Bun 插件宿主或本地 HTTP 桥。
- 无第三方运行时依赖、无安装脚本。
- 不读取密钥，不修改供应商地址、模型配置或客户端会话日志。
- 停用后 MagPie 不再调用此中间件，无需端点恢复，也不会遗留本地端口。

宿主契约按本机 **MagPie 0.1.5070** 核对：必须支持 `onProvider`、`ctx.provider.id` 与 `magpie.middleware`。还需启用 MagPie 内置的网关中间件功能。

在 MagPie 的「插件」页面打开「安装」，使用 GitHub 仓库地址：

```text
https://github.com/alanbulan/magpie-xingchiapi-long-session
```

安装后确认「星辰长会话」已启用，类型为中间件，入口为 `onProvider`。对应的安装标识为：

```text
github:alanbulan/magpie-xingchiapi-long-session
```

无需修改星辰供应商的 Responses Base URL，无需新增本地代理端口。客户端继续使用原有 Responses 协议及 `stream` 设置。更新也通过这个 GitHub 安装来源执行；不要按同名 npm 包安装。

## 配置

MagPie 插件的 options 示例：

```json
{
  "activateAtRuns": 95,
  "keepRecentRuns": 1,
  "maxInputItems": 20000,
  "maxInputCharacters": 2000000,
  "dryRun": false,
  "diagnostics": false
}
```

`activateAtRuns` 必须小于 100，`keepRecentRuns` 必须小于它。批次大小是二者之差。大输入预算按序列化后 input 的 UTF-16 长度计算，不是上下文 token 限制；预算只保护宿主 250ms 同步钩子，超限不截断正文。

`dryRun` 只计算归档计划，绝不改请求。`diagnostics` 只输出原因和计数，不输出正文、工具参数、ID 或密钥。默认关闭逐请求日志；当已知输出段达到阈值，却因未知项、格式错误或字符预算等原因未处理时，仍会输出警告。校验失败后的 `beforeRuns` 仅为诊断观察值（`countIsDiagnostic:true`），不用于放宽改写校验。完整 schema 在 `config.schema.json`，运行时还会校验字段和跨字段关系。

## 开发验证

```sh
npm test
npm run test:bun
npm run test:engine
npm run pack:check
```

前三项分别验证 Node、Bun、MagPie 使用的 moejs 引擎。Go 仅用于开发测试，不是安装插件的依赖；引擎版本固定为宿主所用的 `moejs v0.1.0`。

离线检查一个 Responses 请求，默认只输出诊断，不打印正文、不写会话文件：

```sh
node scripts/inspect.mjs < request.json
```

显式加 `--body` 才向 stdout 输出转换后的请求。不要把包含私有上下文的输入或输出提交到仓库。

真实验收脚本最多发送七次合成请求，验证 99/100 段边界、首轮资料回忆、工具双轮和 SSE，不执行 shell、读写文件等系统工具。必须明确提供测试端点及密钥；不会扫描本机配置或替换供应商地址：

```sh
# 在当前终端以安全方式设置测试用环境变量，勿将真实 Key 写入代码或提交。
# XINGCHI_BASE_URL 为原站 /v1，或已有 MagPie 网关 /v1。
# 走 MagPie 时，XINGCHI_MODEL 使用 xingchiapi/gpt-6.1-sol。
npm run probe
```

环境变量为 `XINGCHI_BASE_URL`、`XINGCHI_API_KEY`、可选 `XINGCHI_MODEL`、`XINGCHI_USER_AGENT`。站点会按 UA 拒绝部分客户端；403 不能当作突破轮数限制的证据。脚本不会自动伪造或轮换 UA。

真实请求结果与已知未通过项见 `docs/验收记录.md`。本地引擎测试、协议请求验收和本机实际安装是三种不同证据，不能相互替代。

已通过原站 100/101/189 段、工具双轮和 SSE 验收。2026-11-30，另完成从 GitHub 安装至 MagPie 并启用：未经脚本归档的原始 94/100/189 段请求，以及工具调用与结果回传共五次真实 Responses 流式请求全部通过。安装后的运行源码与已发布源码一致，供应商、模型和其他插件配置未改。

**首次开发阶段的非流式复验仍有超时和无效 JSON，原因未定位**；本次安装后验收只覆盖 Responses 流式，不代表任意复杂 Goal 都已验收。具体方法、耗时及原始用量口径见 `docs/验收记录.md` 与 `docs/reports/GitHub安装验收.json`。
