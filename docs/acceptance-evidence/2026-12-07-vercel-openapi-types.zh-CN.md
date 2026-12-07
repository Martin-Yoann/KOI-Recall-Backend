# Vercel OpenAPI 类型诊断修复

日期：2026-12-07。修复基线：`c8863f43fe13ca57035b195b336ac03626928c04`。

## 原因与修改

本地完整项目 `tsc --noEmit` 通过，但 Vercel Node builder 的逐文件 TypeScript language service 未能通过 pnpm 的间接依赖路径加载 OpenAPI 类型。首先表现为 `.openapi()` 扩展缺失，并导致下游隐式 any；补齐扩展类型后，还需补齐 OpenAPI operation 类型，否则路由 method 被推导为 string、输入类型变为 never。

仅将以下两个已在锁文件中的包声明为直接生产依赖，并固定为原有版本：

- `@asteasolutions/zod-to-openapi`：`8.5.0`，提供 Zod OpenAPI 扩展声明。
- `openapi3-ts`：`4.6.1`，提供 OpenAPI operation 与路由配置的基础类型。

`pnpm-lock.yaml` 只增加根 importer 的两个依赖条目，未更改任何已解析包版本。未修改业务源码、权限、错误处理、接口契约、数据库、定时任务或前后台页面；未关闭类型检查、设置 noCheck 或增加 any 断言。

## 复现与验证

使用本地安装的 `@vercel/node` builder 的实际 TypeScript register 编译路径，沿用项目配置与逐文件调用方式：

1. 修改前，单独编译 disposal、campaign、claim 契约可复现 `.openapi()` 缺失诊断；本地普通完整项目类型检查仍通过。
2. 仅增加扩展依赖后，`.openapi()` 诊断消失，但全生产源码检查仍检出路由 method/string 与输入 never 诊断。
3. 补齐两个直接依赖后，全部 **155 个生产源码文件，0 个诊断批次**。
4. `pnpm build` 通过：完整类型、OpenAPI 契约一致性、Drizzle 迁移检查均通过。格式及 Git 空白检查通过。
5. 单元回归 **763 项通过、0 失败**；234 项数据库相关用例在该轮跳过。另行执行 P2 撤权拒绝审计真实本地数据库套件 **29 项通过、0 失败、0 跳过**。

单元全回归在隔离文件副本执行，原有 `replacement-shipment.integration.test.ts` 未提交修改未混入；该文件在验证副本使用 HEAD 版本。原工作区修改保留。P2 数据库及最终接口契约测试在当前工作区执行，使用隔离环境配置，不调用真实邮件或物流。

本记录描述发布前的原因及验证证据。生产部署状态、实际构建日志和上线后的只读检查另行核对；不能仅以 Vercel READY 判定类型诊断消失。
