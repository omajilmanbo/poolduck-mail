# 开发入口与验证流程

本文集中维护开发过程入口。README 只描述产品，不再维护本地命令、测试步骤、部署状态或 Issue 顺序。

## 1. 技术基线

- Frontend：Next.js（App Router）+ TypeScript + Tailwind CSS
- Backend：NestJS + Node.js 24 LTS + TypeScript
- Database：PostgreSQL 16 + Prisma
- Auth：JWT + RBAC
- Mail：本地和 CI 使用 mock 或注入的离线 OCI 桩。Staging 全局模式见 [ADR-033](decisions/ADR-033-global-mail-mode.md)。
- Test：Vitest / Testing Library、Jest / Supertest、Playwright
- CI：GitHub Actions

前后端在仓库根目录执行 `nvm install` 与 `nvm use`（nvm-windows 按 `.nvmrc` 的完整版本安装和切换）。CI 从同一文件选择 Node；两个 Dockerfile 钉住对应补丁和多架构基础镜像摘要。更新补丁时三处一起改，重新构建并验收 Staging 工件对，见 ADR-030。

技术选型以 `docs/decisions/ADR-004-tech-stack-for-mvp.md` 为准。

## 2. 本地 Compose 快速启动

运行前确认 Docker / Docker Compose 可用，且默认端口 `3000`、`3001`、`5432` 未被占用。不要在 `.env`、Compose 文件或文档中写入真实 secret、客户数据或邮件凭据。

1. 创建本地配置：Windows 执行 `copy .env.example .env`；macOS/Linux 执行 `cp .env.example .env`。
2. 启动容器组：`docker compose up -d --build`。
3. 检查状态：`docker compose ps`。
4. 写入安全示例数据：`docker compose exec backend npm run local:seed`。
5. 执行 API smoke：`docker compose exec backend npm run smoke:api`。本地固定夹具仅限 local/test。Staging 使用[手册中的私有输入](staging-manual.md)及显式 `--staging`。
6. 打开工作台：`http://localhost:3000/`。

健康检查：

- Frontend：`GET http://localhost:3000/healthz`
- Backend：`GET http://localhost:3001/health`

常用命令：

- 仅启动 PostgreSQL：`docker compose up -d postgres`
- 查看日志：`docker compose logs -f backend` 或 `docker compose logs -f frontend`
- 停止容器组：`docker compose down`
- 删除本地数据库卷：`docker compose down -v`

## 3. 提交前验证

### 群发 mock 浏览器验收

用专用 PostgreSQL 16 库，按锁文件安装两端依赖，运行迁移并启动前后端。后端与验收进程共用该库的 `DATABASE_URL`，配置 `APP_ENV=test`、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false` 和测试专用 `JWT_SECRET`。前端构建时设置 `NEXT_PUBLIC_API_BASE_URL`，浏览器验收以 `PLAYWRIGHT_BASE_URL` 指向前端。填写本地环境变量时不要提交其值。

在 `frontend/` 执行 `npm run test:e2e -- bulk-mail.spec.ts`。用例创建独立的虚构租户，在浏览器中确认一批三人两地址的通知，查询 PostgreSQL 的组调用、核对页内两项展开，并撤销该测试操作员的一处授权验证历史访问。需要手工操作时，在同一测试环境的 `backend/` 执行 `node scripts/bulk-mail-mock-fixture.mjs prepare`，用输出的临时租户码和密码以 `bulk-operator` 登录。每次准备生成独立合成租户，测试结束可回收专用库。

用相同的测试环境配置在仓库根目录执行 `npm --prefix backend run test:bulk-mail-groups`，另行核对 50＋1 分组、并发领取、重试、停发以及响应丢失后的恢复。该检查使用同一 PostgreSQL 实例上的临时数据库。需要观察真实 UTC 分钟切换时，在已构建的 `backend/` 执行 `node scripts/bulk-mail-processor-test.mjs --wait-for-window`，核对每分钟两个地址的模拟限额下三地址分两次完成。

群发工作区、两种角色和全局配置的 HTTP 回归见 `backend/test/bulk-mail-api.spec.ts`。`test:bulk-mail-groups` 在本机 PG16 使用合成租户及离线 OCI 传输，验证有、无历史登记的两代批次、明确退订、首次领取与重试，并核验组请求与回执。在相同本机 PG16 环境执行 `node backend/scripts/oci-pacing-pg16-test.mjs --mode-pinning` 可验证扫码新旧任务、重试与回退围栏。

### 群发保留与应用回退验收

在仅供本次验收的本机 PostgreSQL 16 实例配置测试连接，设置 `APP_ENV=test`、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`。在仓库根目录运行 `npm --prefix backend run test:bulk-mail-retention`。脚本新建随机数据库，先应用首轮迁移并创建甲乙两租户，再升级并验证，最后回收该库。测试通过数据库时钟推进删除窗口。两个环境名在测试进程内切换，始终使用同一个本机临时库。

