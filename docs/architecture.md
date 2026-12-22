# 架构设计（Web SaaS, MVP）

## 1. 总体架构

- 前端：Next.js（App Router）+ TypeScript + Tailwind CSS
- 后端：NestJS（Node.js 24 LTS，REST API）。前后端按同一候选构建，未来生产复用最新通过 Staging 验收的镜像对。[ADR-030](decisions/ADR-030-node-runtime-major.md)
- 数据库：PostgreSQL 16 + Prisma
- 认证：JWT（access + refresh）+ RBAC
- 邮件服务：Staging 默认使用 mock。ADR-019 的 OCI HTTPS adapter 使用 Instance Principal。历史预检已验证目标容器获取实例身份。2026-10-16 的受控单封验证了当次 HTTPS `SubmitEmail` 正向效果，随后回滚 mock。#141 的非目标身份和 sender 的拒绝效果待验证。[验收证据](oci-mail-staging-readiness.md)

### 1.1 Local 容器运行拓扑（Issue #60）

- Local Compose 提供 `frontend`、`backend`、`postgres` 三个服务，用于本地一键启动与 GUI/API 黑盒验证。
- `backend` 通过 Compose 内部 DNS 使用 `postgres:5432` 连接数据库；宿主机直跑后端时仍使用 `localhost:5432`。
- 宿主机浏览器访问 `frontend` 暴露的 `http://localhost:3000`，前端客户端请求 `http://localhost:3001`。
- `backend` CORS 默认允许 `http://localhost:3000`；禁止使用 `*` 通配 origin。
- 该拓扑是本地 MVP 容器化基线，不包含 Production 域名、TLS、反向代理、负载均衡、真实 secrets 或真实邮件 provider。

### 1.2 Staging 部署控制边界（ADR-005）

- Terraform 与 cloud-init 负责主机 bootstrap；cloud-init 不克隆应用、不注入真实 secrets、不启动应用 Compose。
- 应用部署步骤由独立、幂等的部署脚本承载，并在人工批准后由操作者或 Agent 触发。
- 在已准备的 checkout 运行 [Staging 部署脚本](../deploy/staging/deploy.py)，详见 [SSH 部署与人工恢复手册](staging-manual.md)。
- 人工 Runbook 永久保留，用于脚本失败、恢复、排障和回滚。
- `workflow_dispatch` 属于后续独立 Issue；当前不启用无审批自动发布。

### 1.3 Staging HTTPS 边缘入口（ADR-012）

- OCI Staging 仅以 `https://app.poolducktest.com` 作为 Frontend 与 Backend API 的同源公开入口。
- Staging Compose 使用固定版本 Caddy 取代 Nginx；Caddy 是唯一绑定宿主机 `80`/`443` 的应用容器。
- Caddy 通过 Let's Encrypt ACME HTTP-01 签发和续期证书；`/data` 与 `/config` 使用独立 named volume 持久化，证书私钥和 ACME 状态不进入 Git。
- `/api/*` 与 `/health` 保留原路径转发到 Backend，其他请求转发到 Frontend。Caddy 不参与认证、授权或 tenant scope 判定。
- Frontend、Backend、PostgreSQL 的宿主机端口继续只绑定 loopback；经 2026-07-29 人工批准，OCI NSG 仅将 Caddy 的 TCP `80`/`443` 对公网开放，SSH 仍限制为管理员 CIDR。
- Production 的 TLS、CDN/WAF、负载均衡和发布方式仍须独立 ADR/Issue 决定。

## 2. 前端层

- 登录页、扫码录入页、任务状态页、管理页
- 调用 `/api/*` 后端接口
- 按角色展示可见功能（普通用户/管理员）
- 登录页先输入 10 位公开 `tenant_code`，再输入“用户名/邮箱”与密码；不接受或展示 tenant UUID，并保留 `autocomplete=username` 供密码管理器识别

## 3. 后端层

- Auth 模块：登录、token 刷新、权限校验
- Platform Auth 模块：tenantless `platform_admin` 的独立登录、Session、token audience 与
  bootstrap/recovery CLI；首期不启用 TOTP
- Platform Control 模块：人工创建 tenant/首个 tenant_manager、subscription 状态与
  `location_limit` 管理；默认不读取租户业务明细
