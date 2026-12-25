# 验证结果

本文记录 `@local/dsh-shell-pool` 最终一轮验证的结果。原始 `.log` 不分发，机器可读证据为 `diff-test.results.json`。

## 验证环境

- Windows 11、Node v26.15.1、PowerShell 7、DSH `0.4.0-alpha.1`（源码检出 HEAD `ba8579f`）。
- 测量进程为普通 Medium IL 用户令牌；受限 shell 由 DSH 的 `AclSandbox` 创建。

## 最终结果

| 套件 | 结果 | 覆盖范围 |
| --- | --- | --- |
| `core.spec.ts` | **135 PASS / 0 FAIL / 14 METRIC** | 真实 confinement 与真实 `pwsh` 下的池行为、Host 入口与配置校验、状态机边界 |
| `diff-test.ts` | **15 PASS / 0 FAIL / 0 BLOCKED** | 官方 `SandboxPwshExecutor` 与池的差分对照：14 个用例 + 1 项 dispose 后残留检查 |
| `tool.spec.ts`（工具包） | **92 PASS / 0 FAIL** | 工具插件单元测试与真实池集成，详见[工具包 VERIFICATION.md](../dsh-tool-pwsh-pool/VERIFICATION.md) |

### 安装版（Desktop `app.asar`）验证

上述源码检出环境用 `tsx` 加载 `.ts`。安装版 DSH Desktop `0.4.0-alpha.1` 的包位于 `app.asar` 的 `node_modules` 下，Node 24 不允许对 `node_modules` 内的 `.ts` 做类型剥离，因此安装版改为从包根 `lib/index.js` 导入（`AclSandbox` 等），并由 `win32-compat.ts` 按 DSH 的 MIT 源码补齐未导出的 Win32 常量与内部辅助函数。

在安装版 Electron 的 Node v24.22.3 下直接对 `app.asar` 的包运行池做过验证：`40+2` 返回 `42`，`Get-ChildItem` 输出正确，超时后子进程被终止、下一条命令改用新的 bound 终端。随后在真实「日常」会话中运行 27 次 `pwsh` 调用，全部成功（`isError=false`），覆盖连续短命令复用、状态隔离、沙箱拒绝、孙进程输出、超时杀树、隐藏子进程与有状态命令。

## 与官方执行器的等价性验证

**差分测试**：在同一 workspace、同一 `pwsh` 路径下，对每个用例先运行官方 `SandboxPwshExecutor`，再运行池，比较 stdout、stderr、退出码、`timedOut`、沙箱拒绝分类与进程残留。用例覆盖简单表达式、文件列举、原生程序、越界写拒绝、超时、隐藏窗口 `Start-Process`、多行脚本、tab、20KB 与 120KB 命令、错误流、原生退出码以及 3 个会话各 2 条并发命令。

- 11 项为等价（`simple-40plus2`、`simple-get-childitem`、`simple-git-rev-parse`、`deny-outside-write`、`timeout-sleep60`、`start-process-hidden-no-block`、`multiline`、`tab`、`large-20k`、`error-write-error`、`concurrent-multi-session`）。其中 `deny-outside-write` 与 `error-write-error` 的 stderr 按内容与错误关键字做语义比较。
- 3 项为有意更强（`grandchild-start-process`、`large-120k`、`error-cmd-exit-7`），见下文。
- `final-orphans-after-dispose` 为资源核对：dispose 前池管理 8 个终端，dispose 后池管理残留与其他新增 `pwsh/cmd/ping` 残留均为空，池临时目录为空且运行目录已删除。

**模型检验**：`model-check-v3.mjs` 检查状态机不变量，报告不变量违规 0 条。该检查器未随仓库分发，其返回条件检查使用覆盖全部终端的全局谓词，与实现按被等待终端判定的语义不一致，因此未计入通过数。模型检验在本项目中只作为状态机不变量的辅助证据，不构成形式化证明。

## 有意保留的差异

1. **孙进程输出更完整**（`grandchild-start-process`）：`Start-Process ... -NoNewWindow ...; 'parent-done'` 中，官方只返回 `parent-done`；池在哨兵到达后继续等待 Job 中的子进程结束，收齐父命令返回后写出的 `child-late` 输出，并在记录中标记 `hasChildren: true`。
2. **120KB 大命令可执行**（`large-120k`）：官方把整条命令放进 `pwsh -Command` 的 argv，受 Windows 32767 字符命令行上限约束，以 `spawn ENAMETOOLONG` 失败；池经 stdin 帧传输，命令正常执行并返回 `big120-ok`。
3. **真实退出码更精确**（`error-cmd-exit-7`）：`cmd /c exit 7` 在官方 `pwsh -Command` 路径得到退出码 1；池保留原生退出码 7。

## 已知限制

- **`Write-Error` 的 stderr 文本格式不同**：两者退出码、stdout 与 `boom` 内容一致，但池的错误位置与脚本片段指向 REPL 包装代码。差分对这类错误使用语义比较。
- **`read-only` 无常驻复用**：ConstrainedLanguage 不允许建立常驻 REPL，每条命令使用一次性终端，有状态命令在创建终端前被拒绝。
- **有状态与普通命令交错会丢失状态**：普通命令不复用有状态终端，会销毁它并认领干净的 spare；默认每个键 1 个 bound 终端。
- **无后台作业**：只支持前台执行；工具配置 `enableRunInBackground: true` 与参数 `run_in_background: true` 均被拒绝。
- **无输出 spill 或截断**：每条流只受 `maxOutputBytes` 上限约束，超限时销毁终端并报告 `outputLimitExceeded`；`commandRecord` 含完整输出，大输出会增大会话日志。
- **工具层支持面**：仅 `read-only` 与 `workspace-write`，拒绝 `danger-full-access`；不注入 `$env:DSH_*`；不注册 `tool:pwsh` 的 `systemPrompt` 段。
- **复位范围**：`$global:` 定义、模块加载与静态 .NET 状态不在复位范围内；隔离仅限制写入位置，跨会话读取对方 temp 是允许的。

完整的行为约束见[包 README](./README.md#限制)。

## 证据文件

- [`diff-test.results.json`](./diff-test.results.json)：最终一轮差分测试的机器可读结果，包含 `runId`、运行时间、`node`/`pwsh` 版本、`passed/failed/blocked` 计数（15/0/0）、每个用例的官方与池的 stdout/stderr/退出码/超时/拒绝/残留观测、`INTENTIONAL-STRONGER` 分类，以及最终的 `FINAL-ORPHANS` 与清理记录。
- `core.spec.ts` 的最终计数为 135 PASS / 0 FAIL / 14 METRIC；其原始日志未随仓库分发。
- `.gitignore` 排除 `*.log`、`.tmp-*` 与 `node_modules`。重跑 `diff-test.ts` 会覆盖 `diff-test.results.json`。
