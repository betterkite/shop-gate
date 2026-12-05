# 外部流程作业

调用方使用有效的 Shop Gate 成员会话，每次请求都带上 `workspace_id` 查询参数。服务端客户端使用会话 Cookie，并在无 Origin 的 POST 请求中发送 `x-shopgate-request: same-origin` 和 `Content-Type: application/json`。调用方身份由会话确定。提交和登记回执需要当前工作空间的运行权限，查询需要读取权限。

## 提交与查询

向 `POST /api/workbench/flows/jobs` 提交已发布的流程和确定的版本号。

```json
{
  "flowId": "5d010381-3617-47ec-b032-f4fd35ed60bd",
  "version": 3,
  "input": "汇总本周门店库存",
  "idempotencyKey": "stock-week-49"
}
```

HTTP 202 返回作业 `id`、`statusUrl`、流程和版本。原有 worker 异步执行该运行。重复提交同一工作空间、成员、请求键和内容会返回同一作业。复用请求键并变更输入或版本会返回 409。

发起成员访问 `GET /api/workbench/flows/jobs/{id}?workspace_id=…` 可读取 `status`、`result` 和 `receipt`。状态包括 `pending`、`running`、`waiting`、`completed`、`failed` 和 `cancelled`。`waiting` 表示等待工作台成员审批。完成后 `result` 包含最终文本，空字符串也是有效成果。

## 登记画布回执

先向 `POST /api/workbench/flows/jobs/canvases?workspace_id=…` 提交 `{"externalId":"inventory-board"}` 登记外部画布。相同成员在相同空间重复登记同一标识会拿到相同的服务端会话 ID。

作业完成后，向 `POST /api/workbench/flows/jobs/{id}/receipt?workspace_id=…` 发送画布命令与可选图片附件。首次登记使用上一步返回的会话 ID 和 `baseVersion` 0。后续命令引用同一会话及上一次返回的画布版本。

```json
{
  "sessionId": "135a5e62-ef1e-4430-a46e-eaf24dee5af0",
  "commandId": "append-inventory-card",
  "baseVersion": 0,
  "imageIds": []
}
```

HTTP 200 返回回执 ID、作业 ID、会话与命令 ID、画布版本、结果快照及图片清单。每次登记绑定一项已完成的作业和最多四张当前成员在该工作空间生成的成图，保留提交顺序、成图方案 ID、系列 ID、图片版本和内容 SHA-256。图片可凭同一成员会话在 `GET /api/workbench/images/assets/{planId}?workspace_id=…&kind=result` 读取。

重复登记相同命令会返回原回执。变更已登记作业的关联、复用其他作业的命令或基于旧版本追加都会返回 409。引用其他空间、其他成员或尚未生成的图片会返回 404。通过作业查询接口或 `GET /api/workbench/flows/jobs/canvases/{sessionId}?workspace_id=…&version=1` 可以读回原回执。省略 `version` 可读取最新版本。

## 无会话服务端接入

运维在 Web 和 worker 上显式设置相同的 `SHOPGATE_FLOW_JOB_SERVICES` 和 `SHOPGATE_FLOW_JOB_SIGNING_KEY` 才能启用。前者为授权清单 JSON 数组，后者为独立的 32 字节随机签名密钥，以 64 个十六进制字符表示。每个服务使用自己的 32 字节随机提交密钥，编码为无填充 base64url。清单中的 `submitSha256` 是该 43 字符编码文本的 SHA-256 十六进制摘要。明文提交密钥仅交给获授权的调用方。

| 清单字段 | 含义 |
| --- | --- |
| `id` | 服务标识，以小写字母开头，可包含小写字母、数字、连字符，最长 48 字符 |
| `workspaceId`、`actorId` | 一个团队空间及实际有运行权限的所有者或编辑成员 |
| `flowId`、`version` | 允许执行的一个已发布流程 UUID 及固定版本 |
| `submitSha256` | 此服务独有的提交密钥摘要 |
| `canvas` | 可选对象，包含预先登记的 `sessionId` 及获准附加的 `imageIds` 数组 |

| 方法及路径 | Authorization Bearer 凭据 | 功能 |
| --- | --- | --- |
| `POST /api/workbench/flows/service/jobs` | `sgfs.<id>.<提交密钥>` | JSON 必填 `idempotencyKey`、`input`，可附与授权完全相同的流程和版本 |
| `GET /api/workbench/flows/service/jobs/{jobId}` | 提交响应的 `readToken` | 查询该作业状态、结果和已有回执 |
| `POST /api/workbench/flows/service/jobs/{jobId}/receipt` | 提交响应的 `receiptToken` | 使用已授权画布和成图登记该作业的回执 |

服务端客户端通过 HTTPS 访问表内路径。查询参数、Cookie、Origin 及 Sec-Fetch-Site 会被拒绝。HTTP 202 的 Location 头和 `statusUrl` 指向查询地址，`expiresAt` 为本次作业令牌的失效时间。作业令牌有效期 15 分钟，续领时用原提交凭据、原输入和原幂等键再次提交。即使原作业仍在等待审核或已经完成，响应也返回相同作业 ID、当前状态和新有效期，不会再次入队。只有配置了画布授权才会签发 `receiptToken`。读取作业时，回执也按授权的画布和图片清单筛选。

服务请求和节点执行均复查团队成员资格及工作台权限。停用清单或更改绑定会使旧授权失效。轮换后用原幂等键重新提交会返回冲突，调用方可先由授权成员核对原运行再决定是否发起新作业。
