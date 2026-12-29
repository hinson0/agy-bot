# 任务管理：GitHub

本项目的任务和规格记录在 `hinson0/agy-bot` 的 GitHub Issues。
通过 `gh` CLI 操作，执行前确认目标仓库为 `hinson0/agy-bot`。

## 操作约定

- 创建：`gh issue create`；多行正文写入临时文件，通过 `--body-file` 提交。
- 读取：`gh issue view <编号> --json number,title,body,labels,comments`。
- 查询：`gh issue list`，按状态和标签筛选。
- 评论：`gh issue comment <编号> --body-file <文件>`。
- 修改标签：`gh issue edit <编号> --add-label "..."` / `--remove-label "..."`。
- 关闭：先评论说明结果或原因，再执行 `gh issue close <编号>`。
- 子任务优先使用 GitHub 子 issue（`--parent`）；不可用时在正文顶部注明 `Part of #<编号>`。
- 依赖优先使用 GitHub 原生依赖（`--blocked-by`）；不可用时在正文顶部注明 `Blocked by: #<编号>`。
- 所有阻塞任务关闭后，任务才可开始。

技能要求“发布到任务系统”时，创建 GitHub Issue；
要求“读取任务”时，读取对应 Issue。

PRs as a request surface: no.

## Wayfinder

- 地图使用单独 Issue，标签为 `wayfinder:map`。
- 子任务关联地图，类型标签为 `wayfinder:research`、`wayfinder:prototype`、`wayfinder:grilling` 或 `wayfinder:task`。
- 从地图顺序中选择尚未关闭、无阻塞且无人领取的任务。
- 开始前分配给执行者；完成后评论结果、关闭任务，并更新地图。
