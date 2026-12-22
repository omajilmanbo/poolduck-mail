# 部署说明（Local / Staging / Production）

## 1. 环境划分

- Local：开发调试环境
- Staging：预发布验证环境
- Production：正式生产环境

## 2. 基础依赖

- Node.js 24 LTS
- npm 10+
- Docker / Docker Compose（Local PostgreSQL 16 与本地应用容器组）
- PostgreSQL 16（Local 由 `docker-compose.yml` 提供；Staging/Production 数据库与 secrets 策略仍需按对应 Issue 明确）
- Local 与常规 Staging 发信默认使用 mock。Staging 切换对扫码、群发和重试同时生效，详见 [Staging 手册 §3.10](staging-manual.md#310-全局发信模式切换与回退)。

## 3. 环境变量

参考 `.env.example`，至少包括：
- `APP_ENV`
- `APP_PORT`
- `FRONTEND_PORT`
- `API_BASE_URL`
- `POSTGRES_DB`
- `POSTGRES_USER`
- `POSTGRES_PASSWORD`
- `POSTGRES_PORT`
- `DATABASE_URL`
- `JWT_SECRET`
- `REFRESH_TOKEN_SECRET`
- `PLATFORM_JWT_SECRET`
- `PLATFORM_REFRESH_TOKEN_SECRET`
- `PLATFORM_PROVISIONING_SECRET`
- `PLATFORM_JWT_ACCESS_TOKEN_TTL_SECONDS` / `PLATFORM_JWT_REFRESH_TOKEN_TTL_SECONDS`
- `AUTH_IDENTITY_HASH_SECRET`
- `AUTH_LOGIN_RATE_WINDOW_MS` / `AUTH_LOGIN_MAX_PER_IP` /
  `AUTH_LOGIN_MAX_PER_TENANT` / `AUTH_LOGIN_MAX_PER_IDENTIFIER` /
  `AUTH_LOGIN_MAX_PER_COMPOSITE`
- `MAIL_PROVIDER`
- `REAL_MAIL_SEND_ENABLED` / `OCI_EMAIL_REGION` / `OCI_EMAIL_SENDER_COMPARTMENT_ID` / `OCI_EMAIL_FROM_ADDRESS` /
  `OCI_EMAIL_MESSAGE_ID_DOMAIN`（Staging 历史预检已验证四项非秘密值；真实模式须独立启用）
- `LOG_LEVEL`
- `CORS_ORIGIN`
- `TENANT_CONTEXT_ENFORCED`

全局模式只接受 `mock/false` 或 Staging 的 `oci_email_delivery_https/true`。错误组合或实发所需参数缺失时启动失败。OCI 使用既有 Instance Principal、region、approved sender compartment、From 与 Message-ID domain。群发按发起人授权地点内的活动人员、有效映射地址和本租户的明确退订选人。出站逐项核对最终信封、标题、正文与确认快照。新任务固化模式，服务切换不能把旧 mock 任务用于真实验收。

扫码和群发 OCI 预约共用已有每秒节流；云端服务上限与实际余量分别核对。#139 的通用分钟/日限额继续暂缓。

#141–#143 的 OCI IAM、Email Domain 日志/告警及受控单封准备见 [OCI Staging 准入清单](oci-mail-staging-readiness.md)。2026-10-11 至 10-14 的记录覆盖发件域、DKIM、approved sender、单实例 IAM、容器身份及 #142 日志和告警。10 月 11 日在 mock 下观察到应用指标和合成告警送达。10 月 14 日将指标 IAM 限为 `request.permission='METRIC_WRITE'`，当时从目标容器读取指标返回 404。当前 IAM、指标采集、心跳及通知链路待按当次环境核验。

指标采集按仓库配置仅在 `APP_ENV=staging` 且 `OCI_MAIL_APP_ALERTS_ENABLED=true` 时启用，还需 `OCI_MONITORING_REGION` 和 `OCI_MONITORING_COMPARTMENT_ID`。Staging Compose overlay 默认启用采集，可在 `.env` 中设 `OCI_MAIL_APP_ALERTS_ENABLED=false` 关闭。真实发送使用独立开关。

#145 在 2026-10-14 的预检窗口停止，2026-10-16 在独立批准窗口完成受控单封并在当次回滚 `mock/false`。#141 的非目标身份和非目标 sender 拒绝效果仍待验证。执行前按 [Staging 执行卡](oci-mail-staging-operator-runbook.md) 核对目标环境生效的 provider 和开关，并按 ADR-019、ADR-020 取得当次批准。

平台三个 Secret 必须彼此独立且不同于 tenant JWT/refresh Secret。缺失时平台认证与开通 API
fail closed，但 tenant 工作台继续运行。`PLATFORM_SYNTHETIC_*` 仅用于显式 opt-in 的
Local/CI/Staging 合成验证，Production 会拒绝执行。

## 4. Local 部署

### 4.0 运行前人工检查项

- 当前环境必须可以执行 Docker / Docker Compose。
- 当前环境必须允许安装 npm 依赖。
- 当前环境必须可以访问 GitHub 仓库并创建分支/PR。
- 默认端口未被占用：PostgreSQL `5432`、Backend `3001`、Frontend `3000`。
- 如本机已有 PostgreSQL 占用 `5432`，需人工决定是否改用其他端口，例如在 `.env` 中设置 `POSTGRES_PORT=5433`。
- 不提供真实数据库密码、真实客户数据、真实邮件凭据或 OAuth refresh token。
- MVP 阶段邮件发送必须使用 sandbox/mock provider。

### 4.1 Local 容器组（Docker Compose）

`docker-compose.yml` 提供本地 MVP 容器组：`postgres`、`backend`、`frontend`。该配置用于本地恢复、黑盒验证与后续 Staging 方案参考，不等同于 Production 发布流水线。

1. 准备本地环境变量：
   - `copy .env.example .env`
2. 构建并启动完整容器组：
   - `docker compose up -d --build`
3. 检查容器状态：
   - `docker compose ps`
4. 验证健康检查：
   - `GET http://localhost:3000/healthz`
   - `GET http://localhost:3001/health`
5. 初始化本地测试数据：
   - `docker compose exec backend npm run local:seed`
6. 执行 API 冒烟：
   - `docker compose exec backend npm run smoke:api`
7. 打开 MVP 前端：
   - `http://localhost:3000/`

容器组网络与环境变量：

- Backend 容器通过 Compose service name `postgres` 连接 PostgreSQL，容器内 `DATABASE_URL` 为 `postgresql://...@postgres:5432/...`。
- Frontend 浏览器端默认使用 `NEXT_PUBLIC_API_BASE_URL=http://localhost:3001`，该值在 Docker build 时写入 Next.js 客户端 bundle。
- Backend CORS 默认允许 `http://localhost:3000`，对应宿主机浏览器访问 Frontend 的 origin；允许的方法包含用户地点权限原子更新所需的 `PUT`。
- Backend 启动命令会先执行 `npm run db:deploy`，再执行 `npm run start`。
- Backend 默认每分钟按数据库时间扫描一批到期的人员/地点删除任务。仅在受控维护窗口可设置
  `DELETION_PURGE_PROCESSOR_ENABLED=false` 暂停清理；恢复服务时必须移除该设置，任务会幂等补跑。
- Production 租户终结清理独立于人员/地点任务。#163 实现默认关闭；仅经人工审核 #162 事务、迁移、告警与回滚步骤后，在可信 `APP_ENV=production` 显式设置 `TENANT_PURGE_PROCESSOR_ENABLED=true`。每轮最多处理 20 个到期租户；多实例通过 tenant 行锁避免重复完成。Staging 或未知环境即使设置开关也拒绝启动。关闭开关并重启仅暂停任务，不能重新开放已到期租户恢复或扫码/发信。
- ADR-024 的日常记录清理独立开关 `RECORD_RETENTION_PROCESSOR_ENABLED=true`，默认关闭且只在可信 `APP_ENV=production` 启动。先部署 `20261022000000_record_retention_scan_indexes`，盘点一年以上的扫码/邮件家族、群发批次与两类审计行数，核对无 PII 指标、告警接收方及备份边界，再人工审核分批启用。`RECORD_RETENTION_BATCH_SIZE` 可按 1、10、100 阶段调节每类记录的每轮上限；当前按全局到期顺序选取，不能限定单一 tenant。未终态、未完成或未知投递但调用尚未确认关闭的家族跳过并告警。待删除租户冻结至恢复或到期终结；恢复后超期记录进入下一轮。停用开关并重启可暂停日常清理，但不能恢复已销毁的行。Production 租户终结开关也须按 ADR-024 新历史销毁语义重新审核。Staging 整租户删除使用相同的群发调用闭合检查。
- #164 的 Staging 立即物理清理默认关闭；在已核对 `APP_ENV=staging`、专用数据、迁移和补偿 Runbook 后，可在主机 `.env` 显式设置 `STAGING_TENANT_DELETE_ENABLED=true` 并重建 Backend。Compose 将此值传入 Backend；平台控制台通过受保护环境接口显示删除入口。Production/未知环境不会进入该清理事务。删除故障时 `staging_deleting` 与 `suspended` 持续阻断访问和新业务；不能手改状态伪造成功，需在同一环境重新验密重试并核对无残留。成功后立即物理清除在线关联数据，没有一年期限，也无法恢复。2026-10-20 用户已批准在 Staging 开放此入口，仍禁止用真实客户数据验证。
- Staging 大租户清理依赖 `20261020030000_index_tenant_staging_purge_foreign_keys` 中的子表外键索引。单条清理 SQL 另设 110 秒数据库超时，失败会回滚且保留 `staging_deleting` 供重试。若旧版清理事务长时间停在 `scan_events` 等父表删除，先结束旧版请求并确认事务回滚，再应用索引迁移、重启 Backend，最后由管理员在平台弹窗重新验密重试；不可直接修改租户状态或绕过密码接口。
- MVP 邮件 provider 默认保持 `MAIL_PROVIDER=mock`，不会接入真实邮件服务。

常用操作：

- 仅启动 PostgreSQL，兼容宿主机直接启动前后端的开发方式：
  - `docker compose up -d postgres`
- 验证 PostgreSQL 可连接：
   - `docker compose exec postgres pg_isready -U poolduck_local -d poolduck_mail`
- 查看日志：
  - `docker compose logs -f backend`
  - `docker compose logs -f frontend`
  - `docker compose logs -f postgres`
- 重建镜像：
  - `docker compose build --no-cache backend frontend`
- 停止容器组：
   - `docker compose down`
- 停止并清空本地数据库卷：
  - `docker compose down -v`

默认本地配置：

- 数据库名：`poolduck_mail`
- 用户：`poolduck_local`
- 示例密码：`poolduck_local_password`
- 本机端口：`5432`
- 宿主机后端连接串：`postgresql://poolduck_local:poolduck_local_password@localhost:5432/poolduck_mail`
- 容器内后端连接串：`postgresql://poolduck_local:poolduck_local_password@postgres:5432/poolduck_mail`

### 4.2 后端宿主机开发入口（保留）

1. 安装依赖：
   - `cd backend`
   - `npm install`
2. 配置环境变量（可选）：
   - 新建 `backend/.env`（或使用系统环境变量）
   - 可配置 `APP_PORT`（默认 `3001`）
   - 可配置 `CORS_ORIGIN`（默认 `http://localhost:3000`）；认证 API 禁止使用 `*` 通配 origin
   - 使用 `.env.example` 中的 `DATABASE_URL` 连接 Local PostgreSQL
3. 启动开发服务：
   - `npm run start:dev`
4. 健康检查：
   - `GET http://localhost:3001/health`
5. 运行测试：
   - `npm test`

### 4.3 前端宿主机开发入口（保留）

1. 安装依赖：
   - `cd frontend`
   - `npm install`
2. 启动开发服务：
   - `npm run dev`
   - 前端默认请求 `NEXT_PUBLIC_API_BASE_URL`，未设置时使用 `http://localhost:3001`
3. 构建验证：
   - `npm run build`
4. 健康检查：
   - `GET http://localhost:3000/healthz`
5. 运行测试：
   - `npm test`

## 5. Staging 部署

- Staging 若从备份恢复，按[删除核对步骤](backup-restore.md#staging-恢复前的删除核对)隔离清理。停写并核清在途事务后，补核独立删除记录至最终切换；出现断档、遗漏或残留，禁止切换和开放整个目标库。回退不得绕过此检查。

### #247 首次改密会话失效的发布与回退

- 本项没有数据库迁移、环境变量或新 Secret；现有 `sessions` 表必须可读写。发布前备份，并在仅使用合成账号的本机数据库完成双会话、并发和撤销失败回滚验收。共享 Staging 的发布由 #225 统一执行，本节不是单独启用指令。
- 新版本会以数据库 Session 状态拒绝旧 access；旧版本仍可能在 token 未到期时接受已撤销 access。切换时避免新旧 Backend 同时服务认证入口；若无法保证，先停止该入口的请求，再完成版本切换并恢复。
- 如需回退旧版本，先隔离认证入口并等待当时配置的 access token 最长期限流逝，或实施经审核的等效全局失效措施，然后才恢复入口。只回滚镜像会重新开放已撤销但未到期的 access；不得这样操作。数据库中的已撤销 Session 保留，不能为回退而清除撤销时间。

#116 的 A1 免费规格、2 OCPU / 12 GB / 100 GB 扩容结果及回退边界见
[OCI Staging 参数说明](../infrastructure/oci-staging/README.md)；容量测试方法见
[`docs/testing/staging-capacity-runbook.md`](testing/staging-capacity-runbook.md)。

- 使用独立数据库与邮件沙箱配置
- cloud-init 只负责安装 Docker/Compose、配置主机用户/目录和基础防火墙，不部署应用
- 人工批准主机、合成数据库、完整 SHA 与维护窗口后，操作者或 Agent 通过 SSH 在已准备的 checkout 运行 [Staging 部署脚本](../deploy/staging/deploy.py)。先用 `release.py prepare` 准备候选的镜像对并单独记录清单摘要。脚本在完成数据库、邮件模式预检后，从归档按 ID 启动并复核运行版本。参数、分步接管与旧格式回滚见 [Staging 手册第 3 章](staging-manual.md)。
- 验证订阅、权限、扫码链路
- Staging 已采用与 Local 相同的容器组基线部署到 OCI 服务器，并通过 override 增加 Caddy HTTPS reverse proxy。
- Staging 域名和证书由 ADR-012 / Issue #107 落地；[持久库备份与恢复设计](backup-restore.md)尚未启用，集中监控与正式 secrets store 仍由独立 Issue 跟进，当前 secrets 位于 VM 的仓库外 `.env`。
- Staging 环境变量必须替换为 staging 专用值，不能直接复用 `.env.example` 中的示例 secrets。

### 5.1 Staging HTTPS deployment entry（ADR-012 / Issue #107）

The Staging entry is `https://app.poolducktest.com`. Caddy is the only application container that binds host ports `80` and `443`; port `80` is retained for ACME HTTP-01 and HTTP-to-HTTPS redirects. PostgreSQL, Backend, and Frontend remain bound to VM loopback and are not public entries.

Deployment files:

- `docker-compose.yml`: shared Local/Staging container baseline.
- `docker-compose.staging.yml`: Staging override that adds fixed-version Caddy and persistent `/data` and `/config` volumes.
- `deploy/staging/caddy/Caddyfile`: explicitly uses Let's Encrypt ACME HTTP-01, routes `/api/*` and `/health` to Backend, and routes all other requests to Frontend.

Required Staging `.env` shape on the VM:

```dotenv
APP_ENV=staging
APP_PORT=127.0.0.1:3001
FRONTEND_PORT=127.0.0.1:3000
POSTGRES_PORT=127.0.0.1:5432
API_BASE_URL=https://app.poolducktest.com
NEXT_PUBLIC_API_BASE_URL=/
CORS_ORIGIN=https://app.poolducktest.com
MAIL_PROVIDER=mock
MAIL_MOCK_SEND_RESULT=success
REAL_MAIL_SEND_ENABLED=false
STAGING_TENANT_DELETE_ENABLED=true
TENANT_CONTEXT_ENFORCED=true
```

Set `POSTGRES_DB` and `POSTGRES_USER` explicitly. Provision the matching DB password and URL,
tenant and platform access/refresh secrets, identity hash secret and provisioning secret through
the approved Staging secret source. The complete required inputs are in section 3.3 of the manual.

For the current manual release, follow [Staging steps 3.2–3.8](staging-manual.md#32-准备应用目录). Select the CI-tested commit, build the application pair once on the target architecture, and retain its release manifest and image archive. Restore or roll back by verifying that manifest and loading the same two images.

Before `up`, back up the Staging database and validate both the Compose model and Caddyfile. After `up`, verify the HTTPS certificate, HTTP redirect, security headers, `/healthz`, `/health`, API smoke, browser login, and that public ports `3000`, `3001`, and `5432` remain unreachable. Do not run `docker compose down -v`: the Caddy data volume contains the certificate private key and ACME state.

`npm run staging:seed` writes only synthetic `.example.local` data and is idempotent. It prepares fixed active, suspended, and expired tenants for Staging verification:

| Subscription | Tenant code | Operator | Location ID | Scan code |
|---|---|---|---|---|
| active | `5A6E000001` | `staging-active-operator` | `5A6E0001` | `01K0ABC20001` |
| suspended | `5A6E000002` | `staging-suspended-operator` | `5A6E0002` | `01K0ABC20002` |
| expired | `5A6E000003` | `staging-expired-operator` | `5A6E0003` | `01K0ABC20003` |

Use the private, per-account credential file described in [the Staging manual](staging-manual.md). Repeated seeds preserve existing authentication state. The Staging seed must not be run against Production or any database containing real customer data.

Issue #91 tenant-code cutover and rollback:

1. 部署前备份 Staging 数据库，并确认 `AUTH_ACCEPT_LEGACY_TENANT_UUID=false`。
2. `db:deploy` 回填并约束 10 位 `tenant_code`；`staging:seed` 把上述合成 tenant 更新为固定测试码。
3. 验证短码登录成功、UUID 登录统一失败、JWT/session 中 tenant scope 仍为服务端解析的内部 UUID。
4. 若切换失败，先临时设置 `AUTH_ACCEPT_LEGACY_TENANT_UUID=true` 并重建 backend，恢复旧 UUID 登录；
   修复或回滚应用后，才可运行
   `backend/prisma/rollback/20260728010000_add_tenant_codes.sql`。不得先删除仍被当前应用依赖的列。
5. 恢复完成后将兼容开关重置为 `false`；不得长期保留双读。

For deployment failure and takeover verification, the local rehearsal interrupts the seed in its own synthetic database and repeats the deployment after removing the interruption.

Issue #58 deployment result for 2026-07-07 is recorded in `docs/testing/staging-smoke-2026-07-07.md`.

## 6. Production 部署

首次发布从[生产部署操作手册](first-production-deployment.md)进入。候选 `a052518` 的[本机隔离演练记录](testing/first-deployment-rehearsal-2026-11-19.md)覆盖干净构建、迁移、业务冒烟、异实例恢复与应用回退。正式邮件准入仍阻塞上线。

- 必须经过 staging 验证
- 执行数据库 migration 前必须另做并验证[迁移前备份](backup-restore.md)，失败则停止迁移
- 配置监控告警（登录失败率、邮件失败率）
- 逐步发布或低峰发布
- Production 不直接复用本地 `.env.example` 示例值；真实 secrets、TLS、反向代理、负载均衡、备份与回滚流程必须由后续发布/运维 Issue 明确。

## 7. OCI Always Free Staging IaC 实施入口（Issue #48）

Staging 基础设施准备代码位于 `infrastructure/oci-staging/`。该目录只提供 Terraform 计划与人工实施入口，默认不自动部署应用。

人工实施步骤：

1. 进入 IaC 目录：`cd infrastructure/oci-staging`
2. 复制变量示例：`cp terraform.tfvars.example terraform.tfvars`
3. 人工填写 `terraform.tfvars`：`compartment_ocid`、`region`、`admin_ssh_cidr`、`ssh_public_key`。
4. 初始化与检查：`terraform init && terraform fmt -check && terraform validate`
5. 生成计划：`terraform plan -out=tfplan`
6. 人工审核计划确认无 Production 资源、无真实 secret、无公网数据库端口后，才允许执行：`terraform apply tfplan`

实施约束：

- `region` 必须由人工确认是 OCI tenancy home region，以保持 Always Free 资源资格。
- `admin_ssh_cidr` 禁止使用 `0.0.0.0/0`。
- Staging 邮件 provider 仍必须使用 mock/sandbox，不得接入真实客户投递。
- `terraform.tfvars`、`tfplan`、Terraform state 文件不得提交到仓库。

### 7.1 Staging rebuild SSH key policy

For Staging rebuilds, generate the SSH key under the local repository in `.secrets/staging/`:

```powershell
New-Item -ItemType Directory -Force -Path .secrets\staging
ssh-keygen --% -t ed25519 -N "" -C poolduck-mail-staging-YYYY-MM-DD -f .secrets\staging\id_ed25519
```

`.secrets/` is ignored by Git and must not be committed or pushed. Only the public key from `.secrets/staging/id_ed25519.pub` may be copied into the local ignored `infrastructure/oci-staging/terraform.tfvars` as `ssh_public_key`.

Do not create weak password-login OS users for Staging. The Staging host should be maintained through SSH key login from the restricted `admin_ssh_cidr`.

To rebuild the Staging compute instance while keeping the existing VCN, subnet, NSG, and backup bucket:

```powershell
terraform -chdir=infrastructure\oci-staging init
terraform -chdir=infrastructure\oci-staging plan -replace=oci_core_instance.app -out=tfplan
terraform -chdir=infrastructure\oci-staging apply tfplan
terraform -chdir=infrastructure\oci-staging output compute_public_ip
```

For a healthy Staging stack, [locate the running checkout, Compose project and release pair](staging-manual.md#定位现行发布). If services have stopped or disappeared, use the [read-only rollback checks](staging-manual.md#回退前只读核对). The `/opt/poolduck-mail/app` clone and configuration-copy examples below are for a newly provisioned VM with no running stack.

After the new host is reachable:

```bash
ssh -i .secrets/staging/id_ed25519 ubuntu@<new-staging-public-ip>
docker --version
docker compose version
cd /opt/poolduck-mail/app
if [ ! -d .git ]; then git clone https://github.com/omajilmanbo/poolduck-mail.git .; fi
```

Restore the approved Staging environment and database backup. Retrieve the last verified release archive and its independently recorded manifest digest, then follow sections 3.2–3.6 of the [Staging manual](staging-manual.md) starting with checkout and `verify`.

On OCI Ubuntu 22.04 arm64, cloud-init installs `docker.io` and `docker-compose-v2`. If an older host has Docker but `docker compose version` returns `unknown command`, repair it with:

```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2
sudo systemctl enable --now docker
```

Do not generate the Staging `.env` through a nested SSH heredoc or an inline remote shell that expands secrets in multiple shells. Generate `.secrets/staging/staging.env` locally, confirm it is ignored by Git, then copy it to the VM:

```powershell
git check-ignore -v .secrets\staging\staging.env
scp -i .secrets\staging\id_ed25519 .secrets\staging\staging.env ubuntu@<new-staging-public-ip>:/opt/poolduck-mail/app/.env
ssh -i .secrets\staging\id_ed25519 ubuntu@<new-staging-public-ip> "chmod 600 /opt/poolduck-mail/app/.env"
```

The Staging `.env` must include:

```dotenv
APP_ENV=staging
APP_PORT=127.0.0.1:3001
FRONTEND_PORT=127.0.0.1:3000
POSTGRES_PORT=127.0.0.1:5432
POSTGRES_DB=poolduck_mail
POSTGRES_USER=poolduck_staging
POSTGRES_PASSWORD=<staging-only-random-secret>
DATABASE_URL=postgresql://poolduck_staging:<same-password>@postgres:5432/poolduck_mail
JWT_SECRET=<staging-only-random-secret>
JWT_ACCESS_TOKEN_TTL_SECONDS=900
JWT_REFRESH_TOKEN_TTL_SECONDS=604800
REFRESH_TOKEN_SECRET=<staging-only-random-secret>
AUTH_IDENTITY_HASH_SECRET=<staging-only-random-secret>
AUTH_LOGIN_RATE_WINDOW_MS=900000
AUTH_LOGIN_MAX_PER_IP=60
AUTH_LOGIN_MAX_PER_TENANT=100
AUTH_LOGIN_MAX_PER_IDENTIFIER=10
AUTH_LOGIN_MAX_PER_COMPOSITE=8
API_BASE_URL=https://app.poolducktest.com
NEXT_PUBLIC_API_BASE_URL=/
CORS_ORIGIN=https://app.poolducktest.com
MAIL_PROVIDER=mock
MAIL_MOCK_SEND_RESULT=success
REAL_MAIL_SEND_ENABLED=false
LOG_LEVEL=info
TENANT_CONTEXT_ENFORCED=true
```

If `docker compose` still reports Docker socket permission errors immediately after cloud-init, either open a new SSH session so the `ubuntu` group membership is refreshed, or use `sudo docker compose ...` for that deployment session.

## 8. Staging deployment design (Issue #37, historical baseline)

For the active HTTPS configuration and release procedure, use sections 3.2–3.8 of the [Staging manual](staging-manual.md).

This section preserves the design baseline accepted in Issue #37. The current executable deployment entry is section 5 and `docs/staging-manual.md`; where commands or URLs differ, use those current sources. This historical section does not authorize cloud resource changes, GitHub secrets, DNS records, or production automation.

### 8.1 Hosting baseline

- Hosting platform: OCI Always Free, using the `infrastructure/oci-staging/` Terraform baseline.
- Runtime shape: one Staging compute instance that can run Frontend, Backend, and PostgreSQL 16 containers for MVP validation.
- Access before a domain exists: use the Terraform `compute_public_ip` output and HTTP for temporary internal validation.
- Domain and TLS: optional follow-up. If no Staging domain exists, use placeholders such as `http://<staging-public-ip>` and do not block Issue #37.
- Mail provider: `mock` or `sandbox` only. Staging must not send real customer email.
- Data policy: Staging uses synthetic/non-customer data only.

### 8.2 Manual deployment trigger

Until a separate CI/CD issue is approved, Staging deployment is manual:

1. Merge the reviewed infrastructure PR for Issue #48.
2. On the operator machine, prepare local-only OCI credentials and `infrastructure/oci-staging/terraform.tfvars`.
3. Run Terraform plan/apply manually and review the plan before apply.
4. SSH to the Staging compute public IP using the approved admin key.
5. Prepare an application release bundle or clone the repository on the Staging host.
6. Configure Staging environment variables from the approved secret/config sources.
7. Start or restart the Staging services.
8. Run the smoke test checklist in section 8.6.
9. Record test results in the PR or deployment notes.

Do not enable automatic deploy-on-main, tag deploy, or production deploy in this issue.

### 8.3 Staging configuration sources

Use separate storage for non-secret config and secrets:

| Config kind | Examples | Storage location | Commit to repo |
|---|---|---|---|
| Terraform local inputs | `compartment_ocid`, `region`, `admin_ssh_cidr`, `ssh_public_key` | Local `infrastructure/oci-staging/terraform.tfvars` | No |
| OCI credentials | tenancy/user OCID, fingerprint, private key path | Local OCI CLI config (`~/.oci/config`) | No |
| Application non-secret config | `APP_ENV`, ports, public base URLs, log level | Staging host env file or future platform config UI | No for real values |
| Application secrets | `DATABASE_URL`, `JWT_SECRET`, `REFRESH_TOKEN_SECRET`, `AUTH_IDENTITY_HASH_SECRET`, mail sandbox credentials | Staging secrets store or restricted host env file | No |
| Documentation placeholders | variable names, example URLs, example secret labels | Docs and `.env.example` | Yes |

If GitHub Actions Environments are introduced later, use a dedicated `staging` environment and create secrets manually in the GitHub UI. Agents must not create or read real secret values.

### 8.4 Required Staging environment variables

Minimum application variables for Staging:

```dotenv
APP_ENV=staging
APP_PORT=127.0.0.1:3001
FRONTEND_PORT=127.0.0.1:3000
API_BASE_URL=http://<staging-public-ip>
NEXT_PUBLIC_API_BASE_URL=http://<staging-public-ip>
CORS_ORIGIN=http://<staging-public-ip>
DATABASE_URL=<secret:staging-postgres-url>
JWT_SECRET=<secret:staging-jwt-secret>
REFRESH_TOKEN_SECRET=<secret:staging-refresh-token-secret>
AUTH_IDENTITY_HASH_SECRET=<secret:staging-identity-hash-secret>
MAIL_PROVIDER=mock
MAIL_FROM_ADDRESS=<placeholder-or-secret:staging-from-address>
LOG_LEVEL=info
TENANT_CONTEXT_ENFORCED=true
```

If a Staging domain is added later, replace the public-IP URLs with HTTPS URLs, for example:

- `API_BASE_URL=https://api.staging.<domain>`
- `NEXT_PUBLIC_API_BASE_URL=https://api.staging.<domain>`
- `CORS_ORIGIN=https://staging.<domain>`

### 8.5 Database and mail strategy

- Database: Staging must use an isolated PostgreSQL 16 database. For the OCI Always Free MVP baseline, this may run as a container on the Staging compute instance until a later issue introduces a managed database.
- Database data: use seed/synthetic test data only. Do not import real customer PII.
- Mail: Staging must use `mock` or `sandbox`. Do not configure a production SMTP/API provider.
- Tenant safety: keep `TENANT_CONTEXT_ENFORCED=true` in Staging and Production.

### 8.6 Smoke test checklist

The smoke test list is intended to become later automated E2E coverage:

1. Infrastructure health: Staging host responds over SSH from the allowed admin CIDR.
2. Backend health: `GET /health` returns success.
3. Frontend health: `GET /healthz` returns success.
4. Login path: tenant-aware login accepts public `tenant_code` + email/username + password for seeded Staging users and rejects UUID tenant login.
5. Tenant isolation: a user from one tenant cannot access another tenant's data.
6. Subscription gate: `trial` / `active` allows the scan flow; `expired` / `suspended` blocks scan/mail-job creation.
7. Location query: seeded location/person mapping can be queried without crossing tenant boundaries.
8. Scan flow: submitting a scan creates a `mail_job` for the expected tenant and target address.
9. Sandbox mail: triggering send records a sandbox/mock result and does not deliver real email.
10. Logs: health checks, login failure, authorization denial, subscription denial, and sandbox send result are observable without logging secrets or PII.

### 8.7 Human preparation checklist

Before a Staging deploy attempt, a human must confirm:

- OCI compartment OCID and home region are known and stored only in local/private config.
- Terraform plan has been reviewed and targets Staging resources only.
- Admin SSH CIDR is restricted; `0.0.0.0/0` is not allowed for SSH.
- A Staging SSH public key is configured, and the private key is not in the repository.
- Staging database credentials and JWT secrets are generated outside the repository.
- Mail provider is `mock` or `sandbox`; no production mail credentials are used.
- If no domain exists, public-IP URLs are accepted as temporary Staging endpoints.
- If a domain exists, DNS/TLS is configured manually before switching URLs to HTTPS.
- GitHub `staging` environment/secrets, if used later, are created manually by a human.

### 8.8 Stop conditions for agents

Agents must stop and report blockers instead of guessing when any of the following is missing:

- OCI permissions or credentials needed to inspect/apply Staging infrastructure.
- `compartment_ocid`, `region`, SSH public key, or admin CIDR.
- Staging database connection details or secret storage location.
- JWT/refresh token secrets.
- Mail sandbox/mock provider decision or credentials.
- Domain/TLS decision when the requested workflow requires HTTPS.
- Permission to modify GitHub Actions workflows or GitHub Environments.

## 9. Database migration operations (Issue #21)

Backend database migrations are managed with Prisma.

After a migration, restore to the current schema, or synthetic seed, run the manual integrity check on the offline database before accepting the result. See the [operations guide for the command, exit codes and failure procedure](operation.md#offline-integrity).

Local development flow:

1. Start PostgreSQL 16, for example with `docker compose up -d postgres`.
2. Confirm `.env` or shell environment contains a local `DATABASE_URL`.
3. Run `cd backend`.
4. Validate the Prisma schema with `npm run db:validate`.
5. Apply local migrations with `npm run db:migrate`.
6. Generate the Prisma client with `npm run prisma:generate`.
7. Optionally run the synthetic model smoke test with `npm run test:db`.

Staging/Production-like deployment flow:

1. Confirm the target database is isolated for the environment.
2. Confirm `DATABASE_URL` comes from the approved secret store or restricted host environment.
3. Run `npm run db:deploy` from `backend/` to apply committed migrations.
4. Do not run `npm run db:reset` outside disposable local databases.

Safety rules:

- Never commit `DATABASE_URL`, migration state files, dumps, seed data with customer PII, or generated Prisma client output.
- Staging smoke data must be synthetic.
- Agents must stop if the target database or secret source is unclear.
- `20260724020000_add_operator_location_assignments` 是 fail-closed migration：不回填任何现有 operator。部署后先由 tenant_manager 使用 assignment API 授权合成/批准的地点，再执行 operator smoke；不得通过 SQL 批量默认授权全部地点。
- 回滚 #96 时先停止写入并回滚应用，再运行 `backend/prisma/rollback/20260724020000_add_operator_location_assignments.sql`。旧应用会恢复此前“operator 可访问 tenant 全部地点”的宽权限行为，执行前必须获得安全负责人确认。
- `20260728020000_add_delayed_deletion` 不删除或回填现有记录。发布后确认 migration 已应用、清理器启动且
  使用数据库时间；应用回滚时保留新增列，避免丢失尚在 14 天恢复期内的生命周期状态。
- `20261020000000_add_tenant_deletion_lifecycle` 只扩展租户表，不启动租户删除功能；其后两次迁移分别保护 Production 墓碑和 Staging 清理中当前对象写入。先迁移再部署应用，确认现有租户状态、订阅和历史未改变；Production 清理调度及 Staging 物理删除开关默认关闭，启用前须完成 #166 验收、告警接收方及人工审核。
- 应用回滚时保留三次迁移及 `suspended` 门禁。在尚无群发依赖的 ADR-023 版本上，若确需移除数据库变更，先停写并确认没有 `staging_deleting`、`pending_delete`、`purged` 记录，按 200 → 100 → 000 的逆序执行 `backend/prisma/rollback/` 中对应脚本。守卫拒绝回滚时不得手改删除状态或用旧版本重新开放业务；参照 `docs/operation.md` 的故障流程。
- ADR-024 一年记录销毁按 [合成验收与发布执行卡](testing/adr024-release-acceptance.md) 操作。`20261022000000_record_retention_scan_indexes` 仅扩展索引和调用关闭证明列；迁移不删历史。清理器默认关闭，Production 启用须另行发布审核；先用 `npm --prefix backend run retention:counts` 记录无 PII 的租户/类型计数，再分批观察积压、失败与告警。[备份生命周期](backup-restore.md)独立于在线清理，ADR-014 已采纳，实施另批。
- 群发保留需先部署 `20261130050000_bulk_mail_retention` 和 `20261130060000_retired_mock_quota_usage`。两次迁移保留已有批次，分别增加到期与终结保护、删除后共享 mock 用量的分钟合计。部署窗口中先停用清理，等扫码与群发处理器均升级后再恢复清理。
- 应用回退时暂停日常和整租户清理，保留新库结构、创建人外键、删除状态及订阅门禁。旧版只读取尚存尝试的 mock 用量。如当日已有删除用量，旧版须暂停扫码和群发的 mock 派发（包括手动处理），直到 UTC 次日或恢复新版额度读取。旧版整租户清理可能被创建人外键或终结门禁阻止，恢复含 #261 的版本后按原入口重试。生产启用仍须独立审批。[兼容性验证](development.md#群发保留与应用回退验收)

### 群发收件资格升级与回退

1. **冻结与盘点。** 在所有实例暂停新的群发确认、后台首次领取与重试。按批次及组状态盘点待发、未来重试、处理中与未闭合尝试。待已取得调用权的尝试结算，结果不明时按原尝试核对，并保留调用记录。[只读盘点 SQL](oci-mail-staging-operator-runbook.md#a-不发信的工程预检)
2. **升级。** 停妥旧版本进程，应用 `20261210020000_bulk_mail_recipient_policy`，再一同启动新版 API 和 worker。迁移保留历史数据，增加批次标记并更新租户资格变更触发器。历史批次仍按原许可条件复核，合格且未停止的组可以继续处理。新确认按活动人员、地点、有效地址和租户退订复核。部署无需登记或补写任何人的许可。[数据库设计](database.md)
3. **回退。** 再次冻结新确认与领取。在新版下先停止 `requires_legacy_consent=false` 批次的全部待发和待重试组，核对每个在途或未知尝试。确认没有尚可领取的新规则组、在途调用已闭合或受隔离后，停妥新版进程，再恢复配对的旧 API 和 worker。旧 worker 无法识别新规则，混跑可能把新批次误判为失去许可。保留迁移、退订、许可历史、回执及停止记录，旧 API 建批自动采用旧规则。恢复共享环境的全局模式另按 [Staging 手册](staging-manual.md#310-全局发信模式切换与回退)操作。
4. **恢复操作。** 按运行版本重新预览未确认草稿。按现有队列和尝试计数核对恢复后的领取。已失去资格或已停止的批次保留原结果。需另发通知时，通过正常入口重新确认。
