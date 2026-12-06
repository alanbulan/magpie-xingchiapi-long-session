# Anthropic 长会话与工具诊断

## 两类问题必须分开

2026 年 12 月 1 日，在用户授权下只读检查 Claude Desktop 会话和本机 MagPie 日志，并使用本机已有 Claude Code 做合成探针。没有编辑业务会话、重启 MagPie 或更换供应商配置。

- 真实业务会话在 13:09:31 发出的请求收到 `stop_reason: refusal`；客户端随后附加安全分类器中断提示。
- 后续两次请求的同一请求形状仍包含 35 个工具，含 Bash 和浏览器工具；请求参数没有 `tool_choice: none`。因此模型正文“工具被禁用”本身不能证明客户端删了工具。
- 独立的 120 段原生 Claude Code 合成历史，确实收到明确错误：`当前会话模型已回复 105 轮，达到上限`。这里的 105 是该次上游返回，不是插件新写死的限制。
- 同一阶段，94 / 100 段文本合成历史出现过 `refusal`，不能把所有拒绝都归因于轮数，也不能把归档后不再报轮数错误当成所有工具问题已经修好。
- 普通 HTTP 请求被供应商以 `client_not_allowed` 拒绝。不能拿这种请求的失败判定缓存、工具或轮数；实际工具验收使用已经安装的 Claude Code。

不在仓库保存会话 ID、正文、工具参数、签名、密钥或原始截图。

## 0.3.0 正式版的适配范围

0.3.0 的 `onProvider` 根据实际 `ctx.provider.id === 'xingchiapi'` 和入口 `ctx.protocol` 选择适配器；0.3.1 将允许列表扩展为 `xingchiapi` 与 `omini`，其他供应商仍不处理。Responses 保持原算法；Anthropic 独立处理完整 `messages`。默认 `anthropicEnabled: true`，触发阈值沿用 `activateAtRuns: 95`。

1. 计算 assistant 连续段，建立 `tool_use.id` 与 `tool_result.tool_use_id` 的依赖图。
2. 达到阈值后滚动归档所有可完成的较早单元，至少保留最近 `keepRecentRuns` 段；相邻归档单元合并为一个 user 消息，不留下数百个归档消息外壳。每个请求从完整历史推导，无进程全局累计计数。
3. 当前窗口、未完成工具、跨单元结果、并行依赖、redacted thinking、工具发现引用、服务端工具与未知状态保留原生；保护会传播到同输出段和配对记录。
4. 归档记录完整可还原；历史 image / document 及嵌套工具结果里的媒体，按确定位置映射继续作为原生媒体发送。不会把图片 Base64 塞到普通文本里冒充图像。
5. 当前窗口的 thinking / signature 不变；较早、已完成的 thinking / signature 保存在归档资料里，保留字符串不等于仍有原生签名语义。未知或加密状态不强行转成普通历史。
6. 只改 `messages`，保留 `system`、`tools`、`tool_choice`、`thinking`、`output_config`、`max_tokens`、`metadata` 和 `stream`。当前原生后缀的 `cache_control` 不动；归档内部的旧断点作为记录字段保留，不另造缓存计费或额外断点。
7. 归档后重新校验配对、问题计数、段数与预算，不删除原文来凑容量。无法安全归档时保留原请求并报告原因。

这是结构归档，不是执行 `/compact`，也不是把用户的当前消息和工具调用变成普通文字。首次归档会改变共享前缀；此后每个原始单元的文本和附件引用均保持稳定，新完成的单元追加到既有归档资料后。附件索引相对于各自头块，不因消息外壳合并而改写。Responses 仍沿用原有 94 段批次策略。

## 不会做的转换

- 不修改或吞掉 `refusal`、错误事件与安全提示。
- 不把 `tool_choice: none` 改成 `auto`，不伪造工具权限或执行结果。
- 不把客户端标题请求强行改成工具请求；低于阈值时不返回替换对象。
- 不修改 Anthropic 分离式用量口径，不估算或伪造缓存数。
- 不把 Responses 测试通过当成 Anthropic 已通过，也不把候选预处理验收说成用户已安装新版。

