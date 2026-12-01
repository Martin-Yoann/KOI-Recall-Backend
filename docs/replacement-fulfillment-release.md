# 无需寄回补发功能交付与启用说明

更新日期：2026-12-01

## 已确认业务规则

- 仅 Replace，消费者无需寄回旧品。现有获批安全说明和处置规则保持适用。
- 单一补发 SKU：`CDM-CMUL-4ML-018-CT-05`。
- 补发数量由审核人员明确批准，1–100 整数；不默认 1 件、不使用截图库存 10 件，也不直接使用未审核申报数量。
- 截图未提供对外商品名称。活动草稿必须录入获确认的英文商品名称，才能启用新流程。
- 一案一次完整补发、一个包裹、一个单号。前台保持英文，Refund 和西语入口仍隐藏。

## 操作流程

1. Owner 配置物流公司官方域名及查询模板。模板只允许官方 HTTPS 域名，使用一次 `{trackingNumber}`。
2. 在活动详情的 Replacement policy 页签准备草稿、录入名称和可选默认物流公司，再走原有 Publication review 发布。准备草稿不发布，也不继承原有发布签核。
3. 新申请提交时固定活动版本及补发规则。审核通过后，在 Replacement Fulfillment 确认实际审核数量。
4. 地址缺失或错误时，由具有原始个人资料权限的员工核实修正。系统追加加密版本，保留原始申请和邮箱。
5. 少量订单直接登记物流；大量订单下载 CSV，线下发货后上传一案一行的物流回填文件。导出仅记录审计，不标发货、不占用、不触发邮件；线下团队按案件号防止重复安排实物。
6. 批量上传先预览，30 分钟内明确提交有效行。后台逐行独立执行，浏览器关闭后仍可继续。单号按文本填写并保留前导零；Excel 导入时将单号、SKU、邮编等列设为文本，不猜测修复科学计数法。
7. 发货事实、履约完成、事件、审计和邮件任务在同一事务保存。重复请求不重复发货；同公司同单号不能分配给不同案件。
8. 物流更正必须填写原因，保留同一发货标识并增加修订。失败通知重试复用同一逻辑消息。后台分别显示发货事实和通知状态。
9. 登录详情和案件号加邮箱查询均展示最新补发信息。官网跳转不代表签收；网站不抓取物流轨迹。游客本地回执仅作提交历史。

## 权限与历史处理

新增权限 `replacement.export`、`replacement.shipment.write`、`replacement.shipment.correct` 默认仅 Owner 拥有。导出还需 `case.detail.read_pii_raw`。Owner 为 `admin@koi-platform.com`，现有角色不会被自动加权。

历史申请默认留在 Legacy review。仅 Owner 可以在核实从未发货、从未完成履约后，选择同活动已发布的补发规则并填写理由，明确转入新流程。已有单号、已完成但缺物流等历史记录禁止通过此入口转换，不补造公司、时间或历史通知。核对报告脚本默认只读：`node node_modules/tsx/dist/cli.mjs scripts/replacement-history-review.ts`。

## 数据库与邮件模板

迁移文件为 `drizzle/0033_puzzling_nocturne.sql`，新增字段默认不启用历史申请。发布应用前先在目标环境运行 `pnpm db:migrate`，再安装版本化邮件模板 `node node_modules/tsx/dist/cli.mjs src/scripts/setup-replacement-templates.ts`，之后运行 `pnpm db:drift-check`。这些命令需要使用目标环境的受控配置，不能用生产连接执行测试。

新邮件为 `replacement_shipped_v1` 与 `replacement_shipment_corrected_v1`，包含英文及人工编写西语版本。西语前台并未因此开放。更正会取消尚未领取的旧通知；已经发送中的邮件无法保证撤回。

消费者契约仍为 `openapi/toc-v1.openapi.yaml`。补发管理接口单独记录在 `openapi/replacement-fulfillment.openapi.yaml`，运行时需员工身份访问 `/admin/replacement-openapi.json`。

## 分钟级任务调度

2026-12-01 已只读核实 API 所在 Vercel 团队为 Hobby；现有 `vercel.json` 邮件任务为每日一次。当前配置不满足本流程的分钟级要求，未自动升级套餐或假定调度已经完成。

外部调度每分钟调用一次 `GET /internal/jobs/replacement-fulfillment`，请求头为 `Authorization: Bearer <CRON_SECRET>`。该入口先执行补发导入，再处理邮件 Outbox。也可分别调用 `/internal/jobs/replacement-imports` 与 `/internal/jobs/outbox`。

仓库提供 `scripts/run-replacement-jobs.mjs`：在受控调度环境配置 `REPLACEMENT_API_BASE_URL` 与 `CRON_SECRET` 后，每分钟运行 `node scripts/run-replacement-jobs.mjs`。不要把密钥放进 URL、仓库或聊天。脚本不持续运行，也不自行注册本机定时任务。

每批导入最多 50 行、20 秒启动预算、120 秒租约；到期任务可以恢复。正常无积压时目标为 5 分钟内将邮件提交供应商，送达另看回执。上线前需要观察真实连续调度、积压及供应商接收情况，数据库 queued 不能当作送达证明。

## 启用前剩余资料与验证

- 获确认的英文商品名称。
- 实际物流公司、官方域名和查询模板。
- 真实测试运单的桌面与手机直达验证。
- 外部分钟调度配置与连续执行证明。
- 测试部署的完整操作验收后，再发布活动版本。

本次本地验证使用隔离数据库及拦截外部请求的浏览器测试，不向消费者发送真实补发邮件，不改生产申请，也不自动发布活动或开启历史补发。

## 本地验证结果

- 隔离 PostgreSQL 全量回归：815 项通过，1 项跳过。跳过项为尚未配置专用连接的 Neon pooled 事务测试。
- 管理后台及用户前台生产构建通过。
- 浏览器补发专项覆盖重复导出、数量确认、物流录入与更正、导入预览与明确提交、权限限制、登录与游客实时查询，以及手机布局。外部业务请求已拦截，不生成真实发货或消费者邮件。
- 实际承运商和真实测试运单尚未提供；官网真实直达、外部分钟调度及上线后真实邮件接收仍需在启用前验证。
