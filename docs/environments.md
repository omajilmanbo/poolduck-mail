# 环境定义与差异（Local / Staging / Production）

## 1. 环境用途

- Local：开发者本地开发与调试。
- Staging：预发布验证，验证功能、配置与发布流程。
- Production：正式对外服务。

## 2. 环境差异矩阵

| 维度 | Local | Staging | Production |
|---|---|---|---|
| 用户对象 | 开发者 | 内部测试/验收 | 真实客户 |
| 数据类型 | 本地测试数据 | 非真实客户数据 | 真实业务数据 |
| 数据库 | 本地 PostgreSQL（Compose） | Staging VM 内 PostgreSQL 16 容器（与 Production 隔离） | 独立 Production DB |
| Mail Provider | `mock` | 默认 `mock`，仅在单独获批的受控窗口启用 OCI HTTPS | 待独立批准 |
| 域名与协议 | localhost（HTTP） | `app.poolducktest.com`（Caddy + Let's Encrypt HTTPS） | 正式域名（HTTPS，待独立决策） |
| Secrets | 本地 `.env` | 当前 VM 本地 `.env`（仓库外）；目标为 Staging secrets store | Production secrets store |
| 日志监控 | 本地日志 | 当前容器日志；集中日志与基础监控待补齐 | 集中日志+监控+告警 |
| 变更风险 | 低 | 中 | 高 |

## 3. 强制隔离规则

1. Staging 与 Production 必须使用独立数据库，不允许共享实例/Schema。
2. Staging 与 Production 必须使用独立 secrets，不允许同名同值复用。
3. Staging 与 Production 必须使用独立环境变量集合（至少 `DATABASE_URL`、`JWT_SECRET`、`MAIL_*` 分离）。
4. Staging 禁止导入真实客户 PII 数据。
5. Production 禁止启用 mock provider 或 sandbox-only secret。

## 4. 配置基线建议

- `APP_ENV`：`local` / `staging` / `production`。
- `APP_PORT`：按部署平台分配。
- `DATABASE_URL`：环境独立。
- `JWT_SECRET`：环境独立、定期轮换。
- `MAIL_PROVIDER` 接受 `mock`（默认）或 `oci_email_delivery_https`。OCI 模式仅允许 `APP_ENV=staging` 的非测试、非 CI 进程，且启动前须显式设置 `REAL_MAIL_SEND_ENABLED=true`，并提供通过校验的四项 `OCI_EMAIL_*` 配置。运维仅在当次窗口单独获批后启用，且只向获准的合成测试收件人发信。OCI 已实现结果分类和阶段性全局 20 次/秒节流。依据 [ADR-019](decisions/ADR-019-oci-email-delivery-provider.md)。
- 2026-11-30 的 Staging 实机发布验收观察到 `MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`。后续操作前须核对目标运行态。见 [Staging 执行卡](oci-mail-staging-operator-runbook.md)。
- OCI HTTPS 使用 Compute Instance Principal 和非秘密的 `OCI_EMAIL_*` 容器环境配置，不使用 SMTP username/password 或 API private key；#141–#143 准入及未决项见 [OCI Staging 准入清单](oci-mail-staging-readiness.md)。
- `FRONTEND_BASE_URL`、`API_BASE_URL`：按环境域名区分。

## 5. 验收检查清单（文档级）

- [ ] Local/Staging/Production 用途明确。
- [ ] Staging/Production DB 与 Secrets 隔离写清楚。
- [ ] Production 非 sandbox-only 约束明确。
- [ ] 环境变量最小集合已定义。

## 6. Staging environment baseline (Issue #37)

Staging is an internal verification environment. It validates configuration, deployment steps, tenant isolation, subscription gates, scan-to-mail-job flow, and sandbox/mock mail behavior before Production exists.

### 6.1 Current access model

- The OCI Always Free Staging entry is `https://app.poolducktest.com` through Caddy.
- HTTP port `80` serves ACME HTTP-01 and redirects application traffic to HTTPS.
- Frontend and Backend container ports `3000` / `3001` stay bound to loopback on the VM and are not the public entry.
- By human approval on 2026-07-29, OCI NSG allows public TCP `80`/`443` only for the Caddy entry. SSH remains restricted to the administrator CIDR, and `3000` / `3001` / `5432` remain non-public.

### 6.2 Isolation rules

- Staging and Production must not share a database, schema, secret, mail provider account, or customer data source.
- Staging data must be synthetic or manually seeded test data.
- Staging secrets must be generated separately from Production secrets.
- Staging defaults to `mock` with real sending disabled. Under ADR-019, OCI HTTPS is limited to approved synthetic test recipients during a separately authorized Staging window.
- `TENANT_CONTEXT_ENFORCED=true` is mandatory for Staging.

### 6.3 Staging variable baseline

| Variable | Staging value policy | Secret | Notes |
|---|---|---|---|
| `APP_ENV` | `staging` | No | Fixed environment marker. |
| `APP_PORT` | `3001` unless the host reverse proxy changes it | No | Backend listener. |
| `FRONTEND_PORT` | `3000` unless the host reverse proxy changes it | No | Frontend listener. |
| `API_BASE_URL` | `https://app.poolducktest.com` | No | Caddy routes API requests on the same origin. |
| `NEXT_PUBLIC_API_BASE_URL` | Local backend URL; Staging uses `/` (same origin) | No | Required by the current frontend client. |
| `CORS_ORIGIN` | `https://app.poolducktest.com` | No | Do not use wildcard origins. |
| `DATABASE_URL` | Secret Staging PostgreSQL URL | Yes | Isolated Staging database only. |
| `JWT_SECRET` | Generated Staging-only secret | Yes | Do not reuse Local or Production. |
| `REFRESH_TOKEN_SECRET` | Generated Staging-only secret | Yes | Do not reuse Local or Production. |
| `MAIL_PROVIDER` | `mock` by default | No | Use `oci_email_delivery_https` only during a separately approved Staging window. |
| `REAL_MAIL_SEND_ENABLED` | `false` | No | A separate explicit gate; enabling it alone does not send mail. |
| `OCI_EMAIL_REGION` / `OCI_EMAIL_SENDER_COMPARTMENT_ID` / `OCI_EMAIL_FROM_ADDRESS` / `OCI_EMAIL_MESSAGE_ID_DOMAIN` | Approved Staging values | No | All four are required at startup in OCI mode. These values are supplied through the container environment. |
| `LOG_LEVEL` | `info` | No | `debug` only for temporary troubleshooting. |
| `TENANT_CONTEXT_ENFORCED` | `true` | No | Must not be disabled. |

### 6.4 Agent stop conditions

Agents must stop and report blockers if any required Staging input is missing:

- OCI access, `compartment_ocid`, `region`, admin SSH CIDR, or SSH public key.
- Staging database location or secret storage location.
- JWT / refresh token secret generation path.
- Mail provider choice or sandbox credentials.
- Domain/TLS details when the requested deployment path requires HTTPS.
- Permission to modify GitHub Actions workflows or GitHub Environments.
