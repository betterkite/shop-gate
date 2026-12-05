# 工作台连接配置

内置的「工作区收件箱」和「收件箱检索」可直接绑定。个人工作区使用 `account:<用户编号>`，共享工作区使用项目编号。绑定与操作记录均属于选定的工作区。

运维人员在服务端环境变量 `SHOPGATE_WORKBENCH_CONNECTIONS` 中配置 JSON 数组。例如

```json
[
  { "id": "inventory", "label": "库存商品", "workspaceIds": ["example-project"], "adapter": "data", "method": "lookup_product", "endpointRef": "SHOPGATE_WB_DEST_INVENTORY", "credentialRef": "SHOPGATE_WB_TOKEN_INVENTORY" },
  { "id": "catalog-tools", "label": "商品目录工具", "workspaceIds": ["example-project"], "adapter": "mcp", "method": "search_catalog", "endpointRef": "SHOPGATE_WB_DEST_CATALOG" },
  { "id": "team-news", "label": "运营群", "workspaceIds": ["example-project"], "adapter": "feishu", "endpointRef": "SHOPGATE_WB_DEST_TEAM_NEWS" }
]
```

将目标的完整地址放入对应的 `SHOPGATE_WB_DEST_*` 变量。读取服务可选用 `SHOPGATE_WB_TOKEN_*` 提供 Bearer 凭据。工作区成员只能选择目录项。`workspaceIds` 中的 `*` 显式向所有工作区开放该项目标，适合公共数据源。渠道通常应列出具体工作区。

| 适配器 | 服务端契约 | 检查连接 |
| --- | --- | --- |
| `data` | 将固定 HTTPS 端点绑定到一个声明的读取方法，发送 `GET` 并在 `q` 参数中传递纯文本，返回 JSON 对象 `{"text":"查询结果"}`。 | 对固定端点发送 `HEAD`。 |
| `mcp` | 使用 Streamable HTTP 的 JSON 或 SSE 响应，支持 2025-11-25、2025-06-18、2025-03-26。工具须声明 `readOnlyHint: true` 并接受字符串参数 `query`，返回文本内容块。 | 协商协议后发现已绑定的工具。 |
| `webhook` | 运维登记的固定消息接口，发送 `POST {"text":"消息正文"}` 并提供 `Idempotency-Key`。接口应以 2xx 和 `{"accepted":true}` 确认接收，可配置 Bearer 凭据。 | 本地校验配置。 |
| `feishu`、`wxwork`、`dingtalk` | 将官方机器人 Webhook 固定到单一会话，发送文本并检查渠道响应码。支持普通 Webhook。 | 本地校验目标配置。成功投递后显示渠道确认状态。 |

允许声明的读取方法为 `search_catalog`、`lookup_product`、`search_orders`、`search_tables` 和 `query_metric`。每个目录项对应一个方法。数据与 MCP 服务在本机开发时也可使用环回 HTTP。读取服务地址应省略查询串，所有请求禁止重定向。

在 `/workbench/connections?workspace_id=…` 绑定后取得连接编号。目标地址、适配器、方法或凭据引用发生变化时，重新绑定会生成新的连接编号。轮换同一引用中的 Bearer 凭据值后，原绑定可继续使用。

`GET /api/workbench/connections?workspace_id=…` 返回 `data.catalog`、`data.connections`、`data.inbox`、`data.activity`。流程与调度可调用 `listConnectionChoices(workspaceId, 'read' | 'deliver')` 获取当前就绪且启用的绑定。运行时按操作编号去重，读取和投递各消费一次已接纳尝试的用量。外部渠道的成功回执是本地操作编号。遇到 `DELIVERY_UNKNOWN` 时，先在目标渠道核对，再决定是否以新编号发起投递。


内部收件箱每页 20 条，操作历史每页 30 条，均按创建时间、记录编号倒序排列。列表接口保留原有的 `data.inbox` 和 `data.activity` 数组，并在 `data.pagination.inbox`、`data.pagination.activity` 分别返回 `previous`、`next` 游标。值为 `null` 表示已到该方向的边界。

下一次请求将选中的游标作为 `inbox_cursor` 或 `activity_cursor` 传入，继续携带当前 `workspace_id`。两个列表各自保留浏览位置。返回最新时移除对应游标，即可看到翻页期间新增的记录。

## OpenAPI 只读操作

在 `SHOPGATE_WORKBENCH_CONNECTIONS` 数组中为服务登记工作区、固定基地址、只读操作和可返回的业务字段。例如

```json
{
  "id": "warehouse",
  "label": "仓库库存",
  "adapter": "openapi",
  "capability": "read",
  "workspaceIds": ["example-project"],
  "endpointRef": "SHOPGATE_WB_DEST_WAREHOUSE",
  "credentialRef": "SHOPGATE_WB_TOKEN_WAREHOUSE",
  "descriptionRef": "SHOPGATE_WB_SPEC_WAREHOUSE",
  "operations": [{
    "operationId": "stockBySku",
    "label": "查询商品库存",
    "path": "/stock/{sku}",
    "responseFields": ["sku", "available"]
  }]
}
```

`SHOPGATE_WB_DEST_WAREHOUSE` 是服务的固定基地址，可包含版本前缀，例如 `https://warehouse.example.invalid/v1`。`credentialRef` 可省略。将本地描述文件的 JSON 文本放入 `SHOPGATE_WB_SPEC_WAREHOUSE`。下面的描述与示例登记项匹配。

```json
{
  "openapi": "3.1.0",
  "info": {"title": "库存查询", "version": "1"},
  "paths": {
    "/stock/{sku}": {
      "get": {
        "operationId": "stockBySku",
        "parameters": [
          {"name": "sku", "in": "path", "required": true, "schema": {"type": "string"}},
          {"name": "includeReserved", "in": "query", "schema": {"type": "boolean"}}
        ],
        "responses": {"200": {"description": "库存", "content": {"application/json": {}}}}
      }
    }
  }
}
```

1. 在「连接管理 → OpenAPI 操作目录」选择服务。可在浏览器内载入文件或粘贴 JSON，核对其中的 GET 操作、路径及标量参数。诊断列出被跳过的操作及原因。
2. 选择操作，点击「绑定只读操作」。公共列表接口在 `data.openapiServices` 返回当前工作区的服务与诊断。`data.catalog` 中的操作含 `openapi.path`、`openapi.parameters` 和 `openapi.revision`。绑定请求向现有端点提交 `catalog_id` 和 `expected_revision`。
3. 在「操作参数」输入 `{"sku":"A-17","includeReserved":true}`，点击「执行读取」。该请求只会读取基地址下的 `/stock/A-17?includeReserved=true`。工作流也可将相同的 JSON 对象序列化为 `readConnection` 的 `input`。目标地址、操作契约或返回字段变更后，请重新绑定。

每份描述上限为 64 KiB、128 个路径。每个部署最多登记 8 个 OpenAPI 服务，每个服务 24 项操作，每项操作 16 个路径或查询参数。支持字符串、布尔、数值及安全整数，按声明校验枚举、长度及数值范围。路径变量限单个标识。支持文档内的参数、标量模式及响应组件引用。文档中的服务器地址、示例值和扩展代码均不参与请求构造。

读取需要 HTTP 200 与 `application/json`，响应体上限为 64 KiB。支持单条对象或最多 100 条对象的数组，只保留登记的标量字段，最终文本上限为 32 KiB。「检查连接」核对本地声明，实际读取后更新服务健康状态。
