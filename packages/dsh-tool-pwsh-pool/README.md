# @local/dsh-tool-pwsh-pool

> **AI 生成声明.** 本包代码、测试与文档由 AI 模型生成（`qwen4-max`、`deepseek-v4.1-flash-1214`、`kimi-k3.1-pro`、`qwen3.8-flash`），未经人工逐行审查。

`dsh-tool-pwsh-pool` 是 DeepSeek Harness（DSH）的 Host 插件 bundle。它在挂载它的预设中注册名为 `pwsh` 的工具，并通过 [`@local/dsh-shell-pool`](../dsh-shell-pool/README.md) 的 `shellPool` 服务执行命令。工具参数、输出字段与渲染标记对齐官方 `@deepseek-ai/dsh-tool-pwsh` 的 foreground 形态；它执行的是受限终端池，而不是 `ctx.shell`。

本 bundle 的 patch 是空数组，不全局禁用官方 `tool-pwsh`，也不全局插入本工具。只有把本插件加入某个预设（例如 [`daily-preset`](../daily-preset/README.md) 的 `daily` 预设）的 `plugins` 列表后，它才在该预设内以同名 `pwsh` 工具生效。standard、cordis 等其他预设继续使用官方工具。

本项目是非官方第三方项目，许可证与 DeepSeek Harness 归属说明见仓库根 [LICENSE](../../LICENSE)。

## 功能

- 注册一个 `pwsh` 工具：`inject = ['tools', 'shellPool', 'sandboxPolicy']`，`name = 'tool-pwsh-pool'`，函数插件形态（无 default export）。
- 每次调用先通过 `ctx.sandboxPolicy.resolve({ session, parent? })` 解析调用会话的沙箱模式与工作区，再以 `routing: 'stateless'` 调用 `shellPool.execute`。
- 默认（`stateful` 未设置或为 `false`）是无状态命令：cwd/env 复位，变量、函数、别名不泄漏，同一会话复用其 bound 终端；`stateful: true` 保留状态供后续有状态调用；`fresh: true` 强制认领新 spare。
- 支持 `workdir`、`timeoutMs` 与沙箱升级（`sandbox_permissions` + `justification`）。升级请求经官方 `@deepseek-ai/dsh-sandbox` 的 `approveEscalation` 走用户审批。
- 把池返回的完整 `CommandRecord` 放入结果的 `commandRecord` 字段，并通过 `output.presentationMeta` 投影 `{ cwd, commandRecord }`，使模型可见文本与持久化归因记录同源进入同一个 `tool/result` 事件。
- 生命周期接线：`session/disposed` 默认回收该会话的全部池键；`session/created` 可选预热（默认关闭）。

## 安装与挂载

