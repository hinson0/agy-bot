# agy-bot 仓库规范

使用中文编写工程文档、Issue、PR 与注释说明；代码标识符、配置字段、路径与标签保留原文。

## 核心红线

1. **零外部运行时依赖**：仅使用 Node.js 内置模块（含 `node:sqlite`、`node:http`、`node:test`）与宿主内置 `sidecar_sdk`，严禁引入运行时第三方 npm 依赖或前端打包编译步骤。
2. **官方插件校验**：每次结构或清单变更必须通过 `agy plugin validate .`（0 错误；运行 `--strict` 时仅允许根目录开发文档 `AGENTS.md` 的 `never loaded` 提示，其余严禁任何错误或警告），首选安装入口固定为 `agy plugin install https://github.com/hinson0/agy-bot`。
3. **本机订阅直连与零密钥落盘**：直接复用本机已登录的 `agy`、`codex` 等 Agent CLI 运行时，严禁拦截、落盘或打印 OAuth Token、API Key 及系统凭据。
4. **Webview 防缓存与主题对比度**：UI Sidecar 静态资源统一返回 `Cache-Control: no-store, max-age=0` 且 HTML 引用带 `?v=<version>`；次要文字使用 `color-mix(in srgb, var(--text) 72%..82%, var(--bg))` 保障深浅主题可读性。
5. **公开发布脱敏**：提交与推送前确保仓库与文档零本机用户名、零绝对个人路径、零内部项目名或私有域名。
6. **禁止更新大版本号**：`plugin.json`、`package.json` 与 Release 标签维持 `0.x.y`，未经用户明确要求不得升级主版本号（`major`）。
7. **版本更新走发布升级**：后续所有版本变更统一通过合入 `main`、递增 `0.x.y` 版本号并发布 GitHub Release 后走插件升级流程更新，禁止再通过 `agy plugin install <本地目录>` 直接覆盖本机已安装插件。

## Agent skills

### Issue tracker

任务和规格使用 `hinson0/agy-bot` 的 GitHub Issues。
规则见 `docs/agents/issue-tracker.md`。

### Triage labels

使用五个默认分类标签。
映射见 `docs/agents/triage-labels.md`。

### Domain docs

使用单一上下文：根目录 `GLOSSARY.md` 和 `docs/adr/`。
读取规则见 `docs/agents/domain.md`。
