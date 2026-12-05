# Temu 日报数据源契约

在工作空间内启用方法为 `temu_daily_report` 的只读连接。看板通过 `POST /api/workbench/marketplace?workspace_id=…` 发送 `action: "fetch"`、`store`、`site`、`day`、连接绑定 UUID `connection`、看板已有日报的整数 `revision` 和本次读取的 UUID `requestId`。首次写入的 `revision` 为 0。成员需要空间编辑权限和连接读取所用的运行权限。

## 单页与分页

第一次查询仍是以下 JSON 字符串。data 连接接收查询参数 `q`，返回包含 `text` 字符串的 JSON 对象。使用默认 MCP 查询协议的工具接收 `query` 字符串，返回相同的日报 JSON 文本。

```json
{"store":"华东店","site":"美国","day":"2026-11-29"}
```

原有单页响应继续有效。

```json
{"store":"华东店","site":"美国","day":"2026-11-29","source":"Temu 店铺日报","products":[{"spu":"SG-1","name":"水杯","impressions":100,"clicks":8,"orders":2,"units":3}]}
```

需要分页时，数据源在首次读取时选定一个不可变、有稳定商品顺序的快照。每个分页响应都返回该 `snapshot`。有下一页时返回 `nextCursor`。例如，第一页的日报文本为

```json
{"store":"华东店","site":"美国","day":"2026-11-29","source":"Temu 店铺日报","snapshot":"release-42","nextCursor":"p2","products":[{"spu":"SG-1","name":"水杯","impressions":100,"clicks":8,"orders":2,"units":3}]}
```

看板随后向同一连接、同一方法发送以下查询。数据源应按指定快照处理游标，快照已经失效时返回读取错误。

```json
{"store":"华东店","site":"美国","day":"2026-11-29","snapshot":"release-42","cursor":"p2"}
```

末页省略 `nextCursor` 或返回 `null`。可选的响应字段 `cursor` 回显本页查询游标。

```json
{"store":"华东店","site":"美国","day":"2026-11-29","source":"Temu 店铺日报","snapshot":"release-42","cursor":"p2","nextCursor":null,"products":[{"spu":"SG-2","name":"杯盖","impressions":12,"clicks":0,"orders":0,"units":0}]}
```

## 校验、用量与重放

- `snapshot` 和游标为 1–256 个 ASCII 字符，可使用字母、数字以及 `_ . ~ : + / = -`。这些值只作为绑定连接的查询数据。两次使用同一个快照和游标应返回完全相同的一页。
- 业务日使用店铺当地的 YYYY-MM-DD 日期。每个商品须提供 SPU、名称和四个计数。SPU 最长 100 字符，名称最长 160 字符，展示、点击、订单、销售件数都是 0 至 2,147,483,647 的整数。
- 店铺、站点、业务日、来源和快照在各页保持一致。SPU 在整份日报中唯一。每个非末页至少有一个商品，已出现的续页游标不能再次使用。当天没有业务时可返回一页空的 `products`。
- 每页日报文本最多 32 KiB，以 UTF-8 字节数计算。整次读取最多 320 页、8 MiB 日报文本和 10,000 个商品。底层连接继续执行自身的传输封装大小和超时限制。
- 第一页沿用 `requestId` 作为连接操作编号，之后依次使用 `marketplace:<requestId>:page:2`、`marketplace:<requestId>:page:3`。同一成员以相同连接、参数和请求编号重放时，成功页复用已有连接回执。每个新页操作沿用连接器的权限和用量核算。
- 全部页面校验通过后，看板复核成员权限和连接绑定，在一个数据库事务内写入完整日报。中途失败会保留原日报。已经发生的连接读取有各自的操作和用量记录。连接操作若已终止且不可重放，修复数据源后可用新 `requestId` 重新读取整份日报。
- 看板保存连接名称和数据源声明的来源。提供快照时也保存快照标识。相同来源和相同商品内容复用当前日报版本。更新已改变的日报需要匹配当前看板版本。
