# dsh-shell-pool

> **AI 生成声明 / AI-generated project.** 本仓库的全部代码、测试与文档由 AI 模型生成（主代理与子代理协作完成），使用的模型为 `qwen4-max`、`deepseek-v4.1-flash-1214`、`kimi-k3.1-pro`、`qwen3.8-flash`。生成内容未经人工逐行审查，使用前请自行评审与测试。

DeepSeek Harness（DSH）的受限 PowerShell 终端池、池后端 `pwsh` 工具与“日常”预设。仅支持 Windows 与 PowerShell 7，面向 DSH `0.4.0-alpha.1`。

## 实测结论与使用建议

实测表明，这个插件**并不能明显减少总的等待时间**。单条受限 PowerShell 命令的等待从约 0.7–1.4 秒降到约 0.1–0.5 秒，但一整段会话的耗时主要来自模型推理和审批等待；在一次约 8 小时的会话拆分中，池化能影响的部分只占约 2%。**如果任务需要长时间运行的命令，基本不要使用本插件**；对短时间任务，效果也并不明显。本插件仅供技术探讨与实验使用，**请尽量不要在生产环境中使用**。

## 包组成

| 包 | 作用 |
| --- | --- |
| [`@local/dsh-shell-pool`](packages/dsh-shell-pool/README.md) | Host 插件，提供 `shellPool` 服务：按 `(sessionId, workspaceRoot, mode)` 分键的预热受限 PowerShell 终端池。 |
| [`@local/dsh-tool-pwsh-pool`](packages/dsh-tool-pwsh-pool/README.md) | 名为 `pwsh` 的工具，参数与输出对齐官方 `tool-pwsh` 的 foreground 形态，执行走 `shellPool`。 |
| [`@local/dsh-daily-preset`](packages/daily-preset/README.md) | 只含配置的日常通用预设（id `daily`，显示名“日常”），在预设内挂载池后端 `pwsh` 工具。 |

本项目是非官方第三方项目，不隶属于 DeepSeek；许可证与归属见 [LICENSE](LICENSE)。

## 技术路线

每个活跃键预热若干个由 `AclSandbox` 创建的受限 PowerShell 终端（restricted token、kill-on-close Job、只可写会话工作区与私有 temp），命令认领 spare 后该终端成为 bound 终端，并立即异步补足 spare。命令经 stdin 的 base64 单行帧送入常驻 REPL，以 stdout 上的哨兵标记判定完成，不依赖固定等待时间。无状态命令在子作用域执行并复位 cwd 与环境变量，终端随后复用；有状态命令保留状态，其终端不再被普通命令复用；超时、中止、崩溃、输出超限或 dirty 的终端回收整棵 Job 树。`read-only` 模式固定使用一次性终端。

## 与官方 `dsh-tool-pwsh` 的关系

仅在“日常”（`daily`）预设内以同名 `pwsh` 工具替代官方工具；standard、cordis 与其他预设保持原样，`ctx.shell` 不被替换。工具的参数、输出字段与渲染对齐官方 foreground 形态，沙箱升级审批复用官方 `approveEscalation`。

## 安装

前提是 Windows（验证环境为 Windows 11）、PowerShell 7（`pwsh` 在 PATH 中）与 DSH `0.4.0-alpha.1`。三个包需位于同一父目录，并在同一 profile 中安装：

```powershell
dsh plugin --profile <profile> add <repo>/packages/dsh-shell-pool
dsh plugin --profile <profile> add <repo>/packages/dsh-tool-pwsh-pool
dsh plugin --profile <profile> add <repo>/packages/daily-preset
```

安装后在 DSH 中选择“日常”预设即可。从 profile 中移除 `@local/dsh-daily-preset` 可恢复官方行为。三个包均为 `private: true` 的 `@local/*` 包，未发布到 npm。池参数在 `dsh-shell-pool` 的 Config 中设置，工具配置与参数见工具包 README。