- Tenant 模块：租户管理与隔离
- Subscription 模块：订阅状态与有效期校验
- Scan 模块：按 ADR-022 严格解析 `E<person_code>` / `X<person_code>`、扫码事件入库、幂等与冲突处理；不双读旧 `V2` / `PD1|...` 动作码
- Mail 模块：邮件任务创建、发送、重试
- Mail Provider 选择器只接受 `mock` 与 `oci_email_delivery_https`；后者要求 Staging 专用的显式开关、region、approved sender compartment、From 和 Message-ID domain。#137 的 OCI HTTPS adapter 使用 Instance Principal、禁用 SDK 自动重试，并在 tenant-scoped attempt 上保存调用前 Message-ID 与响应标识；#138 将 OCI 结果明确分为 accepted、transient、permanent、suppressed、unknown，只有明确未被接受的 transient 可有限重试，unknown 不自动重发。#139 阶段性以 PostgreSQL 跨实例预约确保 OCI 提交至少间隔 50 ms（应用侧最多 20 次/秒），不设应用侧每日上限；这不是 OCI 实际配额。仓库默认使用 mock。切换前须核对目标环境实际生效的 provider、开关和当次批准。收件人始终来自按 tenant/location/person 映射创建的不可变任务快照；新增人员邮箱不需维护第二份地址清单。Staging 真实启用前须人工核查测试数据。
- 应用级 OCI 邮件异常告警方案见 Accepted [ADR-020](decisions/ADR-020-staging-mail-application-alerts.md)。Backend 在 Staging 显式启用后每分钟发布匿名聚合指标和心跳，Terraform 为专用 namespace 配置最小写入权限及 CRITICAL 告警；告警链路和心跳以目标环境当次核验为准。指标采集开关独立于真实发送开关。
- Audit 模块：以 best-effort 方式写入关键操作审计日志；审计写入失败不改变主业务结果

> ADR-017 已在本地实现：首次发送使用数据库时间权威的 10 秒 `waiting` 犹豫期，并以原子条件更新决定
> `canceled` 或 `processing` 唯一胜者；首次 `send_not_before/cancel_until` 与 retry `scheduled_at`
> 分离。worker 每秒扫描并以数据库条件领取，多实例不依赖进程内锁；provider 边界前持久化 attempt，
> stale claim 在未调用 provider 时恢复，投递结果不确定时进入 `delivery_unknown` 且不自动重发。
> T0 在创建事务中读取 PostgreSQL `CURRENT_TIMESTAMP`；取消与领取共用生产 SQL，并将数据库时间
> 统一到 `timestamp(3)` 毫秒精度后比较，避免应用节点时钟或微秒舍入改变截止边界。

## 4. 数据层

- 单库多租户（shared DB + tenant_id 隔离）
- 所有业务核心表包含 `tenant_id`
- 查询默认附带 tenant scope，防止越权读取
- tenant scope 来源于认证后的登录用户上下文，禁止直接使用前端传入的 `tenant_id`
- tenant UUID 继续作为内部主外键；登录入口仅用全局唯一 `tenant_code` 定位 tenant，解析后才用内部 UUID 查询用户并签发 session/token
- location 保留 UUID 主键和所有历史外键；客户 API/UI 使用 tenant-scoped 的 8 位 Crockford Base32 `location_code`。共享访问层先按 token tenant 与 assignment 解析业务码，再用内部 UUID 查询或写入关联表
- location 技术类型固定为 `location`。办公室、学校等未来分类不得复用 `type`，需要独立 ADR 与 `category` 字段
- ADR-011 将人员与地点的删除建模为 `active|inactive -> pending_delete -> purged`。前两种状态进入
  `pending_delete` 时保存原状态和数据库计算的 14 天期限；期限内可原子恢复，后台清理器到期后把当前
  PII 匿名化并写审计。扫码、邮件和审计历史及其发送时快照不被级联删除

## 5. 认证与授权

- MVP 使用账号密码登录
- 登录入参包含 `tenant_code + identifier + password`。含 `@` 的 identifier 只按规范邮箱查询，不含 `@`
  的 identifier 只按本 tenant operator 用户名查询，不执行跨字段回退
- operator 必须有 tenant 内唯一的小写 ASCII username，邮箱可空；tenant_manager 必须有 tenant 内唯一邮箱且
  username 为空。身份字段不能改变数据库记录中的角色
- tenant_code 不存在、身份不存在、账号停用或密码错误统一返回 `LOGIN_FAILED`；不存在身份仍执行伪 Argon2
  校验。登录尝试按 IP、tenant hash、identifier hash 及组合维度限流，日志不记录原始身份
