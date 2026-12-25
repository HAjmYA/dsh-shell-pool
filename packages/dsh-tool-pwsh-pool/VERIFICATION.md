# 验证结果

本文记录 `@local/dsh-tool-pwsh-pool` 最终一轮验证的结果。原始 `.log` 不分发。

## 验证环境

- Windows 11、Node v26.15.1、PowerShell 7、DSH `0.4.0-alpha.1`。
- 测量进程为普通 Medium IL 用户令牌；真实池段由 DSH 的 `AclSandbox` 创建受限 shell。

## 最终结果

| 套件 | 结果 |
| --- | --- |
| `tool.spec.ts` | **92 PASS / 0 FAIL** |

`tool.spec.ts` 的覆盖范围：

- **单元段（假 Cordis ctx 与假 `ShellPool`）**：插件形态与 manifest、`cordis.patch.yml` 的 no-op 语义、Config 默认值与校验、工具 schema 与参数校验、池请求的会话键与 `routing`/超时/信号/`stateful`/`fresh` 透传、`CommandRecord` 适配、`output.schema` 正反校验、沙箱升级审批、`workdir` 处理、渲染与呈现、失败传播、生命周期监听。
- **真实池段（真实 `ShellPool` + 真实 `pwsh`）**：workspace-write 命令执行与归因、`workdir`、超时结果（退出码 1、超时标记与退出码标记）、`read-only` 写入拒绝与分类、呈现元数据、临时根清理。

## 跨包验证

| 套件 | 结果 |
| --- | --- |
| `core.spec.ts`（池包） | **135 PASS / 0 FAIL / 14 METRIC** |
| `diff-test.ts`（官方执行器 vs 池） | **15 PASS / 0 FAIL / 0 BLOCKED** |

证据见[池包 VERIFICATION.md](../dsh-shell-pool/VERIFICATION.md)与 [`diff-test.results.json`](../dsh-shell-pool/diff-test.results.json)。

## 验证边界

以上结果来自在 DSH `0.4.0-alpha.1` 源码检出下直接运行测试脚本。真实 Cordis Loader/profile 中的安装、预设挂载、`session/created` 与 `session/disposed` 事件到达、`tool/result.meta.commandRecord` 的落盘/回放/UI 呈现不在这些测试的覆盖范围内。
