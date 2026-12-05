# 商品图服务接线

页面入口为 `/workbench/images?workspace_id=<workspace>`。商品图使用 Prisma 原生 SQL，依次应用 `20261205013103_workbench_images` 与 `20261205213103_workbench_image_providers`。参考图、方案、文件与修改历史归属于工作区中的创建用户。

## 助手和 worker

| 使用方 | 入口 | 行为 |
| --- | --- | --- |
| 已获授权的助手 | `makeImagePlanTool(workspaceId, actorId)`，来自 `@/lib/workbench/images/tool` | 工具名 `prepare_product_image`。可列出本人的材料、根据参考图或已有版本建单，返回 `confirmationUrl`。调用身份由运行器绑定。 |
| 聊天界面 | 成功工具结果中的 `planId` 交给 `planHref(workspaceId, planId)` | 聊天页面会重建当前空间的确认链接。旧回答与测试面板也支持同空间方案链接。 |
| 浏览器 | `/workbench/images?workspace_id=<workspace>&plan_id=<uuid>` | 读取锁定的方案和同组历史。用户核对参考图、底图、提示词、估价及上限后，可点击确认生成。 |
| 工作台 worker | `tickImageReconciliation(): Promise<number>`，来自 `@/lib/workbench/images/worker` | lane 为 `images`。每轮最多领取一笔。回环网关任务复查执行人权限并用 GET 核对原操作。OpenAI 请求若中断超过五分钟，worker 仅将本地结果标为待核对。返回领取数，网关退避时间保存在数据库。 |

## 运行时配置

在 Web 应用与工作台 worker 配置相同的 `SHOPGATE_IMAGE_BINDINGS`，值为 JSON 对象，由完整工作区 ID 映射到独占别名。例如 `{"team-a":"TEAM_A","team-b":"TEAM_B"}`。别名使用大写字母、数字或下划线，以字母开头。工作区未登记、别名被两个工作区共用或配置不完整时停止新提交。

下表以工作区 `team-a` 为例。每个工作区独立设置相应前缀的变量。部署时在服务端秘密管理系统中为每个绑定注入独立图像项目密钥或网关令牌。应用在确认派发或查询网关回执时读取对应绑定的令牌。

| 服务端变量 | 值或含义 |
| --- | --- |
| `SHOPGATE_IMAGE_TEAM_A_SERVICE` | `openai-images` 或 `gateway-v1` |
| `SHOPGATE_IMAGE_TEAM_A_MODEL` | 已在该项目开通、支持所选尺寸和 PNG 输出的 GPT Image 模型，例如 `gpt-image-1`。网关模式使用网关登记的模型标识 |
| `SHOPGATE_IMAGE_TEAM_A_SERVICE_TOKEN` | 绑定专用的服务端 Bearer 凭据 |
| `SHOPGATE_IMAGE_TEAM_A_ESTIMATE_CENTS` | 运营配置的一张图估价，单位为人民币分 |
| `SHOPGATE_IMAGE_TEAM_A_MAX_CENTS` | 确认一笔时的本地预算预留额，必须为正数且不低于估价。网关模式同时要求网关执行此金额上限 |
| `SHOPGATE_IMAGE_TEAM_A_WORKSPACE_MONTH_CENTS` | 当前工作区月预算，零暂停提交 |
| `SHOPGATE_IMAGE_TEAM_A_USER_MONTH_CENTS` | 在此工作区发起请求时校验该用户跨空间的本月累计用量，零暂停提交 |

方案锁定服务、工作区别名、模型和价格。切换绑定后，旧报价需重新准备。迁移前已确认的旧网关操作标记为 `legacy`。要继续自动查询这些操作，运维先核实原网关及凭据归属，再将相应已确认操作的 `provider_binding` 对应至该工作区已核实的别名。历史成果仍可通过原权限读取。

## 官方 OpenAI Images

