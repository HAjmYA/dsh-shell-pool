# @local/dsh-shell-pool

> **AI 生成声明.** 本包代码、测试与文档由 AI 模型生成（`qwen4-max`、`deepseek-v4.1-flash-1214`、`kimi-k3.1-pro`、`qwen3.8-flash`），未经人工逐行审查。

`dsh-shell-pool` 是 DeepSeek Harness（DSH）的 Host 插件 bundle。它按 `(sessionId, workspaceRoot, mode)` 分键维护一组预热、内核受限的 PowerShell 终端，并以 `shellPool` 服务的形式提供给上层工具插件。它只负责终端池，不替换 `ctx.shell`，也不自行挂载到任何 Agent 预设。

本项目是非官方第三方项目，许可证与 DeepSeek Harness 归属说明见仓库根 [LICENSE](../../LICENSE)。

## 功能

- 每个活跃键预热 `spareTarget` 个未绑定终端（默认 2 个）。命令认领 spare 后该终端成为该键的 bound 终端，并立即异步补足 spare。
- 无状态（stateless）命令在同一 bound 终端中经子作用域执行，执行前后复位 cwd 与环境变量；变量、函数、别名不跨命令泄漏。
- 有状态（stateful）命令保留 cwd、环境变量与变量。执行过有状态命令的 bound 终端不再被普通命令复用：普通命令会销毁该终端并认领新的 spare。`fresh: true` 强制认领新 spare。
- 超时、中止、崩溃、输出超限或 dirty 的终端会用 `TerminateJobObject` 回收整棵 Job 树，且永不复用。
- 每个受限终端运行在 `AclSandbox` 的 restricted token（Low integrity + capability-SID 写授权）与 kill-on-close Job 中；只可写会话工作区和会话私有 temp 目录。
- `read-only` 模式下 PowerShell 处于 ConstrainedLanguage，无法建立常驻绑定；每条命令使用一个预热好的 one-shot spare，命令结束后销毁，且不支持有状态命令。
- 通过 `ctx.emit('shell-pool/event', event)` 暴露池的观测事件，通过 `ctx.emit('shell-pool/command', record)` 暴露每条命令的完整 `CommandRecord`。

## 包内文件

| 文件 | 说明 |
| --- | --- |
| `index.js` | Host 插件入口：`name`、`inject = []`、`Config`、`apply`。注册 `shellPool` 服务、事件发射与 `ctx.effect` 清理；第一次会话激活前不创建进程。 |
| `core.ts` | 可复用核心：`ShellPool`、`WindowsRuntime`、REPL / one-shot 脚本生成、退出码聚合、哨兵解析、win32 模块平面选择。 |
| `cordis.patch.yml` | 插入 `dsh-shell-pool` 一行，配置为空。 |
| `core.spec.ts`、`diff-test.ts` | 核心验收测试与官方执行器差分测试，可复跑。 |
| `VERIFICATION.md`、`diff-test.results.json` | 最终验证结果与机器可读差分证据。 |
| `locale/en.json`、`locale/zh.json`、`icon.svg` | Plugin Manager 展示元数据与图标。 |
| `README.md` | 本文。 |

## 安装与使用

