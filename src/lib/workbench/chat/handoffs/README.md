# 对话交接

应用 `20261205113103_workbench_chat_handoffs` 迁移。该模块依赖已有工作区成员、助手发布版本、私聊、知识库及项目验收记录。发送入口是团队私聊控制区的“交接此对话任务”，独立页面为 `/workbench/chat/handoffs?workspace_id=<workspace>`。

## 收件箱接线

在 `readInbox` 的受权工作区查询中追加 `UNION ALL ${chatHandoffInboxRows(workspaceId, actorId)}`。SQL 来自 `@/lib/workbench/chat/handoffs/store`，列为 `kind, id, detail, title, updated`，类型是 `chat_handoff`。标题仅标记待确认交接。将该类型的动作设为“查看对话交接”，链接由 `@/lib/workbench/chat/handoffs/contracts` 的 `chatHandoffHref(workspaceId, item.id)` 生成。已接收、撤回、过期和已移除成员的交接不会出现在该 SQL 的结果里。

## API 和数据边界

`/api/workbench/chat/handoffs` 使用显式的 `workspace_id` 和真实用户会话。GET 支持 `view=choices&chat_id=...`、`view=detail&id=...`、`view=history`。POST 支持 `send`、`accept`、`revoke`。

发送人须为有交付权限的实际工作区成员，所选私聊须归本人。接收人须为同一空间内可以运行任务的另一名成员。成员目录沿用项目的成员管理权限，其他可交付成员可输入已知的成员编号。页面展示即将复制的两轮已完成问答，每轮最多 140 个提问字符和 220 个答复字符，省略其中的链接。发送时检查预览摘要，数据库保存该次选定的内容。任务目标、下一步、验收条件由发送人核对。

成果最多三项。知识库指针固定到已审核、已发布的版本及正文摘要。项目成果固定到当前工作区的已验收回执、候选版本及回执摘要。打开待确认内容和接收时重新检查双方权限及固定版本。原始私聊、附件、记忆、运行时上下文和共享链接均不随交接授权。

接收在同一数据库事务内锁定待办、创建接收人自己的私聊和一条排队提问；重复接收返回同一对话。首轮带有交接目标、下一步、验收条件、证据摘录与固定版本链接，沿用原任务已发布的助手版本，以接收人的身份运行。现有 `chat` worker 消费此轮次。发送人可在对方确认前撤回，过期由数据库时间判定。接收后只有接收人获得接续对话地址。已接收或撤回时清除待办中多余的文本副本，列表保留参与者和状态。

## 串行验收

[handoffs.integration.test.ts](../../../../app/api/workbench/chat/handoffs/handoffs.integration.test.ts) 通过真实 API 和隔离 PostgreSQL 验证近期摘录、固定版本、身份边界、并发接收、撤回、过期和成员移除。该夹具替换会话适配与外发传输，保留真实成员检查与数据库事务，终点为接收人的排队轮次。后台验收脚本自动收集这组用例。