纯文字方案以 JSON 提交至固定的 `POST https://api.openai.com/v1/images/generations`。参考图生成和基于成图的修改以 multipart 提交至固定的 `POST https://api.openai.com/v1/images/edits`。修改时将已选版本放在首个 `image[]`，随后为去元数据的参考图。服务每次申请一张低质量档 PNG，按方案尺寸校验实际输出。两类请求均拒绝重定向。详见 [生成接口](https://developers.openai.com/api/reference/resources/images/methods/generate) 和 [编辑接口](https://developers.openai.com/api/reference/resources/images/methods/edit)。

官方响应可能提供 token 用量，单次请求的货币实扣留空。页面列出客户端请求编号与可用的上游请求编号，供运营按该工作区的供应商账单核查。OpenAI 模式的预留额只约束 Shop Gate 本地预算。当前没有单笔官方货币回执的自动入账接口。超时、无效图片和仅返回 URL 的响应都不会产生版本，客户端重放确认不会再次提交。若后续要重新生成，须建立新方案并再次确认。

按确认时刻所属 UTC 自然月计算额度。已收到可信回执的请求按实扣占用额度，其余请求按预留额占用额度，月汇总分列已核实扣费与待回执金额。

## 网关约定

选择 `gateway-v1` 的部署需要自行配置应用和 worker 均可访问的回环服务 `http://127.0.0.1:38083/v1/product-images`。`POST /v1/product-images` 接收 multipart 表单。网关按 `Idempotency-Key` 去重，值与表单的 `operation_id` 相同。表单还包括 `model`、`prompt`、`size`、`currency=CNY`、`max_charge_cents`，以及按选择顺序排列的 0–4 个 `reference_image` 文件。仅文字生图需要商品描述。修改时额外附送所选历史版本的 `base_image`。网关必须执行扣费上限。参考图可上传 PNG、JPEG、AVIF，单张最大 16 MiB、长边最多 4096 px。每个进程最多同时接收两个上传，进行解码的总像素限于 4096 × 4096。相同用户在同一工作区的图库容量通过事务锁核算。校验和去除元数据后，网关收到 PNG 或 JPEG。

`GET /v1/product-images/<operation_id>` 查询同一操作，使用相同的认证和响应协议。该 GET 应返回已保存的状态。生成端收到超时或断线后只进行此查询。网关需保留可重读的最终状态和回执，以便应用在进程重启后恢复。

响应的 Content-Type 为 `application/json`。各状态均包含原始操作编号。

```json
{
  "operation_id": "<uuid>",
  "status": "complete",
  "image": { "mime": "image/png", "b64_json": "<base64 PNG>" },
  "billing": { "currency": "CNY", "actual_cents": 12, "receipt_id": "<unique-receipt>" }
}
```

- `complete` 需要一张与方案尺寸一致的静态 PNG，最大 8 MiB。费用未结算时返回 `billing: null`。后续查询可以返回同一结果及最终扣费回执。
- `pending` 返回 `billing: null` 并省略 `image`。客户端可稍后查询。
- `failed` 省略 `image`。明确未扣费时，返回金额为零的独立回执。缺少回执时继续保留预算。
- 超出上限的回执单独记录为争议金额，待网关提供更正回执。已发布的图像版本保留首次落盘的字节。
- 返回 URL、错误页、无效图像和未确认结果均无法创建成图版本。可下载的文件由 Shop Gate 通过工作区和用户双重过滤读取。

## 串行验收入口

`src/lib/workbench/images/images.test.ts` 覆盖图片解码、并发上传限制、OpenAI 正式协议两种请求、工作区绑定隔离、固定网关传输与回执校验。用例使用本地生成的图片和进程内替代传输。

[images.integration.test.ts](../../../app/api/workbench/images/images.integration.test.ts) 使用 `PI_AGENT_TEST_DATABASE_URL` 指定的已迁移一次性 PostgreSQL。它通过真实工作台路由验证上传、聊天建单、授权、并发预算、历史版本、下载、未知扣费恢复与月度用量。已有 `scripts/checks/run-pi-agent-postgres-integration.js` 会自动发现此文件并应用迁移。