## 验证结果

最终验证环境为 Windows 11、Node v26.15.1、PowerShell 7、DSH `0.4.0-alpha.1`，测量进程为普通 Medium IL 用户令牌。

| 验证项 | 结果 |
| --- | --- |
| 差分测试 `diff-test.ts`（官方执行器 vs 池） | **15 PASS / 0 FAIL / 0 BLOCKED** |
| 核心验收 `core.spec.ts`（真实 confinement、真实 `pwsh`） | **135 PASS / 0 FAIL / 14 METRIC** |
| 工具测试 `tool.spec.ts`（单元 + 真实池） | **92 PASS / 0 FAIL** |

[`diff-test.results.json`](packages/dsh-shell-pool/diff-test.results.json) 是保留的机器可读证据；原始 `.log` 不分发。验证方法、覆盖范围与验证边界见[池包 VERIFICATION.md](packages/dsh-shell-pool/VERIFICATION.md)与[工具包 VERIFICATION.md](packages/dsh-tool-pwsh-pool/VERIFICATION.md)。

安装版 DSH Desktop（`app.asar`，Electron 内置 Node v24）下也已验证：池核心改从包根 `lib` 导出加载沙箱模块，并补齐安装版未导出的 Win32 内部辅助；真实「日常」会话 27 次 `pwsh` 调用全部成功。详见池包 `VERIFICATION.md` 的“安装版验证”一节。

### 有意保留的差异

- **孙进程输出更完整**：父命令返回后由 `-NoNewWindow` 孙进程写出的输出会被收齐；官方只返回父命令自己的输出。
- **120KB 大命令可执行**：官方把整条命令放进 `pwsh -Command` 的 argv，受 Windows 命令行长度上限约束而失败；池经 stdin 帧传输，命令正常执行。
- **真实退出码更精确**：`cmd /c exit 7` 在官方路径得到退出码 1，池保留原生退出码 7。

### 主要限制

- `Write-Error` 的 stderr 文本格式与官方不同（错误位置指向 REPL 包装代码），退出码与错误内容一致。
- `read-only` 模式无常驻复用：每条命令使用一次性终端，有状态命令被拒绝。
- 有状态命令与普通命令交错会丢失状态：普通命令会换用干净的 spare，默认每个键 1 个 bound 终端。
- 仅支持前台执行，无后台作业；拒绝 `danger-full-access`；无输出 spill 或截断，仅有 `maxOutputBytes` 上限。
- 隔离仅覆盖写入位置；`$global:` 定义、模块加载与静态 .NET 状态不在复位范围内。需要强隔离时使用 `subshell` 或只读模式。

更完整的限制说明见各包 README。

## 复跑测试

测试的 `DSH_ROOT` 解析为 `<仓库根>/deepseek-harness`，需要在仓库根放置已安装依赖的 DSH `0.4.0-alpha.1` 源码检出。在普通 Medium IL 用户令牌下，从该检出目录运行：

```powershell
node --import tsx/esm ../packages/dsh-shell-pool/core.spec.ts
node --import tsx/esm ../packages/dsh-shell-pool/diff-test.ts
node --import tsx/esm ../packages/dsh-tool-pwsh-pool/tool.spec.ts
```

重跑 `diff-test.ts` 会覆盖 `diff-test.results.json`；测试创建的临时目录在结束时清理。

## 许可证与归属

本项目以 MIT 许可证发布，见 [LICENSE](LICENSE)。实现复用了 DeepSeek Harness（`@deepseek-ai/dsh`，Copyright (c) 2026 DeepSeek，MIT）的 `AclSandbox` 受限令牌与 Windows ACL 写授权、win32 进程/Job/FFI 原语、沙箱拒绝与 runner 失败分类辅助函数，并适配了官方 `tool-pwsh` 的工具定义与渲染约定；完整归属与官方 MIT 许可证文本见 `LICENSE`。
