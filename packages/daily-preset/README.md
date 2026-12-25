# @local/dsh-daily-preset

> **AI 生成声明.** 本包代码、测试与文档由 AI 模型生成（`qwen4-max`、`deepseek-v4.1-flash-1214`、`kimi-k3.1-pro`、`qwen3.8-flash`），未经人工逐行审查。

`@local/dsh-daily-preset` 是只含配置的 DeepSeek Harness（DSH）bundle。它通过 `cordis.patch.yml` 插入新的 Agent 预设 `daily`（显示名“日常”，`order: 2`），面向轻量通用任务：问答、查资料、读写文档、整理文件与简单数据处理。预设内的命令执行工具是 [`@local/dsh-tool-pwsh-pool`](../dsh-tool-pwsh-pool/README.md)，其命令经 [`@local/dsh-shell-pool`](../dsh-shell-pool/README.md) 的预热受限终端池运行。

本 bundle 只新增 `preset-daily` 一行，不修改 standard、cordis 或其他既有预设，也不全局禁用官方 `tool-pwsh`。本项目是非官方第三方项目，许可证与归属见仓库根 [LICENSE](../../LICENSE)。

## 内容

`cordis.patch.yml` 插入一个 id 为 `preset-daily`、名称为 `@deepseek-ai/dsh-agent-preset` 的预设行，其 `config` 包含：

- `id: daily`、`name: 日常`、`order: 2` 与描述文字。
- 常驻工具面（8 个）：`read`、`read_image`、`write`、`edit`（`tool-fs`）；`web_search`、`web_fetch`（`tool-web`）；`pwsh`（`tool-pwsh-pool`）；`skill`（`tool-skill`）。
- `tool-document` 已挂载，但文档工具通过 `office` 技能按需启用，不计入常驻工具面。
- `persona`、`agent-instructions`（`maxBytes: 65536`）、`time-context`、`skill-filesystem` 与隔离的 `compaction` 组（`compaction-basic`、`command-compact`）。
- 人格指令要求使用用户语言（默认简体中文）、直接简洁回答、不编造未验证的事实，只在需要工具时使用工具，并保持工作区沙箱与审批边界。

预设内 `pwsh` 工具的配置：

| 字段 | 值 | 说明 |
| --- | --- | --- |
| `enableRunInBackground` | `false` | 仅前台执行。 |
| `timeoutMs` | `30000` | 模型未指定 `timeoutMs` 时的默认时限。 |
| `prewarmOnSessionCreated` | `true` | 会话创建时预热该会话的池键。 |
| `deactivateOnSessionDisposed` | `true` | 会话销毁时回收该会话的池键。 |

## 使用

三个 bundle 需要安装在同一 profile 中：`dsh-daily-preset` 的预设通过包名引用 `@local/dsh-tool-pwsh-pool`，后者注入 `shellPool` 服务，而 `@local/dsh-shell-pool` 提供该服务。安装命令见仓库根 [README](../../README.md#安装)。

安装后在 DSH 中选择“日常”（`daily`）预设，才会挂载上述工具面。标准、cordis 与其他预设中的官方 `pwsh` 工具保持原样。需要完整编码工具面（`bash`、`glob`、`grep` 等）时使用 standard 或 cordis 预设；本预设有意不包含这些工具。

## 限制

- 依赖 DSH `0.4.0-alpha.1` 的官方包（`@deepseek-ai/dsh-agent-preset`、`dsh-persona`、`dsh-tool-fs`、`dsh-tool-web`、`dsh-tool-document` 等）可被解析；这些包名不在本包的 `peerDependencies` 中声明，兼容性依赖 DSH 版本匹配。
- 预设内 `pwsh` 只支持 `read-only` 与 `workspace-write`，拒绝 `danger-full-access`；仅前台执行，无输出 spill，不注入 `$env:DSH_*`，不注册 `tool:pwsh` 的 `systemPrompt` 段。详见工具包 README。
- 本 bundle 自身未提供 `locale/*.json` 或 `icon.svg`，Plugin Manager 中回退到 `package.json` 的 `name`/`description` 与默认图标；预设名称、描述与排序来自本补丁的 `config`。
- 包名保持 `@local/dsh-daily-preset` 且 `private: true`，未发布到 npm。

## 验证

本包是配置型 bundle，没有独立测试文件。它挂载的 `@local/dsh-tool-pwsh-pool` 通过 `tool.spec.ts` **92 PASS / 0 FAIL**，其依赖的 `@local/dsh-shell-pool` 通过 `core.spec.ts` **135 PASS / 0 FAIL / 14 METRIC** 与差分测试 **15 PASS / 0 FAIL / 0 BLOCKED**。详见[工具包 VERIFICATION.md](../dsh-tool-pwsh-pool/VERIFICATION.md)与[池包 VERIFICATION.md](../dsh-shell-pool/VERIFICATION.md)。

本预设的 patch 组合、预设挂载与同名 `pwsh` 工具替换尚未在真实 DSH profile 中验证。
