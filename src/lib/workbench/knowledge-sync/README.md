# 飞书 Wiki 团队知识库

在工作区的 `/workbench/knowledge-sync` 选择助手。空间所有者或拥有当前项目服务管理权限的成员可为该助手新增、撤销和刷新运维已登记的 Wiki 分支，运行者可在相同工作区和助手范围内浏览目录、查询已发布资料或读取飞书原文。

## 登记可授权的分支

服务端环境变量 `SHOPGATE_WORKBENCH_WIKI_BRANCHES` 为 JSON 数组。以下为虚构的登记示例。

```json
[
  {
    "id": "operations",
    "workspaceId": "example-project",
    "label": "运营手册",
    "spaceId": "10000001",
    "rootToken": "exampleWikiRoot",
    "siteOrigin": "https://example.feishu.cn",
    "appId": "cli_example",
    "appSecretRef": "SHOPGATE_WB_WIKI_SECRET_OPERATIONS"
  }
]
```

只读飞书应用需要能够读取指定 Wiki 的节点元数据、子目录和授权文档。部署时在服务端为 `appSecretRef` 指向的变量配置应用密钥。页面与数据库仅保存分支绑定和目录元数据。服务器在实际检查或原文读取时向飞书开放平台申请应用访问令牌。更换 Wiki、根节点、租户站点、应用或密钥变量名后，需要重新绑定。

## 目录检查和查询

从 `src/lib/workbench/knowledge-sync/runtime.ts` 导入 `tickKnowledgeSync()` 接入工作台 worker 的 `knowledge` lane。每次处理一个到期分支的一页目录。游标和待扫描的节点保存在数据库中，全部目录校验完成后，在同一事务内写入有变化的节点并移除已消失的节点。完整检查间隔为 24 小时，失败后 5 分钟重试。手动刷新可立即推进一个步骤。目录中的快捷方式会被跳过。

Agent 运行时把实际运行的 `{workspaceId, actorId, agentId}` 传给 `searchAgentKnowledge(scope, query)`。关键词同时检索本地已发布资料和该助手的 Wiki 标题。把命中项的 `wiki:<bindingId>:<nodeToken>` 引用作为下一次查询，即可获取来源标题、原文 URL、正文摘要值和摘录。长文返回含内容摘要值的下一页引用，防止将不同修订的正文拼接。页面中的原文读取返回 docx 正文，其他对象返回经核验的飞书链接。读取时复查节点所属空间、根节点路径、绑定状态、操作者权限和原授权者当前的空间管理权限。原授权者失去管理权限后，旧绑定的目录与原文无法再访问，后台刷新也会被拒绝。当前管理员可撤销旧绑定并重新授权。解除绑定会一并清除该绑定的目录和同步进度。

## 验收入口

- `src/lib/workbench/knowledge-sync/feishu.test.ts` 使用内存传输验证 API 契约与分支边界。
- [wiki.integration.test.ts](../../../app/api/workbench/knowledge-sync/wiki.integration.test.ts) 在 `SHOPGATE_LIBRARY_TEST_POSTGRES=1` 时使用项目已有的临时 PostgreSQL fixture，覆盖路由、分页、增量发布、授权撤销与并发租约。