复验已有数据升级及旧应用回退时，在独立检出中构建 [#263 固定提交](https://github.com/omajilmanbo/poolduck-mail/commit/8ac799aababae5847c82190a0cfc612b6f1a5287) 的后端，设置 `BULK_RETENTION_BASELINE_DIST` 为其 `backend/dist` 绝对路径，再运行同一命令。CI 的 PG16 作业也构建该版本，用它创建首轮批次及退订。在 `test:bulk-mail-groups` 中用 `52630b8` 引入的重分组流程生成真实 mock 拒绝和后续组，另验旧组缺少闭合证据时保留，闭合后可整批清理。旧版 Staging 删除应因批次引用创建人的外键回滚，目标保留 `staging_deleting` 与暂停订阅。旧版 Production 终结应在群发数据尚存时回滚。恢复候选应用后，经原平台入口重试。

对 [#263 审阅版](https://github.com/omajilmanbo/poolduck-mail/commit/3d3dab74ac7897d42093da552c9d981f594e999c) 重复升级和应用回退时，将同一变量指向该版的编译目录，在 `backend` 运行 `node scripts/bulk-mail-retention-test.mjs --review-baseline`。该模式从含地址规范化的旧库结构创建样本。CI 分别编译并验证两个固定版本。

验收包括闰日毫秒边界、跨闰年的 366 天、冻结及恢复、等待批次锁后的复检、未知调用闭合、注入错误后整批回滚、重跑、审计独立到期和退订继续阻止预览。Staging 经登录、验密和 HTTP 删除重放后，甲的七类群发记录均为零，乙各类保留。清理期间群发 mock、扫码 mock 和真实发信入口调用均为零。

同一脚本另经两个真实 mock 处理器生成预约。甲的一次双地址群发和一次扫码用满两次请求、三个地址的额度。注入整租户删除失败后保留原预约，删除成功及重放后仅留匿名分钟合计。乙在同一分钟受请求和地址上限约束，跨分钟仍受当日上限约束，跨 UTC 日后可恢复扫码。同一平台 Session 查询 `/api/platform/audit-logs`，核对仅销毁一个群发批次的执行记录和其他类型的零计数。

### 通用检查

至少执行与变更相关的命令：

- Backend：`cd backend && npm run build && npm test && npm run db:validate`
- Frontend：`cd frontend && npm test && npm run build`
- 容器链路：启动容器组后执行 seed 与 API smoke

完整测试分层、异常矩阵和历史验证记录见 `docs/testing.md` 与 `docs/testing/`。

本机 API 状态与延迟验收使用回环 HTTP 和固定时钟，命令与预期计数见[可观测性策略 §5.1](observability.md#51-api-5xx-与-p95-的本机核验)。

本地质量门禁命令：

- Backend：`npm run lint`、`npm run typecheck`、`npm test`、`npm run build`
- #247 首次改密会话验收：将 `DATABASE_URL` 指向可建库的本机 PostgreSQL 16 回环地址，设置 `APP_ENV=test`、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`，在 `backend/` 执行 `npm run test:initial-password-session`。脚本只创建并删除随机命名的合成数据库，使用两套独立 Cookie 会话验证撤销、并发、跨租户和事务回滚，同时打印 100 次顺序查询的本机延迟样本。
- #247 双浏览器验收：先在 `backend/` 执行 `npm run build`，并安装两端锁定依赖和 Chrome；使用同一组本机 PostgreSQL 回环地址与上述 test/mock 环境变量，在 `frontend/` 执行 `npm run test:initial-password-browser`。脚本只接受原生 PostgreSQL 回环地址与可选 `schema=public`，清除查询参数后重建管理库与随机测试库连接；临时启动只监听 `127.0.0.1` 的 Backend 与 Next，用两个隔离 Chrome 上下文验证首次改密、旧浏览器刷新回登录页及新密码重新登录，结束时确认端口释放并删除测试库。可先用 `node scripts/initial-password-session-browser-test.mjs --check-config` 离线检查配置；不使用共享 Staging 账号。
- ADR-011 地点和人员恢复：将 `APP_ENV` 设为 `test`，`DATABASE_URL` 指向有建库权限的本机 PostgreSQL 16。在仓库根目录运行 `npm --prefix backend run test:location-person-restore`。脚本分别创建默认时区为 `UTC` 和 `Asia/Tokyo` 的合成临时库，用 mock 验证删除时间、前端倒计时、等锁跨截止、审计和到期清理，结束后删除临时库。详见[测试说明](testing.md#410-issue-104-延迟删除与恢复)。
- 在 `backend/` 执行 `npm run capacity:test`，用离线合成样本验证负载参数、逐请求对账和 TSV 窗口增量。容器 I/O 汇总命令见[容量测试 Runbook](testing/staging-capacity-runbook.md#61-离线汇总容器-io)。
- 验证扫码动作提示时，设置 `APP_ENV=test`、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`，将 `DATABASE_URL` 指向具有建库权限的本机 PostgreSQL 16。主机可填 `localhost` 或 `127.0.0.1`，查询参数仅支持可选的 `schema=public`。在 `backend/` 执行 `npm run test:scan-action-history`。脚本先运行离线配置断言，再连接本机 `postgres` 管理库，创建随机命名的合成测试库。迁移、扫码、取消与授权历史验证均在测试库中执行，结束后删除该库。
- #139 全局预约验收：准备一次性本机 PG16，设置 `APP_ENV=test`、`DATABASE_URL` 指向其回环地址，账号须可创建数据库。在 `backend/` 执行 `npm run test:oci-pacing-pg16`。脚本迁移并清理自己的随机数据库，邮件调用只进入内存 fake。[断言和结果](testing/local-oci-pacing-2026-11-19.md)
- #209 平台地点调额审计：[初始化一次性 PostgreSQL 16 夹具并执行 HTTP 与 SQL 对账](#8-平台地点调额审计本机验收)。
- #211 离线数据库验收见[运维手册的完整性检查步骤](operation.md#offline-integrity)。在 `backend/` 执行 `npm run test:offline-integrity` 可复现迁移回填及反例测试。设置 `APP_ENV=test` 或 `local`，将 `DATABASE_URL` 指向专用本机 PostgreSQL。测试账号需能创建临时数据库和 pgcrypto 扩展。脚本在新建的数据库内构造样本，结束时删除测试库。
- ADR-023 租户生命周期迁移：在 `APP_ENV=local` 或 `test`、`DATABASE_URL` 指向本机 PostgreSQL 时，
  于 `backend/` 执行 `npm run test:tenant-lifecycle-migration`；脚本仅创建并删除随机命名的合成测试数据库。
- 在相同本地环境下，于 `backend/` 运行 `npm run test:platform-provisioning-transaction`。脚本在临时数据库中经平台登录和 HTTP 开通，用独立 SQL 连接核对事务中途失败、提交时拒绝、成功审计拒写、真实提交后丢失确认、同键恢复和租户码碰撞重试，结束后删除该库。
- 合成订阅：在 `APP_ENV=local` 或 `test`、`DATABASE_URL` 指向本机 PostgreSQL 时，于 `backend/` 执行
  `npm run test:synthetic-subscriptions`。连接字符串仅接受本机回环地址和可选的 `?schema=public`。
  脚本在随机命名的临时数据库中运行三个种子脚本，验证旧记录续期、跨年与重复执行，完成后删除该数据库。
- #160 平台删除事务：在相同本地环境下，于 `backend/` 执行 `npm run test:platform-delete-transaction`；
  脚本只在随机命名的临时数据库中验证并发重放、订阅更新竞态与失败回滚，完成后删除该数据库。
- #161 平台恢复事务：在相同本地环境下，于 `backend/` 执行 `npm run test:platform-restore-transaction`；
  脚本只在随机命名的临时数据库中验证恢复期限、并发、独立业务状态与失败回滚，完成后删除该数据库。
- #162 Production 当前对象墓碑事务：在相同本地环境下，于 `backend/` 执行 `npm run test:platform-tenant-purge-transaction`；
  脚本只在随机命名的临时数据库中验证到期边界、全关联清理、失败回滚、重试、跨租户隔离和历史字段不变，完成后删除该数据库。
- #163 Production 清理调度：在相同本地环境下，于 `backend/` 执行 `npm run test:platform-tenant-purge-scheduler`；
  脚本在随机命名的临时数据库中验证 25 个合成 tenant、双 worker、重启、失败重试与错误环境。
- #164 Staging 即时清理：在相同本地环境下，于 `backend/` 执行 `npm run test:staging-tenant-deletion`；
  脚本在随机命名的临时数据库中验证验密、环境隔离、完整 FK 图、补偿重试、重复请求及跨租户隔离。
- #166 跨模块 HTTP 验收：在相同本地环境下，于 `backend/` 执行 `npm run test:tenant-deletion-acceptance`；
  脚本使用随机命名的临时数据库、合成租户和 mock 邮件 provider 验证认证、订阅/扫码/邮件门禁、恢复、到期墓碑及 Staging 全图清理。
- #166 迁移回滚守卫：在相同本地环境下，于 `backend/` 执行 `npm run test:tenant-deletion-rollback`；
  脚本仅在临时数据库中验证三层 rollback 对删除中状态的拒绝，以及状态清空后的逆序回滚。
- Frontend：`npm run lint`、`npm run typecheck`、`npm test`、`npm run build`
- 关键 E2E：按下节从干净构建启动前端并运行浏览器用例。

### 关键 E2E 本机复现

1. 为每组准备独立的本机 PostgreSQL 16 合成数据库，并将 `DATABASE_URL` 指向该库。安装 Chrome 并设置
   `PLAYWRIGHT_CHANNEL=chrome`。从仓库根目录执行 `npm --prefix backend ci`、`npm --prefix backend run db:deploy`、
   `npm --prefix backend run local:seed` 和 `npm --prefix frontend ci`。
2. 在构建前设置 `NEXT_PUBLIC_API_BASE_URL=http://localhost:3001`，在无 `.next` 的检出中执行
   `npm --prefix frontend run build`。设置 `CORS_ORIGIN=http://localhost:3000`、合成 `JWT_SECRET`、
   `MAIL_PROVIDER=mock` 和 `REAL_MAIL_SEND_ENABLED=false`。分别以 `MAIL_MOCK_SEND_RESULT=success` / `failure`
   启动独立的 `npm --prefix backend run start:dev` 进程，并以 `npm --prefix frontend run start` 启动前端。
3. 等待 `/health` 和 `/healthz` 返回 200。验证冷启动时，让下面的 Playwright 用例发出新进程的首次 `/audit`
   请求。它同时检查 HTTP 200 和下载文件的原始字节。

   ```sh
   npm --prefix frontend run test:e2e -- e2e/history-exports.spec.ts -g 'tenant audit CSV still downloads the original bytes'
   ```

4. 为 `success` / `failure` 分别设置 `E2E_EXPECT_MAIL_STATUS=sent` / `queued`，各执行一遍
   `npm --prefix frontend run test:e2e`。
   CI 每组都保留前后端日志及失败时的 Playwright trace。

## 4. 开发文档入口

- 研发流程：`docs/workflow.md`
- 架构与 ADR：`docs/architecture.md`、`docs/decisions/`
- 数据库与 API：`docs/database.md`、`docs/api.md`
- 环境与网络：`docs/environments.md`、`docs/network.md`
- Local/Staging/Production 部署：`docs/deployment.md`
- Staging 人工操作：`docs/staging-manual.md`
- 测试与发布：`docs/testing.md`、`docs/release.md`
- 运维：`docs/operation.md`
- 基础设施与台账：`docs/infrastructure.md`、`docs/inventory/`
- Issue 归档：`docs/issue-archive.md`

## 5. 开发约束

- 每次只实现当前 Issue 的 Scope，不实现 Out of scope。
- MVP 邮件发送只使用 mock/sandbox provider。
- 不提交 secret、token、真实客户数据、Gmail 凭据或 OAuth refresh token。
- 涉及认证、授权、tenant isolation、订阅、数据库、API 或邮件发送时，先读取相关 ADR。
- 行为变化按 `AGENTS.md` 的文档策略更新对应主题文档。

## 6. 用户名/邮箱登录手工验证（Issue #99）

只使用 Local/Staging 合成账号：

1. 执行最新 migration 与 `local:seed`，用
   `tenant_code=10CA000001`、
   `identifier=local-operator` 登录，确认 operator username 登录成功。
2. 使用同一 operator 的 `operator@example.local` 登录，确认可选邮箱路径成功；使用
   `tenant-manager@example.local` 确认 tenant_manager 邮箱登录成功。
3. 以 tenant_manager 进入“用户管理”，创建只有 username、没有邮箱的 operator；退出后使用该 username
   登录。补充邮箱后确认两种身份均可登录，清空邮箱后确认只有 username 可登录。
4. 修改 operator username，确认旧会话立即失效、旧 username 登录失败、新 username 可登录。
5. 尝试 UUID tenant_id、未知/大小写 tenant_code、同 tenant 大小写重复 username/email、保留字、Unicode username、跨 tenant 身份和错误密码，
   确认创建冲突明确，而登录统一返回 `LOGIN_FAILED` 且不显示账号类型或存在性。
6. 在 active/trial/suspended/expired 合成订阅下确认登录本身不受订阅状态影响；业务发送门禁仍分别按
   `can_send=true/true/false/false` 工作。
7. 停止后端后提交登录，确认前端显示网络错误；恢复后端后重新登录，不应保留密码输入。
8. 默认确认 UUID tenant_id 登录返回统一 `LOGIN_FAILED`；仅在隔离回滚验证中临时设置
   `AUTH_ACCEPT_LEGACY_TENANT_UUID=true`，确认旧 UUID 可双读后立即恢复为 `false`。

自动验证至少运行：

- Backend：`npm test -- --runInBand test/auth.spec.ts test/users.spec.ts test/prisma-schema.spec.ts`
- Frontend：`npm test -- test/smoke.test.tsx test/users-page.test.tsx`
- 完整 GUI：准备 Local seed 并启动前后端后执行 `npm run test:e2e`

## 7. Platform control plane 本地入口（Issues #110–#113）

先执行 migration；平台认证与租户开通还必须在运行时注入彼此独立的
`PLATFORM_JWT_SECRET`、`PLATFORM_REFRESH_TOKEN_SECRET` 与至少 32 字符的
`PLATFORM_PROVISIONING_SECRET`。示例文件仅列变量名，不是可部署 Secret。

- 初始化：在 `backend` 目录注入 `PLATFORM_ADMIN_EMAIL`、`PLATFORM_ADMIN_PASSWORD` 后执行
  `npm.cmd run platform:admin -- bootstrap`
- 轮换/禁用/恢复：将末尾命令分别改为 `rotate`、`disable`、`recover`
- 合成 seed：仅 Local/CI/Staging 可显式设置 `PLATFORM_SYNTHETIC_SEED=true`、
  `.example.local` 邮箱和运行时测试密码，再执行 `npm.cmd run platform:seed`
- Production 会拒绝合成 seed；CLI 与 seed 均不输出邮箱、密码、token 或哈希
- UI：`http://localhost:3000/platform/login`；租户登录仍为 `http://localhost:3000/`。
- 本地浏览器跨端口访问时，前端页面来源须匹配后端的 `CORS_ORIGIN`（默认
  `http://localhost:3000`），前端的 `NEXT_PUBLIC_API_BASE_URL` 默认指向 `http://localhost:3001`。
  使用 `APP_ENV=local`、`MAIL_PROVIDER=mock` 和 `REAL_MAIL_SEND_ENABLED=false` 启动后，
  控制台应显示“模拟发信（mock）”和“当前环境未开放租户删除”。

聚焦验证：

- Backend：`npm.cmd test -- test/platform.spec.ts test/auth.spec.ts test/management.spec.ts`
- Frontend：`npm.cmd test -- --run test/platform.test.tsx`
- UI E2E（模拟 API）：Frontend 可用后执行 `npm.cmd run test:e2e -- platform-control-plane.spec.ts`。
- 真实跨端口读取按[验证指南](testing.md#412-issue-195-本地跨端口平台状态)检查。

## 8. 平台地点调额审计本机验收

在仓库根目录打开 PowerShell。将 `$quotaSource` 设为与当前分支数据库结构相同的本机合成 PG16
容器名，例如按第 2 节初始化的本地 Compose PostgreSQL。准备过程仅从源读取结构，跳过表数据、
所有权、权限和 Prisma 迁移历史。目标是名称为 `poolduck_quota_209` 的一次性空库。

```powershell
$quotaSource = '替换为本机合成 PostgreSQL 容器名'
$quotaSchema = @(docker exec $quotaSource sh -c 'exec pg_dump --schema-only --no-owner --no-privileges --exclude-table=public._prisma_migrations --username="$POSTGRES_USER" --dbname="$POSTGRES_DB"')
if ($LASTEXITCODE -ne 0 -or !$quotaSchema) { throw '无法读取本机合成库结构' }

docker run --detach --rm --name poolduck-quota-209-pg --publish 127.0.0.1::5432 --env POSTGRES_USER=quota_owner --env POSTGRES_PASSWORD=synthetic-quota-owner --env POSTGRES_DB=poolduck_quota_209 --tmpfs /var/lib/postgresql/data:rw postgres:16
if ($LASTEXITCODE -ne 0) { throw '一次性 PostgreSQL 容器启动失败' }
```

等待下一条命令显示 `accepting connections`，再装载结构。

```powershell
docker exec poolduck-quota-209-pg pg_isready -h 127.0.0.1 -U quota_owner -d poolduck_quota_209
$quotaSchema | docker exec -i poolduck-quota-209-pg psql -X --single-transaction -v ON_ERROR_STOP=1 -U quota_owner -d poolduck_quota_209
if ($LASTEXITCODE -ne 0) { throw '测试库结构装载失败' }
$quotaAddress = docker port poolduck-quota-209-pg 5432/tcp
if ($LASTEXITCODE -ne 0 -or $quotaAddress -notmatch '^127\.0\.0\.1:\d+$') { throw '未取得本机回环端口' }
$env:DATABASE_URL = "postgresql://quota_owner:synthetic-quota-owner@$quotaAddress/poolduck_quota_209"
$env:APP_ENV = 'test'
$env:NODE_ENV = 'test'
$env:MAIL_PROVIDER = 'mock'
$env:REAL_MAIL_SEND_ENABLED = 'false'
Set-Location backend
npm.cmd run build
if ($LASTEXITCODE -ne 0) { throw 'Backend 构建失败' }
node scripts/platform-location-limit-audit-test.mjs
```

连接 URL 必须显式指定 `127.0.0.1` 和发布端口，且没有查询串或片段。脚本创建合成管理员及测试角色，
通过调额 HTTP 接口按请求标识核对审计。撤销审计 INSERT 权限后，两类业务拒绝仍返回 409，合法调额返回 500，目标及相邻租户的额度和版本保持原值。恢复权限后以原版本重试，核对唯一的成功审计。结束后执行 `docker stop poolduck-quota-209-pg` 回收容器和临时数据库。
用 `npm test -- platform-location-limit-audit-config.spec.ts` 单独验证连接护栏，测试替换连接方法且不打开网络连接。

## 9. 本地容量逐请求对账（#152）

在 `backend/` 运行 `npm run capacity:test`，可用固定合成样本离线验证负载参数和对账逻辑。实际运行 `npm run capacity:reconcile` 前须取得 D04 批准。执行窗口、并发、时长、停止和恢复条件见 [#152 计划草稿](https://github.com/omajilmanbo/poolduck-mail/pull/184)。

每个实例只核对一档。使用专用 `capacity152` PostgreSQL、合成数据、loopback HTTP 和隔离的 Docker 内部网络。核对被测后端的实际配置为 `APP_ENV=local`、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`。一档内仅本负载器写入扫码数据。管理员操作、smoke、定向探针和合成人员映射变更放在独立窗口。

保持候选后端镜像固定。若镜像尚未包含工具，只给计划中的 `loadgen` 容器增加以下只读挂载和本地连接配置。将 `CAPACITY_TOOLS_DIR` 设为工具 checkout 的 `backend/scripts` 绝对路径，数据库密码沿用专用 Compose 会话已有的临时值。

```yaml
# 合入计划的 services.loadgen
environment:
  APP_ENV: local
  MAIL_PROVIDER: mock
  REAL_MAIL_SEND_ENABLED: 'false'
  DATABASE_URL: postgresql://capacity152:${CAPACITY_DB_PASSWORD:?required}@postgres:5432/capacity152
volumes:
  - "${CAPACITY_TOOLS_DIR:?required}/capacity-load-test.mjs:/app/scripts/capacity-load-test.mjs:ro"
  - "${CAPACITY_TOOLS_DIR:?required}/capacity-reconcile.mjs:/app/scripts/capacity-reconcile.mjs:ro"
```

在已有的 `run_step` 参数与 watchdog 基础上，将最终命令改为 `node scripts/capacity-load-test.mjs --reconcile --plan`，预览同一档参数。获得人工批准并完成准备、监控和停机核验后，为执行档移除 `--plan`。每档执行后继续依照计划跟踪排空，使用原有 `capacity:report` 查队列时序和聚合。

对账模式保留 `capacity_load.step`、`capacity_load.complete` 的聚合，另输出一条 `capacity_reconcile.complete`：

- `passed`（退出 0）表示请求与只读快照一致。重复扫码或幂等重放复用原 event/job。若客户端无回执但数据库可按幂等键确认关联，会计入 `matched_without_response`。API SLO 仍以负载汇总判定。
- `failed`（退出 1）表示发现错误关联、漏或重复的 job、tenant/location 或收件快照不符、拒绝请求发生持久化，或该档出现无关联的新事件或 job。
- `incomplete`（退出 2）表示没有可验证关联、缺少回执或数据库证据。被中途终止且没有对账末行的档位也记为缺证据。无回执且找不到幂等记录只说明当前快照未能确认提交。

幂等键哈希、event/job ID 和预期租户地点只在进程内使用。数据库按档使用只读快照，收件快照比较只返回布尔值。只保留计数和结果，不保存逐行数据。取消窗口、worker 领取和逐项 provider 故障仍依原计划另行取证。

## 10. Staging 部署脚本的本地验证

在仓库根目录运行 `python -B deploy/staging/rehearsal/verify.py` 核对目标保护。增加 `--run` 在全新本机 Compose 项目执行实际部署、重跑、中断与恢复。环境准备、留存断言及记录格式见[隔离演练](testing/staging-deploy-rehearsal.md)。