本包是池提供者，单独安装不会产生可见工具或新预设。完整功能需要同时安装 [`../dsh-tool-pwsh-pool`](../dsh-tool-pwsh-pool/README.md)；日常使用建议同时安装 [`../daily-preset`](../daily-preset/README.md)。安装命令见仓库根 [README](../../README.md#安装)。

运行前提为 DSH `0.4.0-alpha.1`、Windows、PowerShell 7（`pwsh` 在 PATH 中，或用 `pwshPath` 指定）。`core.ts` 通过包名子路径加载 `@deepseek-ai/dsh-sandbox-windows-acl`、`@deepseek-ai/dsh-win32-process`、`@deepseek-ai/dsh-pwsh-sandbox` 的源码文件，宿主需要能解析这些包的 `./src/*` 导出；`dshRoot` 只是解析失败时的开发 fallback。三个包需位于同一父目录下，工具包以相对路径引用 `../dsh-shell-pool/core.ts`。

## 配置（Config）

所有字段由 `index.js` 的 schemastery `Config` 校验，默认值如下。

| 字段 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `isolation` | `reset` | `reset` \| `subshell` | `reset`：bound REPL 内以子作用域执行并复位 cwd/env。`subshell`：每条普通命令在一次性子 pwsh 中执行，有状态命令仍在常驻外层 REPL 执行。`read-only` 固定走 one-shot。 |
| `spareTarget` | `2` | 0..16 | 每个活跃键保留的预热未绑定终端数。 |
| `maxBoundPerSession` | `1` | 1..8 | 每个键允许的 bound 终端数；超出时并发命令排队。 |
| `idleRetentionMs` | `60000` | 20..3600000 | 空闲 bound 终端的保留时长，到期销毁并补 spare。 |
| `maxSessions` | `8` | 1..32 | 活跃键上限。 |
| `maxPoolShells` | `48` | 1..512 | 全局池壳数量上限，须满足 `>= maxSessions * (spareTarget + maxBoundPerSession)`。 |
| `idleRecycleMs` | `3600000` | 50..3600000 | 整会话空闲回收时限；默认 1 小时，让 `idleRetentionMs` 先管理 bound 终端。 |
| `sweepIntervalMs` | `500` | 20..60000 | 周期清理（死 spare、空闲 bound、死亡终端）间隔。 |
| `retryDelayMs` | `250` | 20..60000 | spare 创建失败后的重试延迟。 |
| `startupTimeoutMs` | `20000` | 1000..120000 | 终端启动握手超时。 |
| `commandTimeoutMs` | `30000` | 10..3600000 | 未指定 `timeoutMs` 时的命令默认时限。 |
| `maxOutputBytes` | `16777216` | 1024..268435456 | 每条流的输出上限，超出时销毁 shell 并报告 `outputLimitExceeded`。 |
| `pollIntervalMs` | `0` | 0..100 | 输出轮询附加间隔。 |
| `pwshPath` | `pwsh` | 非空字符串 | PowerShell 可执行文件或 PATH 名称。 |
| `tempRoot` | `<tmpdir>/dsh-shell-pool` | 非空字符串 | 各会话私有临时目录的父目录。 |
| `dshRoot` | 未设置 | 可选字符串 | 仅作模块解析失败时的开发 fallback；显式空串被拒绝。 |
| `buffer` | `1` | 0..8 | 旧版兼容字段。Host 入口始终显式传入 `spareTarget`，因此通过本插件设置 `buffer` 不改变 spare 数量。 |

`maxPoolShells` 不足、`pwshPath`/`tempRoot` 为空、`dshRoot` 显式为空时，`resolveHostConfig` 在加载阶段抛出 `RangeError`；其余越界由 schemastery 拒绝。

## 服务接口

`shellPool` 是 `ShellPool` 实例（核心类也可通过子路径 `@local/dsh-shell-pool/core` 导入）：

- `activate(key)`：为 `{ sessionId, workspaceRoot, mode }` 创建沙盒授权、私有 temp 与初始 spare。
- `execute(request)`：`request` 包含 `sessionId`、`workspaceRoot`、`mode`、`command`，可选 `routing`（默认 `'unknown'`，走有状态路径；只有显式 `'stateless'` 才进入池）、`stateful`、`fresh`、`timeoutMs`、`signal`。命令级结果（非零退出、超时、中止、崩溃、输出超限）都 resolve 为完整 `CommandRecord`；只有输入非法、池已 dispose、会话已被回收或 confinement 初始化失败时 reject。
- `deactivate(key, reason)` / `deactivateSession(sessionId, reason)`：杀掉该键 / 该会话全部 spare、bound 与 leased 终端，等待创建任务结束，撤销并删除私有 temp。
- `dispose()`：幂等销毁整个池。
- `stats()`：返回全局与会话级 spare、bound、creating、leased、dirty 计数与 PID。

`apply` 把 `onCommand` 接到 `ctx.emit('shell-pool/command', record)`，把 `onEvent` 接到 `ctx.emit('shell-pool/event', event)`。`onCommand` 在 `execute` resolve 之前被 await，因此下游工具拿到的 `CommandRecord` 与事件中的 record 是同一对象。

## 技术要点

- **完成判定**：每条命令以含 nonce、路由前缀与 base64 编码命令的 ASCII 单行帧写入常驻 REPL 的 stdin；REPL 在 stdout 输出带 nonce 的 `__DSH_DONE__` 哨兵作为完成标记，没有固定 grace 等待。
- **子进程输出**：哨兵先到时，如果 Job 中仍有活动子进程，池继续读取 stdout/stderr 直到子进程全部退出（受原 deadline/abort 约束），并在记录中标记 `hasChildren`。`Start-Process -WindowStyle Hidden` 不持有输出流时命令正常返回。
- **stdin 隔离**：常驻 REPL 把 OS stdin 重定向到 NUL 并替换托管 `Console.In`，协议从重定向前捕获的私有读取器读取；命令与子进程读 stdin 得到 EOF，无法消费后续协议帧。
- **退出码聚合**：终止性错误 → 1；命令期间新增 `$Error` 或 `$?` 为假时，非零 `$LASTEXITCODE` 优先，否则 1；否则非零 `$LASTEXITCODE` 原样返回；否则 0。超时退出码为 1，与官方 `pwsh-local` 一致。
- **dirty 检测**：REPL 在哨兵前比较 cwd 与环境变量相对初始快照的变化并写入哨兵状态位；reset 后仍不干净则回收终端。
- **win32 依赖**：AclSandbox、进程创建与 Job 控制原语在运行时从 DeepSeek Harness 加载，本仓库不复制这些原语。

## 验证

`core.spec.ts` 最终 **135 PASS / 0 FAIL / 14 METRIC**，`diff-test.ts` 最终 **15 PASS / 0 FAIL / 0 BLOCKED**（官方执行器 vs 池）。验证环境、等价性方法、有意差异与证据说明见 [VERIFICATION.md](./VERIFICATION.md)，机器可读证据为 [`diff-test.results.json`](./diff-test.results.json)。原始 `.log` 未随仓库分发。

复跑时从已安装依赖的 DSH `0.4.0-alpha.1` 源码检出目录（仓库根下的 `deepseek-harness/`）执行：

```powershell
node --import tsx/esm ../packages/dsh-shell-pool/core.spec.ts
node --import tsx/esm ../packages/dsh-shell-pool/diff-test.ts
```

测试只写入本包目录下的 `.tmp-test-*` / `.tmp-diff-*` 并在结束时清理；重跑 `diff-test.ts` 会覆盖 `diff-test.results.json`。完整测试需要普通 Medium IL 令牌。

## 限制

- 仅支持 Windows 与 PowerShell 7，依赖 restricted token、ACL、Job 对象与 koffi FFI。
- **`read-only` 无常驻复用**：固定为 one-shot，`isolation` 配置被忽略；有状态命令在创建终端前被拒绝。只读 one-shot 的大命令未压测。
- **有状态与普通命令交错会丢失状态**：普通命令不复用有状态终端，默认每个键最多 1 个 bound 终端。需要连续保留状态时请连续使用 `stateful: true`。
- **显式全局定义会残留**：`$global:x`、`function global:f`、`-Scope Global` 的定义会留在 bound REPL 中；dirty 检测只覆盖 cwd 与环境变量。需要强隔离时用 `subshell` 或只读 one-shot。
- **reset 是尽力而为的复位**：不重建 runspace，模块加载、静态 .NET 状态、runspace 级选项不在复位范围内。
- **`-ErrorAction SilentlyContinue` 仍会得到非零退出码**：被压制的非终止错误进入 `$Error` 并计为失败；有意探测请用 `-ErrorAction Ignore`。退出码与哨兵是协作式反馈，沙箱安全依赖 token、Job 与 ACL。
- **隔离仅限写入**：`workspace-write` 只限制写位置，跨会话读取对方 temp 是允许的；网络与控制台未单独限制；`read-only` 无会话私有 temp，`$env:TEMP` 为宿主 ambient temp。
- **计数与回收**：`maxBoundPerSession` 是每键上限而非每 sessionId 上限；空闲 bound 60 秒回收，整会话 1 小时回收；长时间空闲后的首条命令可能需要等待重新预热。
- **输出治理**：无 spill 或截断层；`commandRecord` 与模型可见文本在日志中各存一份，大输出会增大日志；`maxOutputBytes` 超限后终端被销毁并标记 `outputLimitExceeded`。
- **内部守卫**：`sandbox.token` 缺失时拒绝创建终端；工作区不存在或 `tempRoot` 位于 workspace 内会在启动前拒绝。
- **安装版 DSH 未实测**：核心直接加载 `.ts` 源码，没有 `lib/` 构建产物；在 `app.asar` 安装版中的包名子路径解析与 `lib` 平面混合调用尚未验证。若解析失败，可通过 `dshRoot` 提供可解析的目录。
- **展示元数据**：locale 与图标已随包提供并导出，但未在安装后的 DSH 中验证渲染效果；未创建 `meta.detail` 或预览图，详情页回退到本 README。
- **真实 profile 集成**：池的 `onCommand` 归因钩子与 Host 入口已通过核心测试；真实 Cordis Loader/profile 中的插件加载、`shellPool` 注入与会话生命周期未在安装环境中验证。

## 许可证与归属

本项目以 MIT 许可证发布，见仓库根 [LICENSE](../../LICENSE)。实现复用了 DeepSeek Harness 的 Windows 沙箱与进程原语，并适配了官方 `tool-pwsh` 的工具约定；完整归属见 `LICENSE`。