- token 中包含 user_id / tenant_id / role / session_id；每次租户 access 认证以服务端当前 Session、用户和 tenant 状态判定，不接受无可关联 Session 的旧令牌
- 后端通过 `JwtAuthGuard` 解析 token，并在请求上下文注入 `tenant_id`、`user_id`、`role`
- Controller 使用统一的 `@CurrentUser()` 获取认证上下文，业务层不得从 body/query/path 中信任前端传入的 `tenant_id`
- MVP 提供最小角色判断能力：`@Roles('tenant_manager', 'operator')` + `RolesGuard`
- 基于最小 RBAC 执行接口级权限控制
- ADR-006/ADR-013 已 Accepted：`tenant_manager` 管理自身 tenant 的 `operator`、location 与租户内
  数据，`operator` 维护授权地点内的人员映射与扫码；tenantless `platform_admin` 使用独立身份、
  `/platform` UI、`/api/platform/*` API 和 token audience 执行平台操作
- operator 的 location 权限来自 `operator_location_assignments` 显式绑定。共享 `LocationAccessService` 把 token tenant、operator user ID 与 assignment 关系组合为统一数据库过滤条件，供 locations、people、scan、history 与 mail job 复用
- assignment 不写入 JWT、不做进程缓存；每个新业务请求都在数据库查询中包含 assignment 关系，因此撤销后立即阻止新的扫码、映射写入与历史读取。只有 `tenant_manager` 可绕过 assignment，但仍强制 tenant scope
- 用户生命周期模块只查询 token tenant 下的 `operator`；创建与重置使用 Argon2 哈希，登录身份修改、
  禁用或重置同步撤销活动会话，且不允许把任何账号提升为或修改 `tenant_manager`
- 登录成功后，tenant scope 以后端会话/token 中的 `tenant_id` 为准，业务接口不允许越权切换 tenant
- 浏览器认证使用 `HttpOnly + SameSite=Lax` Cookie；Production 同时启用 `Secure`。access token 为 15 分钟，refresh token 为 7 天并逐次轮换，数据库仅保存 refresh token 的 SHA-256 哈希，允许多设备独立会话
- [ADR-013 第 9 节](decisions/ADR-013-platform-admin-control-plane-and-manual-tenant-provisioning.md) 的 #247 实现：首次改密事务提交后，目标租户经理的旧 access/refresh 均被拒绝，其他用户会话保持有效；登录创建 Session 与改密通过同一用户行写锁排序，refresh 轮换以仍有效的旧哈希为条件。共享 Staging 是否已部署仍以 #225 的发布记录为准。
- platform_admin 不受任何 tenant subscription 门禁，但账号与 Session 仍有有限 TTL、可禁用和
  全量撤销。MVP 只允许一个 active 平台账号，由 CLI/Runbook 初始化和恢复；TOTP 延后到 #114，
  当前不得创建伪 MFA 标记

## 6. 邮件服务集成

OCI 真实邮件链路按边界拆为两张主题图：
[提交前：扫码、任务与 Provider 门禁](architecture/oci/submit-before.md)；
[提交后：OCI 接收、转交与旁路观测](architecture/oci/submit-after.md)。
两图描述同一条候选真实发信路径，不表示当前 Staging 已启用真实邮件。

- 抽象邮件发送 provider 接口（便于后续替换 SMTP/第三方）
- MVP 默认启用 Sandbox/Mock provider，仅记录请求与回执，不实际投递
- 保存发送请求与回执状态
- 扫码事务提交后同步调用 sandbox provider；失败任务由进程内轮询器原子领取，按 30 秒、2 分钟、10 分钟退避，三次重试耗尽后标记为终态 `failed`
- 每个映射扫码事件保存 `person_mapping_id`、`person_code_snapshot`、`action` 与 `action_source`；邮件任务同时保存 person/location/tenant 外键及发送时的名称/人员码/动作快照。历史读取和重试使用快照及已固化正文，不因后续改名或扫描而改变。

> ADR-019 已 Accepted：Issue #85 将在现有抽象下增加 OCI Email Delivery HTTPS Submission，
> 并以 Compute Instance Principal、显式真实发送开关、Staging 测试数据核查、provider 错误分类和
> OCI Email Domain 日志/指标作为安全边界。实现与另行批准 Staging 启用前，当前运行行为
> 仍是 mock/sandbox；发件域、From、region、SPF/DKIM/DMARC 与启用窗口均未由仓库代选。

## 7. 租户模型