安装命令见仓库根 [README](../../README.md#安装)。三个包需安装在同一 profile 且位于同一父目录下；本包在类型上引用 `../dsh-shell-pool/core.ts`。

本 bundle 的 patch 为 `[]`，单独安装不会产生 `pwsh` 工具，还需要在某个预设的 `plugins` 列表中挂载 `@local/dsh-tool-pwsh-pool`。`daily-preset` 已包含该挂载，并传入 `enableRunInBackground: false`、`timeoutMs: 30000`、`prewarmOnSessionCreated: true`、`deactivateOnSessionDisposed: true`。

## 配置（Config）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enableRunInBackground` | `false` | 仅支持前台执行。设为 `true` 时 `resolveToolConfig` 在加载阶段抛出 `RangeError`；参数 `run_in_background: true` 会被拒绝。 |
| `timeoutMs` | `30000` | 模型省略 `timeoutMs` 时的生效时限（10..3600000 的整数）。工具总是把生效值显式传给池。 |
| `prewarmOnSessionCreated` | `false` | 为 `true` 时在 `session/created` 激活会话对应的池键，消除首条命令的预热延迟；正确性不依赖预热。 |
| `deactivateOnSessionDisposed` | `true` | `session/disposed` 时调用 `shellPool.deactivateSession(sessionId, 'session-disposed')`。 |

池参数（`spareTarget`、`maxBoundPerSession`、`idleRetentionMs`、`maxSessions`、`maxPoolShells`、`isolation` 等）只在 `@local/dsh-shell-pool` 的 Config 中设置，本工具不重复声明。

## 工具参数

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `description` | string（必填） | 简短说明调用目的。空白字符串被拒绝。 |
| `command` | string（必填） | 要执行的 PowerShell 命令。空白字符串被拒绝。 |
| `timeoutMs` | number（可选，正数） | 本次调用的时限；省略时用 Config 的 `timeoutMs`。 |
| `workdir` | string（可选） | 相对路径按会话当前目录解析，绝对路径原样使用；省略时取会话当前目录（无会话目录时取策略的 `workspaceRoot`）。 |
| `stateful` | boolean（可选） | 为 `true` 时保留 cwd、环境变量与变量/函数/别名供后续有状态调用。 |
| `fresh` | boolean（可选） | 为 `true` 时强制认领新 spare，不复用现有 bound 终端；可与 `stateful` 组合。 |
| `sandbox_permissions` | `workspace-write` \| `danger-full-access`（可选） | 申请比 standing policy 更宽的权限；必须同时提供 `justification`。`danger-full-access` 在审批前即被拒绝。 |
| `justification` | string（可选） | 申请升级的理由。 |
| `run_in_background` | 未声明 | 传入 `true` 会被 `ToolArgsError` 拒绝。 |

工具描述中写明了非零退出、超时、沙箱拒绝、ConstrainedLanguage 与命名管道的限制。工具不注册官方 `tool-pwsh` 的 `systemPrompt` 段（`tool:pwsh`），退出码解释放在工具描述里。

## 行为与渲染

- 执行前校验参数：命令与描述非空、`timeoutMs` 为正数、`stateful`/`fresh` 为布尔、升级参数成对，并拒绝未声明的参数。调用必须带 `exec.agent`，否则在进入池之前抛 `ToolContextUnavailableError`。
- 生效模式只允许 `read-only` 与 `workspace-write`；standing 为 `danger-full-access` 时 fail-closed 拒绝。升级请求由官方 `approveEscalation` 审批。
- 当生效 `workdir` 与 `workspaceRoot` 不同时，命令改写为 `Set-Location -LiteralPath '<转义后的 workdir>'; <原命令>`，并原样记录在 `CommandRecord.command` 中；`Set-Location` 失败会使聚合退出码非零。
- 命令中止（`record.aborted === true`）时抛出 `HarnessError('tool call aborted', TOOL_ABORTED)`；池 `execute` reject 时原样向上抛，不伪造结果。
- 渲染顺序与官方一致：stdout、`[stderr]` 分节、沙箱拒绝/runner 失败标记、升级提示、超时/中止/崩溃/输出超限标记，最后是退出码标记。超时渲染 `[timed out after <timeoutMs>ms]` 并在退出码为 1 时附加 `[exit code: 1]`；`crashed` 与 `outputLimitExceeded` 没有数值退出码，渲染明确标记。
- 归因：池在 `execute` resolve 之前发出 `command` 事件并 await `onCommand(record)`；工具把同一个对象经 `output.presentationMeta` 投影，使渲染文本与 `tool/result.meta.commandRecord` 来自同一对象。`record.aborted === true` 的调用不进入 `tool/result.meta`。

## 验证

`tool.spec.ts` 最终 **92 PASS / 0 FAIL**（假 ctx 单元段 + 真实 `ShellPool`/`pwsh` 段）。跨包结果：池核心 `core.spec.ts` **135 PASS / 0 FAIL / 14 METRIC**，官方执行器 vs 池差分 **15 PASS / 0 FAIL / 0 BLOCKED**。

验证环境、覆盖范围与验证边界见 [VERIFICATION.md](./VERIFICATION.md)；池的证据见 [`../dsh-shell-pool/VERIFICATION.md`](../dsh-shell-pool/VERIFICATION.md) 与 [`../dsh-shell-pool/diff-test.results.json`](../dsh-shell-pool/diff-test.results.json)。复跑命令见仓库根 [README](../../README.md#复跑测试)。

## 限制

- **仅前台**：不支持 `run_in_background`、后台作业与超时提升；`enableRunInBackground: true` 在加载时拒绝。
- **不支持 `danger-full-access`**：standing 为该模式时工具拒绝执行；升级请求在审批前拒绝。日常预设会话若进入 `danger-full-access`，`pwsh` 将不可用；其他预设的官方 `tool-pwsh` 不受影响。
- **无输出 spill 或尾部截断**：每条流恒为 `{ text, truncated: false }`，仅受池 `maxOutputBytes` 上限约束；`commandRecord` 含完整 stdout/stderr，与 `tool/result.message.content` 重复，大输出会显著增大日志体积。
- **不注入 `$env:DSH_*` 托管环境变量**：池以 `lpEnvironment = NULL` 继承宿主环境。
- **不注册 `tool:pwsh` 的 `systemPrompt` 段**：退出码说明只在工具描述中。
- **真实 profile 集成未验证**：真实 Cordis Loader/profile 下的插件堆叠与包解析、`session/created`/`session/disposed` 事件到达与顺序、真实 `tool/result.meta.commandRecord` 的落盘/回放/UI 呈现不在测试覆盖范围内。
- **工作目录变化的旧键**只靠 `idleRecycleMs`（默认 1 小时）回收，未做会话事件驱动的键迁移；`deactivateSession` 会销毁该 sessionId 的所有键，可能与进行中的命令或 Host 其他使用者竞争。
- **`workdir` 前缀对 subshell 的影响**未单独真机验证；`Set-Location` 失败时命令可能在旧目录继续执行，但聚合退出码非零。
- **元数据**：本包未提供 `locale/*.json` 或 `icon.svg`，Plugin Manager 中回退到 `package.json` 的 `name`/`description` 与默认图标。

## 许可证与归属

本项目以 MIT 许可证发布，见仓库根 [LICENSE](../../LICENSE)。工具定义与渲染适配自官方 `tool-pwsh`，升级审批与失败分类复用官方 `@deepseek-ai/dsh-sandbox`、`@deepseek-ai/dsh-shell`；完整归属见 `LICENSE`。
