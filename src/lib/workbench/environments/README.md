# 项目环境业务报表

## 运维注册

1. 为一个工作区分配独立的数据目录和模板目录，以只读方式挂载给固定 helper。两者须为互不包含的实际目录。业务数据使用 UTF-8 CSV 或表格 JSON。文件名只取挂载目录下普通文件的名称，模板文件由运维维护。
2. 在模板目录保存下例为 `store-sales.json`。按**原始文件字节**计算 SHA-256，在服务端 `SHOPGATE_WORKBENCH_RUNNERS` 中登记模板 ID 和 64 位小写十六进制摘要。绑定中的 `workspaceIds` 只填一个空间，模板中的 `workspaceId` 必须与它一致。

```json
{"version":1,"id":"store-sales","workspaceId":"shop","groupBy":["门店"],"sum":["收入"],"sort":{"column":"收入","direction":"desc"},"limit":20}
```

本机 runner 登记示例。部署时用实际摘要替换占位符。

```json
[{"kind":"local","id":"reports","label":"门店报表","workspaceIds":["shop"],"readDirectory":"/srv/shop/data","reportDirectory":"/srv/shop/templates","reports":[{"id":"store-sales","sha256":"<模板文件 SHA-256>"}]}]
```

3. SSH 或 K3s 使用同样的 `reports` 登记，在既有 runner 配置启用 `projectFiles: true`。将 `profile-table.mjs`、`profile-files.mjs`、`profile-report.mjs` 部署在一起，沿用既有固定入口 `/usr/local/bin/shopgate-profile-table`。在该空间专用远端账号或容器的 helper 环境设置 `SHOPGATE_TABLE_FILES`、`SHOPGATE_REPORT_TEMPLATES` 两个只读目录以及 `SHOPGATE_REPORT_WORKSPACE=shop`。运行请求通过标准输入传递。服务端连接登记决定主机、Pod 和命令。
4. 在该工作区的连接器页面绑定并启用只读环境。更新模板时同时更新登记摘要，按连接器提示重新绑定新的配置版本。只有当前有效绑定会列入环境页。

## 运营使用

打开“项目运行环境”，选择已授权环境，点击“查看文件”。在“业务报表”选择模板及 CSV 或 JSON 文件。点击“核对文件版本”确认输入行数和汇总列，再点击“生成汇总报表”。技术明细给出模板、数据、结果摘要及本次读取编号。文件发生变化时重新核对。报表只读取挂载文件，结果通过既有连接操作记录留存。

助手须在已发布配置中授权该只读连接。使用 `read_authorized_source` 先列出绑定，再在该绑定的 `read` 操作中传入 JSON 文本。依次使用 `{"action":"list_reports"}`、`{"action":"list"}` 选择已登记模板和文件，用 `{"action":"report_snapshot","template":"store-sales","file":"orders.csv"}` 获取两项摘要。最后使用 `run_report` 并带上相同的 `template`、`file`、`templateSha256` 和 `sourceSha256`。幂等重读使用原操作编号，重新核对当前文件使用新的操作编号。

每个环境最多登记 16 个模板。每份模板最多 8 KiB，支持 1–3 个分组列和 1–4 个求和列，按一个求和列升序或降序排序，等值按分组键稳定排序。字段名支持中英文、数字、空格、下划线和连字符。输入最多 2 MiB、10,000 行、40 列，最多 512 个组、32 行输出，结果受 helper 原有超时和输出字节上限保护。金额支持六位小数的定点求和，空值跳过，非法数字或超限直接失败。JSON 表格形如 `{"columns":["门店","收入"],"rows":[["东店",10.2]]}`。

`reports.test.ts` 使用临时目录和真实固定本机子进程，覆盖 CSV 与表格 JSON、摘要变化、权限范围、符号链接和资源限制，供主线程串行验收。