- tenant 为一级隔离边界
- user、device、scan_event、mail_job 均归属 tenant
- 审计日志保留 tenant、actor、resource、result 与脱敏元数据；禁止密码、JWT、完整邮箱、邮件正文和 provider secret
- ADR-023 已 Accepted，规定平台管理员整租户删除的后续实现边界：Production 删除时将 subscription
  原子置为 `suspended`，沿用现有新扫码与邮件发送门禁；登录、Session 与既有读取维持暂停订阅语义。
  一日历年内可恢复，到期将当前对象清理为非 PII 墓碑；已接受的 ADR-024 将原有历史永久保留规则
  改为记录型数据一年正常期限、删除恢复期冻结、到期销毁。清理代码默认关闭，尚未在 Production 启用；
  Staging 在线租户及关联数据立即清理，不提供恢复。[ADR-014](decisions/ADR-014-low-cost-postgresql-backup-and-restore.md)仅允许持久 Staging 删除前已有的加密灾备副本隔离至原期限（自快照起最长 7 天），不改变 ADR-023。缺少独立、连续的删除记录或未逐项核清时，整个恢复目标不得开放。
- #157 引入 tenant 的可空生命周期字段、删除前状态快照、日历年约束与到期扫描索引；
  #160 的 Production 删除事务锁定 tenant，写入生命周期并暂停订阅，普通订阅更新使用同一锁防止重新激活。
  删除前在同一锁定事务中拒绝 `subscription.status=active` 的租户；这里不按 tenant 主表的 `active` 状态判断。
  #161 在同一租户锁定事务中按数据库时间严格检查恢复期限，原子恢复删除前状态并清空生命周期字段。
  Staging 删除与 Production 到期清理已实现；Production 清理开关须另行审核后启用。

## 8. 订阅模型

- subscription 与 tenant 一对一（MVP）
- 关键字段：plan、status、start_at、end_at；tenant 另有 platform_admin 人工维护的
  `location_limit`
- subscription 状态与到期时间继续执行扫码和邮件发送安全门禁；`location_limit` 只限制尚未
  终结清理的 location 数量，不是价格、账单、付款或 proration
- active、inactive、pending deletion location 均占额度，ADR-011 终结清理为 purged 后才释放；
  创建路径使用并发安全门禁，达到上限返回 `LOCATION_LIMIT_REACHED`
- 平台首次开通将租户、订阅、首位经理、幂等记录和成功审计放在同一数据库事务中。调额在持有租户额度锁的事务内写入新额度、版本和成功审计。已提交开通的同键重放只读取既有业务结果，另行尝试记录该次重放。
- platform_admin 可提高额度；降低额度不得低于当前计数，否则返回
  `LOCATION_LIMIT_BELOW_CURRENT_USAGE`，且不隐式停用或删除既有地点
- 未来商业计费由 P3/Future Issue #102 独立规划；除价格展示、收费、支付、发票和结算外，
  任何 MVP 功能不得依赖该 Issue
- API 请求进入业务前先执行 license check
- `status` 枚举统一为：`trial` / `active` / `expired` / `suspended`
- 仅 `trial`、`active` 允许扫码与邮件发送；重试期间若变为 `expired`、`suspended`，任务安全终止为 `failed`

## 9. 安全原则

- 最小权限原则（least privilege）
- 默认拒绝跨租户访问
- operator-location 授权默认拒绝：迁移不为旧 operator 回填任何地点，客户端 location ID 不能扩大服务端关系过滤条件
- 敏感数据脱敏日志
- 密钥与配置通过环境变量注入
- 审计登录成功/失败、角色或跨租户拒绝、订阅拒绝、扫码成功与 sandbox 发送成功/失败；格式正确但没有当前 active 映射的输入不写业务事件或逐请求数据库审计
- 同租户、同地点、同解析后 `person_code`、同动作在 10 秒内重复提交时，通过数据库事务 advisory lock 返回原 scan event/mail job，并标记 `deduplicated=true`；相反动作返回 `SCAN_ACTION_CONFLICT`
- 客户端可为提交附带 `Idempotency-Key`；服务端只保存 key 与规范请求内容的 SHA-256 哈希，并在 24 小时内重放原 scan event/mail job，禁止同 key 绑定不同动作或人员
- 浏览器按用户本地时区显示时间；数据库、API 与导出使用 UTC
- 平台管理员角色边界与控制面已由 ADR-006/ADR-013 接受；#110–#113 已在本地实现独立身份、
  平台 API/额度门禁、独立 UI 和合成验证/运维，任何实现都不得通过 nullable tenant 复用租户查询；
  未经额外批准不代表已部署到 Staging/Production
