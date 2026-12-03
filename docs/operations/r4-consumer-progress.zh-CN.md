# R4：分开表达履约完成与案件结案

日期：2026-12-03。本轮为 R4，本地实现和验证完成，未提交、推送或部署。保留 R1–R3 和其他已有改动，不改生产或历史事实。

## 问题与接口语义

补发登记会完成 Resolution 履约，但不会自动关闭案件。原消费者账户接口将 Resolution.completedAt 作为 resolutionDate；只限制 closed 后再显示仍不正确，因为该日期仍是履约时间。

消费者账户列表和详情现在共用 `consumerClaimProgress()`，阶段映射使用公开查询已有的 `mapToPublicCaseState()`：

- `replacement.shipment.shippedAt`：实际记录的补发发出日期，不表示签收；原物流信息及官网链接保持原样。
- `fulfillmentCompletedAt`：Resolution 确已 externally_completed 时的履约完成日期。保留旧退款和旧补发事实，不把它改称结案。
- `caseClosedAt`：当前案件确为 closed，并有 `case.status.transitioned`、nextStatus=closed 的事件时，使用最近一次真实结案事件的 occurredAt。
- `resolutionDate`：为旧客户端保留的兼容字段，与可靠的 caseClosedAt 同值；不再携带履约完成时间。
- 没有可靠结案事件时，不返回 caseClosedAt 或 resolutionDate。不能从 updatedAt、发货时间、履约时间补造；重新打开的案件不显示之前的结案日期。

尚在 approved / closure_review 的已履约案件显示 remedy_issued（对应公开查询 resolution_in_progress），不再提前显示 resolved。包括旧退款和旧补发，完成事实改由 fulfillmentCompletedAt 保留。真正 closed 的有补救案件仍为 resolved；无 Resolution 的结案保持中性 closed。没有改写任何数据库历史字段。

## 前台

普通申请列表、普通详情、仪表盘列表与仪表盘详情共用日期展示：

- 新补发显示 Replacement shipped，采用 shipment.shippedAt。
- 历史退款显示 Refund completed；旧补发显示 Replacement fulfillment completed。
- 有真实结案时间才显示 Case closed。
- 不信任旧缓存或游客回执中的 resolutionDate 作为结案证据；游客详情继续从受限公开查询读取当前事实。
- 仪表盘独立旧日期逻辑一并移除，进度条末阶段明确标为 Case closed；已有履约事实不再引出推算的完成日期。
- 同步 ConsumerClaim 类型，添加手写英／西语文案，语言入口仍保持隐藏。

## 修改与验证

API：consumer-auth 路由、`src/modules/cases/consumer-claim-progress.ts`，新增纯函数和真实数据库接口测试。前台：ConsumerClaim 类型、日期助手和组件、两套详情、列表、语言词典，以及可重复执行测试命令。

- API R4 纯函数测试：14 项通过。
- API R4 真实接口集成：7 项通过，验证登录列表／详情一致、与公开查询阶段和物流一致、真实结案与不同发货／履约日期、缺少结案事件、旧退款金额、旧补发和无 Resolution 案件。
- 全部数据库集成：24 组、204 项全部通过，零跳过，包含 R1–R3 及历史流程回归。
- API 默认单元／HTTP：745 项通过、205 项跳过；其中 204 项数据库已另行全部通过，剩余为专用 Neon 连接检查，未用生产连接替代。
- Front：原申请／认证／语言／召回支持与新增日期测试，共 21 项通过。生产构建和类型检查通过。
- Front 浏览器：26 场景通过，覆盖普通及仪表盘列表／详情、三种不同日期、历史记录、缺失结案证据与游客回执；零业务写入。
- 相关 Lint、OpenAPI 和 Drizzle 检查通过。接口契约没有新增公开查询字段，账户接口新增字段语义如上。

重复执行：API 使用受保护的本机隔离数据库测试入口；Front 使用 `npm run test:claim-progress`、生产构建后 `npm run test:claim-progress-browser`。浏览器脚本只允许本地地址，所有外部业务请求均拦截，自动关闭它启动的本地服务。

没有生产测试写入、真实邮件、Blob 或 Redis 调用。供应商接受、实际送达、真实物流跟踪及云端分钟调度仍不属于本轮验收。