## 本地复验

单元、实际宿主引擎与打包检查：

```sh
npm test
npm run test:bun
npm run test:engine
npm run pack:check
node scripts/inspect.mjs --anthropic < 本机合成请求.json
```

独立原生客户端探针仅连接本机 MagPie。须显式设置 `XINGCHI_BASE_URL=http://127.0.0.1:实际端口`（根地址，不带 `/v1`）及 `XINGCHI_API_KEY`；密钥只放环境变量，不放命令参数、仓库或结果文件。

```sh
# 候选代码验收；本机回环探针保持 Claude Code 原始头部和 SSE，先执行候选适配。
npm run probe:anthropic -- --prepare --history 95,100,120

# 用户从 GitHub 更新后验证实际安装路径；不预先改写请求。
npm run probe:anthropic -- --history 95,100,120

# Claude Code 不在 PATH 时显式指定现有可执行文件，不另装客户端。
npm run probe:anthropic -- --claude-bin /已有ClaudeCode可执行文件 --prepare --history 95
```

脚本创建独立合成会话；每个用例只允许一次 `printf XINGCHI_ANTHROPIC_NATIVE_5937`，不写业务文件或操作浏览器。用例结束后删除本脚本创建的原始合成日志；脱敏结果可用 `--output` 保存到临时目录。`--max-turns 1` 限制真实测试工具执行次数，预期的测试上限退出不视为模型协议失败；判定看是否收到正确工具调用并拿到对应结果。

Claude Code 恢复会话时可能额外加一条 assistant 确认消息，报告同时记录 `beforeRuns` 和 `syntheticCalls`，以后者验证是否加载了全部合成历史。探针不执行客户端自动添加的其他命令。

`candidate_prepared` 只证明候选转换路径；`installed_raw` 才用于新版安装后的复验。模型仍可能拒绝已通过结构校验的输入，因此所有失败都保留，不通过修改拒绝内容或反复重试来刷通过率。

附加的可选验收：

```sh
# 历史第一张红图、最后一张蓝图；按最早图像选命令，并验证工具结果回传。
npm run probe:anthropic -- --prepare --history 188 --media-check --turns 2 --effort max
```

## 本次结果与未完成项

完整脱敏结果见 [预览阶段实测记录](reports/anthropic-030-preview.json)。该报告保留真实验收发生在预览代码阶段的事实；正式发布不把它改写成安装后验收。

| 范围 | 结果 | 能证明什么 |
| --- | --- | --- |
| Node / Bun | 各143项通过 | 结构可还原、原始对象不变、配对及原生状态保护、消息合并、滚动归档、两分支与连续增长回归 |
| 同版 moejs | 9项通过，含约550万字符输入 | 当前宿主JS引擎可加载新入口并在250ms预算内完成这些样本；不是安装生效证明 |
| 原生 Claude Code 无历史控制组 | 正确调用并执行 printf | 当时普通请求链路可用 |
| 最终候选100 / 120段 | 两组均正确调用并执行 printf，真实SSE | 完整合成历史加载后分别从205 / 245条消息降到6条、原生assistant段降到1；这两组跨过原先明确报限的范围 |
| 最终候选94段 | `refusal` | 即使出站消息和段数已很低，也仍可能被拒绝，不能把拒绝一律解释为100轮限制 |
| 最终候选188段＋媒体＋max推理＋闭环 | `refusal`，未确认图片理解和闭环 | 未完成媒体理解、真实思考签名回传和所有工具恢复验收 |
| 较早的逐单元消息方案 | 存在拒绝及180秒超时 | 只降assistant数、留下很多归档user外壳不够稳；不是当前合并滚动方案的正向证据 |

上述失败均来自本机真实请求。`refusal` 是上游返回的协议状态，但**造成它的具体原因未定位，也不能排除请求表示方式的影响**。不会把这些失败写成客户端问题或宣称供应商无责。尚未完成用户原业务会话的继续操作、当前版本安装后验收以及真实媒体与签名闭环；因此只发布预览，不默认更新用户当前安装。