- 扫码与邮件任务历史读取始终从 JWT 获取 tenant scope，并使用 `created_at + id` 复合游标稳定分页
- 12 位 `person_code` 仅是公开定位符：服务端生成、数据库全局唯一；解析仍必须同时限定 JWT tenant 与当前 location，不能作为认证或授权依据
- 新人员的 `person_code` 是动作码内的公开定位符；扫码写接口只接受 ADR-008 的两张人员动作码，不接受裸 `person_code`、旧 `scan_code`、人工动作选择或按日次数推断
- 既有扫码和邮件记录的动作标记为 `unknown` / `legacy_unknown`，历史查询不对旧数据反推进入或离开
- ADR-018 已 `Accepted`：服务上线前直接移除 `unmapped_scan_cases`、独立 API/UI 和 `unmapped` 历史状态。格式正确但当前 tenant/location 没有 active 映射时统一返回 `SCAN_CODE_NOT_MAPPED`，不创建 scan event、case、mail job 或补发邮件，也不查询其他 tenant/location 的人员存在性
- 待删除地点立即停止扫码、人员写入、assignment 新增和 queued 邮件；历史读取仍按 tenant 与现有
  operator assignment 授权。地点终结清理优先级高于其人员各自的期限，并撤销 operator assignments

## 10. 核心业务流程

```mermaid
flowchart TD
    A[租户客户公司] --> B[租户经理或操作员登录系统]
    B --> C[租户功能管理]
    C --> CA[维护用户账号订阅；新增或删除办公室/学校（需管理员权限）]
    CA --> CA2[展示订阅数量与剩余订阅时间（租户功能管理页）]
    C --> CB[维护扫码编号与邮箱对应关系（人员一览）]
    C --> CC[扫码邮件（核心功能）]
    CC --> CD[右上角群发邮件入口]
    
    CA --> CA1[待后续补充]
    CB --> CB1[待后续补充]

    CC --> CC1[切换办公室/校舍]
    CC1 --> CC2{订阅是否有效?}
    CC2 -- 有效 --> CC3[扫码面板（不展示剩余订阅时间）]
    CC2 -- 过期/暂停 --> CC12[限制扫码和邮件发送功能]    

    CC3 --> CC4[扫描 ENTRY 或 EXIT 人员动作码]
    CC4 --> CC5[系统严格解析版本、动作与 person_code]
    CC5 --> CC6{是否找到对应邮箱?}
    CC6 -- 是 --> CC7[固化动作与来源并创建扫码记录]
    CC7 --> CC8[用同一动作创建邮件发送任务]
    CC8 --> CC9[发送邮件给对应邮箱]
    CC9 --> CC10[记录发送结果]
    CC10 --> CC11[管理员查看历史记录/导出]

    CC6 -- 否 --> CC13[提示未找到对应邮箱]
    CC13 --> CC14[记录异常扫码事件]
    CC14 --> CC15[管理员确认人员信息]

    CD --> CD1[授权地点选人并填写标题正文]
    CD1 --> CD2[弹窗核对范围人数与全文]
    CD2 --> CD3[最终确认后独立批处理]
    CD --> CD4[发送记录 · 分别展开收件人和内容]
```

