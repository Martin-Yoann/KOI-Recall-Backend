# R2：审核数量权限与更正原因

日期：2026-12-02。基线：API `4769974`，Admin `d16d634`。本记录仅涉及 R2，不表示 R1、R3–R6 已修复或发布。

## 触发与修复

已批准、未发货的 `no_return_v1` 换货案件，原数量入口以物流写入权限授权且不要求原因。本次将 `PUT /admin/cases/:caseRef/resolution/replacement-items` 改为审核权限 `case.status.transition`，在写入事务中重新读取员工状态、角色与当前权限。旧会话声明有权限而数据库已撤权时返回 403，不改数量、版本或成功审计。

原因去除首尾空白后须为 10–1000 字符。数量为 1–100 整数。固定 SKU、名称必须匹配提交时捕获的策略，保留已有商品行标识。过期版本返回 409；非法数据、已发货或不适用流程拒绝修改。数量更新增加版本，旧批量预览不能继续写入。

同一事务保存数量、事件和审计：操作者与时间、新旧数量均可追溯；原因经字段加密后记录在事件中。普通事件不包含明文原因或地址，普通审计仅保留结构化数量信息。收件资料仍要求物流写入与原始个人信息读取权限；不接受数量与地址混合更新。

Admin 按权限分别显示数量、收件资料与发货操作。仅有审核权限无需额外物流权限；原因必填并有长度提示。接口契约同步要求 `reason`。

## 修改位置

- API：`src/routes/replacement-fulfillment.ts`、`src/modules/replacement-fulfillment/service.ts`、`src/modules/resolutions/drizzle-case-resolution-service.ts`、`src/shared/errors.ts`、`src/modules/staff/audit-metadata.ts`。
- 契约：`src/contracts/replacement-fulfillment.ts`、`openapi/replacement-fulfillment.openapi.yaml`。
- 专项集成测试：`tests/replacement-quantity.integration.test.ts`。
- Admin：`replacement-workspace.tsx`、`shipment-form.tsx`，浏览器回归 `scripts/replacement-regression.cjs`。

## 验收证据

- R2 专项真实 PostgreSQL 集成测试 14 项通过：物流直调拒绝、事务内撤权、审核专属权限、更正原因加密与审计、缺失/短原因、数量 0/小数/101、不同 SKU/名称、过期版本、已发货、地址权限、旧预览失效，以及新数量贯穿 CSV、邮件任务和消费者投影。
- 仅包含 R2 的验证副本：22 组、184 项数据库集成测试全部通过，零跳过；包括既有历史退款及旧补发流程。
- Admin 单元测试 13 项通过；生产构建、类型检查和浏览器验证通过。浏览器同时包含原 15 项权限/会话检查，以及审核/物流权限分离、必填原因、重复导出、物流更正与批量提交回归。
- API 类型、Lint、OpenAPI 和 Drizzle 检查通过。默认单元/HTTP 检查 673 项通过、185 项跳过；其中 184 项数据库测试已在上述隔离数据库单独全部通过，剩余 1 项为专用 Neon 连接检查，未以生产连接代替。
- 所有数据写入测试均针对本机隔离数据库；未触达真实邮件、Blob、Redis 等供应商。通知结果仅表示任务生成，不表示真实邮件供应商接受或送达。

## 保留边界

其他工作区原有修改保留；验证副本按函数范围抽取 R2，未借用待修 R3/R5/R6 的行为证明 R2。未改生产活动、历史案件、退款开关或调度。未自动提交、推送或部署。
