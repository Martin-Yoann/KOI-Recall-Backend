# 新域名配置与 R1—R6 发布说明

日期：2026-12-03。生产环境归属：Vercel `team_kr2QVg2DrMUXTky7kRpJLkI7`。

## 地址与配置

| 用途         | 地址                                                  |
| ------------ | ----------------------------------------------------- |
| 消费者网站   | https://www.koiimporterinc.com                        |
| 管理后台     | https://admin.koiimporterinc.com                      |
| 独立 API     | https://koi-recall-backend.vercel.app                 |
| 邮件事件回调 | https://koi-recall-backend.vercel.app/webhooks/resend |
| 即时缓存刷新 | https://www.koiimporterinc.com/api/revalidate         |

管理后台域名不是 API。两个 Next.js 项目的生产 `NEXT_PUBLIC_API_URL` 均明确指向上述独立 API。API 的 `CONSUMER_WEB_BASE_URL` 从旧域名改为新消费者网站，覆盖后续验证、重置密码及业务邮件中由此配置生成的链接。`WEB_REVALIDATE_URL` 已指向新网站，保持原有共享密钥。

API 生产跨域白名单允许新 www、根域名及 admin 来源，以及两个项目默认 vercel.app 来源；不使用通配符，也不开放生产环境的 localhost 来源。用户确认旧域名不再保留后，已移除旧 www、旧根域名和旧 admin 三个来源，不再信任停用的域名。

唯一 Owner 账号仍为 `admin@koi-platform.com`。网站域名迁移不改变数据库账号、角色、授权或历史申请。浏览器登录信息按网站来源隔离，新域名首次使用需要重新登录，旧域名登录信息不会自动迁移。

## 发信与收信

新域名已在现有 Resend 账号中添加并验证通过，ID `15a6f97d-c407-4eee-80ed-f9b83fd2709b`。现有发送专用密钥的域名范围是 All domains，无需创建或轮换凭据。

在 Cloudflare 为 `koiimporterinc.com` 新增以下记录，未改动既有网站记录、Zoho MX、根域名 SPF 或 Zoho DKIM：

| 类型  | 名称              | 内容                                              |
| ----- | ----------------- | ------------------------------------------------- |
| TXT   | resend._domainkey | Resend 为此域名生成的 DKIM 公钥，以服务商页面为准 |
| CNAME | rsend             | rsend.forge.rmta.net，DNS Only                    |
| CNAME | send              | send.forge.rmta.net，DNS Only                     |
| TXT   | _dmarc            | v=DMARC1; p=none;                                 |

新域名使用 Resend 当前提供的 Forge CNAME 配置，不照搬旧版 send 子域名的 MX/TXT 示例。DMARC 从不拦截的策略开始；此处未配置报告收件地址，因此不宣称已建立 DMARC 报告收集。

生产 `RESEND_FROM_EMAIL` 切换为用户提供的 `recall@koiimporterinc.com`。Resend 负责系统发信，Zoho 继续负责现有收信。发信域名验证通过不代表已核对 Zoho 中该具体邮箱的创建、别名或回复收信；需在 Zoho 单独确认。未修改已发布活动文案、客服资料或历史邮件。

新域名测试邮件已从 `recall@koiimporterinc.com` 通过应用现有 Resend 适配器发往用户授权的专用测试邮箱，服务商显示 delivered，用户确认收件箱收到。测试内容的前台、后台链接均使用新域名。此验证覆盖发信与送达，不代表已测试消费者回复邮件到 Zoho。

旧域名 `koiimprtinc.com` 的 DNS 由 Hostinger 管理，旧 www 当前无法解析。用户明确不再保留旧域名，因此不设置旧站跳转、不续费或更改旧 DNS。过去邮件中的旧链接不会自动改写；需要从新网站重新获取验证、重置密码等链接。未批量重发历史业务邮件。

## 发布与验证范围

三仓库分别提交 R1—R6 对应改动；保留 keep 分支和无关工作区内容。未变更数据库结构、历史活动版本、补救选项、语言入口或套餐调度。

发布前：API 完整套件 763 项、隔离 PostgreSQL 完整 223 项已通过；最终源文件补发/活动/消费者流程定向集成 61 项通过；前台 21 项检查与生产构建通过；后台 16 项检查、浏览器回归与生产构建通过。Neon 专用云连接不在上述本地结果内。

发布后应核对三个部署的提交、API 存活/就绪、两个新域名、前后台跨域、活动内容、鉴权与非写入校验；通过专用测试邮箱核对新发件域名与链接。生产校验不使用真实申请执行发货、审批、更正或导入；这些业务写入分支在隔离数据库覆盖。分钟级云调度、真实物流和退款接入继续保持既有边界。