群发流程允许 operator 使用已授权地点。树、预览、最终确认与处理器均按授权地点的活动人员、有效地址及该租户的退订判定新批收件资格。预览与租户、发起人和收件快照绑定，最终确认创建一个可幂等重放的批次。独立处理器对去重后的地址分组，按确认时持久化的通道提交。发送记录按批展示日期、收件人和邮件内容。日常保留和整租户清理复用既有调度与平台入口，按租户锁、批次锁及调用闭合证据串行协调。退订独立于批次。首次领取与重试复核原批快照，资格撤回停止尚未提交的部分，已在途的按原尝试结算。新旧批次的资格规则见 [ADR-034](decisions/ADR-034-bulk-recipient-eligibility.md)。Local、测试、CI 和 Staging 的群发入口、授权收件树及历史只读访问独立于发信配置。切换扫码 provider 或缺少发件身份时，已授权用户仍可查看这些数据。扫码沿用固定模板。设计和浏览器验收见 [ADR-031](decisions/ADR-031-location-bulk-notice.md) 与 [Q01](testing/business-requirements-matrix.md#Q01)。

所有业务账号按全局 provider 处理新扫码、群发和重试。扫码按原模板单 To，群发按互不重叠的 Bcc 组提交。历史模式用于防止误升级，最终 SDK 信封须与原业务快照完全一致。见 [ADR-033](decisions/ADR-033-global-mail-mode.md)。

### 扫码动作修正与独立补录（ADR-027）

扫码调整服务复用认证、订阅、地点授权和设备扫码的人员事务锁。写入先锁同一经理的幂等键，再进入同一人员的扫码及取消顺序；锁定租户和当前资源后读取数据库时间，并在同一事务追加调整及成功审计。修正的版本和补录的发生时间按 ADR-027 校验。该服务没有邮件投递依赖。

设备历史按最新修正解释有效动作，取消优先；原扫码和邮件快照完整保留。连续同动作提示使用有效设备动作和补录声明时间。独立补录提供单独的地点、发生日期及游标查询。经理详情才读取原因、操作者和记录时间；经理设备 CSV 沿用现有列。到期清理复用租户冻结锁，分别按设备家族与独立补录记录时间执行。

## 11. 扫码邮件固定模板（MVP）

MVP 阶段邮件主题和纯文本正文由后端根据动作码中的动作生成，不接收前端自定义正文，也不根据每日次数或历史状态推断动作。新任务使用面向家长的 v3 模板，创建时固化主题和正文；历史 v1、v2 任务及重试不改写。

```text
主题： 【{tenant_name}】【{location_name}】からのお知らせ-{action}

保護者様

{person_name}さんが{time_stamp}（日本時間）に{action}しました。

※このメールは「見えるもん」から自動送信されています。
お心当たりがない場合は、お手数ですが、このメールを破棄してください。
```

变量来源：

- `{tenant_name}`：租户公司名
- `{location_name}`：当前办公室/学校名
- `{person_name}`：扫码编号对应人员姓名
- `{action}`：`entry` 为「入室」，`exit` 为「退室」；主题和正文使用同一动作
- `{time_stamp}`：该次进入或离开动作的数据库接收时间，转换为日本时间，格式为 `yyyy年MM月dd日 HH:mm:ss`

主题限制为 255 字符；tenant/location 名称含控制字符时替换为空格，过长时截断并以省略号标示，保留动作后缀。正文使用创建时的人员姓名快照，姓名中的控制字符同样替换为空格；重试不重新读取人员资料。

上述固定模板仅用于扫码通知。群发的标题、正文和预览按 [需求 §3.4](requirements.md#34-群发邮件) 处理。

## Production 租户到期墓碑清理（ADR-023 / #162）

内部 `PlatformTenantPurgeService` 提供单租户事务入口，供 #163 调度器调用；本阶段不启动调度，也不提供 HTTP 路由。入口只允许 `APP_ENV=production`，以 tenant UUID 锁定行，按数据库时间判定到期。恢复事务使用同一行锁；到期后恢复被拒。清理当前授权、Session 和兼容标识后，将 tenant、user、device、location、person 当前对象改为非 PII 墓碑；subscription 继续 `suspended`。成功审计与状态切换同事务提交，失败时全量回滚，可重试。当前对象的数据库写入门禁共用该行锁，阻止清理后并发写回。完整表顺序及外键矩阵见 `docs/database.md`。

ADR-024 的 #170–#173 在本地实现一年正常期限与到期物理销毁：日常清理器先锁 tenant，跳过 `pending_delete`；邮件未终态、发送尝试未完成或未知投递的调用尚未确认关闭时跳过并告警。租户到期事务确认没有在途调用后，按幂等、尝试、邮件、扫码、业务审计的外键顺序销毁在线记录，再清理当前对象 PII 并保留非 PII 墓碑。恢复后超期记录立即重新成为日常清理候选。清理器默认关闭，Production 尚未启用；终结 tenant 不可恢复或复用。#174–#175 在独立平台 guard 下提供平台操作审计列表和页面，只返回安全白名单字段，继续禁止平台控制面读取租户业务审计与明细。

## Staging 整租户立即清理（ADR-023 / #164）

可信 `APP_ENV=staging` 且人工审核后打开 `STAGING_TENANT_DELETE_ENABLED=true` 时，平台删除 API 先重新验密，将目标原子切换为不可访问的 `staging_deleting` 与订阅 `suspended`；第二事务按 `docs/database.md` 的 FK 顺序物理清理全部在线记录。第二事务失败时保留第一阶段的禁止访问状态和待补偿审计，平台管理员重新验密重试。成功仅留下无客户明细的最小平台操作结果供重复请求安全重放。Production 没有此物理清理路径。
