# API 草案（MVP）

## 约定

- Base path: `/api`
- Auth: browser uses HttpOnly cookies (`poolduck_access`, `poolduck_refresh`); Bearer access tokens remain accepted for non-browser local tooling
- 所有业务接口默认在租户上下文中执行
- tenant 隔离：登录时接收并校验公开 `tenant_code`，服务端解析为内部 UUID；登录成功后业务接口使用 token/session 中的内部 `tenant_id`，不接受业务接口显式传入或覆盖 `tenant_id`
- 认证上下文：受保护接口通过后端 `JwtAuthGuard` 解析 token，并通过请求上下文注入 `tenant_id`、`user_id`、`role`；业务层通过统一上下文读取 tenant scope
- 角色判断：租户业务角色为 `tenant_manager` / `operator`；ADR-013 的 tenantless
  `platform_admin` 使用独立 `/api/platform/*` namespace、guard、Cookie 和 token audience，
  不加入租户业务角色集合
- 订阅状态统一：`trial` / `active` / `expired` / `suspended`
- 扫码邮件正文固定由后端生成，不接收 `custom_message` / `custom_text` / `mail_body` 等自定义正文字段
- 固定邮件主题和正文按动作选择：`entry` 显示「入室」，`exit` 显示「退室」；动作来自人员动作码，不接受独立动作字段

## 1. 认证（Auth）

### POST `/api/auth/login`
- 成功响应不向 JavaScript 返回 token；设置 HttpOnly Cookie，并返回 `expires_in=900` 与 `user`
- access token 15 分钟；refresh token 7 天、每次刷新轮换；数据库仅保存 refresh token 哈希
- 入参：`tenant_code`, `identifier`, `password`；`tenant_code` 为 10 位 Crockford Base32，输入会去除首尾空白并转为大写
- 出参：`expires_in`, `user`；token 仅通过 HttpOnly Cookie 下发
- 登录、续期及当前身份查询成功时，`user.tenant_name` 为服务端已验证的当前租户名称，供管理者与操作员在扫码主页确认所属组织。名称不作为身份或授权依据，不接受客户端指定，不写入 JWT、会话或审计日志。认证失败和登出响应不返回名称。
- token payload：`user_id`, `tenant_id`, `role`, `session_id`, `token_type`
- access token 生命周期 15 分钟（`900` 秒），refresh token 7 天并轮换
- 前端可缓存上次使用的 `tenant_code` 以降低登录复杂度；登录 API 不再接受 UUID `tenant_id`
- 仅回滚窗口可由运维显式设置 `AUTH_ACCEPT_LEGACY_TENANT_UUID=true` 临时双读 UUID；默认值为
  `false`，正常 UI 永远不提交 UUID，恢复完成后必须立即关闭
- identifier 含 `@` 时仅按小写规范邮箱查询；不含 `@` 时仅按小写 operator username 查询
- 兼容窗口内仍接受旧 `email` 字段；若同时提供 `identifier` 与 `email`，规范值必须相同
- tenant 不存在、身份不存在、账号停用或密码错误统一返回 HTTP 401 / `LOGIN_FAILED`；限流返回
  HTTP 429 / `LOGIN_RATE_LIMITED`，均不透露账号类型或存在性
- 密码验证后在创建 Session 的同一事务中重新核对该用户的凭据和状态；与首次改密并发而失去资格的登录同样返回 `LOGIN_FAILED`，不会创建会话
- 示例：

```json
{
  "tenant_code": "10CA000001",
  "identifier": "local-operator",
  "password": "example-password"
}
```

```json
{
  "expires_in": 900,
  "user": {
    "user_id": "33333333-3333-4333-8333-333333333333",
    "tenant_code": "10CA000001",
    "tenant_name": "サンプル校",
    "username": "local-operator",
    "email": null,
    "role": "operator"
  }
}
```

### POST `/api/auth/logout`
- 撤销当前设备 session 并清除两个 Cookie；其他设备会话不受影响
- 出参：`{ "status": "ok" }`

### POST `/api/auth/refresh`
- 使用 HttpOnly refresh Cookie 轮换当前 Session 的 refresh 哈希并重新设置 access/refresh Cookie
- 成功返回 `expires_in` 和与登录相同结构的 `user`，其中 `tenant_name` 取自当前会话关联的租户。
- Session 已撤销、到期、原 refresh 哈希不匹配或轮换时与改密冲突，返回 `401 UNAUTHORIZED`；不会产生可用的新凭据

### GET `/api/auth/me`
- 浏览器以 access Cookie 确认当前用户；access 过期时前端调用 refresh 后重试
- 说明：获取当前登录用户信息
- 租户上下文：以认证 Cookie（或本地工具 Bearer token）中的 `tenant_id` 为准，不接受客户端参数修改
- 出参：`user.user_id`, `user.tenant_code`, `user.tenant_name`, `user.username`, `user.email`, `user.role`；内部 `tenant_id` 不返回；operator email 可为
  `null`，tenant_manager username 为 `null`
- 每次 access 认证同时以 JWT 的 `session_id + tenant_id + user_id` 核对数据库 Session 未撤销且未到期；缺少 `session_id`、无法关联 Session、token 无效或用户不存在时返回 `401 UNAUTHORIZED`，旧版本无会话 ID 的令牌须重新登录

## 1a. 平台认证（ADR-013，#110 已实现）

### POST `/api/platform/auth/login`

- 入参：`email`, `password`；不接收 `tenant_code`，也不回退查询 tenant user
- 成功：设置独立 HttpOnly platform access/refresh Cookie，返回有限 `expires_in` 和最小平台身份摘要
- 失败：不存在、disabled 或密码错误均返回统一 `PLATFORM_LOGIN_FAILED`；执行伪哈希和限流
- MVP 不接收 TOTP，不返回或保存伪 `mfa_enabled`；完整 TOTP 由 #114 决策

### POST `/api/platform/auth/refresh`

- 只接受 platform refresh Cookie；逐次轮换并检测重放
- 账号 disabled、identity version 变化、Session 到期/撤销时统一拒绝并清除 Cookie

### POST `/api/platform/auth/logout`

- 撤销当前 platform Session 并清除独立 Cookie

### GET `/api/platform/auth/me`

- 只接受 platform access Cookie/token audience
- 出参只含 platform admin ID、脱敏/必要邮箱字段和状态；不含 `tenant_id`

### GET `/api/platform/auth/manual`

- 只读，无需参数。沿用 `PlatformAuthGuard`，每次检查平台 access 凭据、账号和会话。未登录、仅有租户凭据（含强制改密）、账号停用或会话失效时返回 401，不返回正文。
- 成功返回 200 和 `Cache-Control: no-store`。响应为 `{ sections: Array<{ title: string, items: string[], caution?: string }> }`，按目录顺序提供日语标题、步骤和可选警示。
- 正文来自后端固定文本，不查询租户数据，不返回运行配置，不执行管理操作。

### GET `/api/platform/auth/mail-mode`

- 只接受 platform access Cookie/token audience；tenant 用户和未认证请求不得读取
- 返回当前后端已校验的邮件 Provider 选择，响应仅为 `{ "mode": "mock" }` 或 `{ "mode": "oci_email_delivery_https" }`；`Cache-Control: no-store`
- 不返回发件地址、region、compartment、密钥或租户数据；此模式只表示提交方式，不表示单封邮件最终投递状态

platform token 调用租户业务 API、tenant token 调用上述平台 API 时均返回未授权/禁止，不进行
角色或账号回退。

### POST `/api/auth/change-initial-password`

- 权限：已登录且 `must_change_password=true` 的 tenant 用户
- 入参：`new_password`，至少 8 位并同时包含英文字母和数字
- 成功提交后清除强制改密状态，立即撤销该用户全部旧 Session，使所有设备的旧 access 与 refresh 均失效；清除当前 Cookie，并要求使用新密码重新登录。同租户其他用户及其他租户会话保持有效
- 改密事务失败则密码、强制改密状态和 Session 撤销一起回滚；提交成功但响应丢失时可用新密码重新登录
- 其他受角色保护的租户 API 在强制改密完成前返回 `PASSWORD_CHANGE_REQUIRED`

## 2. License Check

### GET `/api/license/check`
- 说明：校验当前 token tenant 的订阅状态，用于前端禁用扫码提交、邮件创建、发送与重试入口
- 租户上下文：仅使用认证会话中的 `tenant_id`，不接受 query/body 中的 `tenant_id`
- `operator` 仅收到 `status` 和 `can_send`。
- `tenant_manager` 还可只读查看本租户的 `plan`、`end_at`、`expired_at` 和 `grace_period`。
- 发送门禁：`trial` / `active` 返回 `can_send=true`；`expired` / `suspended` 返回 `can_send=false`
- 权限：已登录用户（`tenant_manager` / `operator`）
- 响应头为 `Cache-Control: no-store`。

`operator` 的响应示例

```json
{
  "status": "active",
  "can_send": true
}
```

`tenant_manager` 的响应示例

```json
{
  "status": "active",
  "plan": "mvp",
  "end_at": "2026-12-31T23:59:59.000Z",
  "expired_at": "2026-12-31T23:59:59.000Z",
  "grace_period": null,
  "can_send": true
}
```

## 3. 扫码邮件核心流程 API

> 实施状态：ADR-017 已在本地运行时代码实现。`POST /api/scan-events` 创建初始 `waiting` 任务并返回
> `effective_status`、`mail_status`、`can_cancel`、`cancel_until`、`server_time` 与 `canceled_at`；
> `POST /api/scan-events/{scan_event_id}/cancel` 是受支持的取消入口。客户端倒计时仅作提示，最终结果
> 仍由服务端数据库时间和持久化状态决定。
> 创建响应的 `server_time` 与 `received_at` 来自同一创建事务的 PostgreSQL 时间；取消成功响应的
> `server_time` 也来自取消事务，不使用浏览器或应用节点时间决定权限。
> 扫码历史列表和详情在同一授权快照读完记录及其前序动作后，才读取一次 PostgreSQL 墙钟 `clock_timestamp()`。整页共用该值。空页、不可见详情和 CSV 导出跳过采样。两者都用返回的
> `server_time` 判断 `can_cancel`：仅当任务处于 `waiting` 且采样时间严格早于库内 `cancel_until` 时为 true。

ADR-017 当前契约：

- 取消 endpoint 只接收路径中的 `scan_event_id`；tenant、location、actor、mail job 与截止时间均由
  服务端关系和认证上下文确定。
- 首次成功与重复取消返回 `200` 和首次 `canceled_at`；跨 tenant/location、未知 ID 或无 assignment
  统一 `SCAN_EVENT_NOT_FOUND`。
- 截止已到但未领取返回 `409 SCAN_CANCEL_WINDOW_EXPIRED`；`processing`、`sent`、`failed` 或
  `delivery_unknown` 返回 `409 SCAN_CANCEL_NOT_AVAILABLE`。
- 相同扫码 `Idempotency-Key` 只重放原事件的最新状态；已取消事件不延长窗口、不触发 provider。
- 取消成功后可用新的 `Idempotency-Key` 立即重扫；原 key 不得改绑到新事件。

### GET `/api/locations`
- 说明：获取当前 token tenant 可用的地点列表，用于扫码邮件页面切换上下文
- 租户上下文：仅使用认证会话中的 `tenant_id`
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：无（仅用于页面初始化）
- location 授权：`tenant_manager` 返回本 tenant 全部 location；`operator` 只返回显式分配的 location。无 assignment 时返回空数组
- `tenant_manager` 可传 `include_deleted=true` 查看待删除地点，包括已到期、仍在等待清理的地点。默认排除 `pending_delete` 和 `purged`。
- 出参：`[{ location_id, location_code, location_name, type, is_active, deletion_status, deleted_at, purge_after }]`；`location_id` 与 `location_code` 均返回 8 位公开业务 ID，`type` 固定为 `location`，不返回内部 UUID
- 错误：未认证时返回 `UNAUTHORIZED`

### GET `/api/locations/{location_id}/people`
- 说明：获取当前 token tenant + location 下人员一览与服务端生成的人员业务 ID
- 租户上下文：查询必须限定 `tenant_id + location_id`，不允许跨租户读取 location 或人员映射
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：无（仅用于映射预加载）
- location 授权：`operator` 必须已被显式分配该 location；未分配、伪造或跨 tenant 的 `location_id` 与不存在地点统一返回 `LOCATION_NOT_FOUND`
- 在有权访问的地点内，`include_deleted=true` 会列出待删除人员，包括已到期、仍在等待清理的人员。默认排除 `pending_delete` 和 `purged`。
- 出参：`[{ person_id, person_code, person_name, scan_code, email_masked, is_active, deletion_status, deleted_at, purge_after }]`；`person_id` 与兼容字段 `scan_code` 当前均返回 `person_code`，不返回内部 UUID
- 隐私：不返回完整邮箱地址
- 人员读取与写入路径统一执行 operator-location 门禁；客户端提交的 location 参数不能扩大权限

### 人员映射写接口

- `GET /api/locations/{location_id}/people/{person_id}`：`person_id` 使用公开 `person_code`；受控编辑时返回完整邮箱
- `POST /api/locations/{location_id}/people`：入参仅 `person_name`, `email`；服务端生成 12 位 `person_code`，客户端提交 `person_code` / `scan_code` 会返回 `400`
- `PATCH /api/locations/{location_id}/people/{person_id}`：仅允许更新姓名、邮箱；不接受状态、`person_code`、`scan_code` 或 `location_id`
- `DELETE /api/locations/{location_id}/people/{person_id}`：软停用，历史保留
- `POST /api/locations/{location_id}/people/{person_id}/reactivate`：重新启用已停用人员；地点本身必须 active，人员 ID 与历史关联不变
- `POST /api/locations/{location_id}/people/{person_id}/delete`：安排 14 天后终结删除并立即停止业务使用
- `POST /api/locations/{location_id}/people/{person_id}/restore`：所属地点须启用且调用者具有地点权限。最终更新时 PostgreSQL 的 UTC 时间严格早于 `purge_after` 才恢复删除前的 active/inactive 状态。待删除人员恰好到期或已过期时返回 `409 DELETION_RESTORE_EXPIRED`，已恢复或已终结清理时返回 `404 PERSON_MAPPING_NOT_FOUND`。
- 生成规则：前 7 位为 Unix 秒、后 5 位为安全随机值；数据库唯一冲突最多重试 5 次，耗尽返回 `PERSON_CODE_GENERATION_EXHAUSTED`

### 地点写接口

- `POST /api/locations`：仅接收 `location_name`；服务端生成 8 位公开 ID，固定写入 `type=location`。提交 `location_id`、`location_code` 或 `type` 返回 `400`
- `PATCH /api/locations/{location_id}`：仅允许修改 `location_name`；同 tenant 名称去除首尾空白后按大小写不敏感规则唯一
- `DELETE /api/locations/{location_id}`：仅 `tenant_manager`，软停用
- `POST /api/locations/{location_id}/reactivate`：仅 `tenant_manager`，重新启用已停用地点
- `POST /api/locations/{location_id}/delete`：仅 `tenant_manager`，安排 14 天后终结删除；立即终止 queued 邮件
- `POST /api/locations/{location_id}/restore`：仅本租户 `tenant_manager`。最终更新时 PostgreSQL 的 UTC 时间严格早于 `purge_after` 才恢复删除前的 active/inactive 状态。待删除地点恰好到期或已过期时返回 `409 DELETION_RESTORE_EXPIRED`，已恢复或已终结清理时返回 `404 LOCATION_NOT_FOUND`。
- DELETE 为软停用；停用后拒绝新扫描与人员映射写入，并把该地点 queued 邮件安全终止为 failed/`LOCATION_INACTIVE`
- 终结清理由幂等后台任务按数据库时间执行：当前 PII 被匿名化、地点 assignments 被撤销；既有历史快照不因地点终结而改写，仍按 ADR-024 的正常一年期限独立销毁
- location ID 冲突最多重试 5 次，耗尽返回 `LOCATION_CODE_GENERATION_EXHAUSTED`；不存在、跨 tenant 或 operator 未授权统一返回 `LOCATION_NOT_FOUND`
- 错误：`location_id` 非法或不属于当前 tenant 时返回 `LOCATION_NOT_FOUND`

### POST `/api/scan-events`
- 入参：`location_id`, `scan_code`；`scan_code` 必须是精确、区分大小写、固定 13 位的 `E<12 位 person_code>` 或 `X<12 位 person_code>`；旧 `V2E` / `V2X` 不再接受
- 允许无提交后缀或单个 `CR`、`LF`、`CRLF`/Enter 后缀；前导/尾随空格、内部空白、设备前缀、重复后缀、未知版本/动作、错误大小写、截断和 `PD1` 旧格式统一返回 `ACTION_CODE_INVALID`。不实施 `PD1`/`V2` 双读
- 可选请求头：`Idempotency-Key`（8–200 位可见 ASCII）。相同 tenant、route、key 与相同请求内容在 24 小时内返回首次结果；同一 key 携带不同 location/person/action 返回 `IDEMPOTENCY_KEY_CONFLICT`
- 说明：
  - 创建扫码事件记录
  - 后端解析版本、动作与 `person_code`；裸 `person_code`、未知版本/动作、格式错误或混合大小写一律返回 `ACTION_CODE_INVALID`
  - 后端只在 JWT tenant + 当前 location 上下文中按解析后的 `person_code` 查找 active 映射；本接口不再兼容裸码或旧 `scan_code`
  - 新邮件任务的主题为 `【{tenant_name}】【{location_name}】からのお知らせ-{action}`，纯文本正文以「保護者様」开头，告知学生姓名、日本时间和入退室动作，末尾注明由「見えるもん」自动发送；`entry` 使用「入室」，`exit` 使用「退室」。完整格式见 `docs/architecture.md` 第 11 节。历史任务主题/正文不改写
  - 后端在事务内把动作、动作来源 `person_action_code`、person → location → tenant 外键及发送时名称/人员码/动作快照写入 scan event/mail job，再创建初始 `waiting` 任务；provider 在数据库 `send_not_before` 到期且 worker 原子领取后才可调用
  - 同 tenant、location、解析后的 `person_code`、同动作在 10 秒内重复提交时返回原 scan event/mail job，响应 `deduplicated=true`；相反动作在窗口内返回 `SCAN_ACTION_CONFLICT`，不创建第二条记录或任务
  - 邮件重试只发送 mail job 已固化的正文和动作，不根据后续扫描或人员状态重新推断
  - 不接收任何自定义正文字段（`custom_message` / `custom_text` / `mail_body` 等）
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：`trial` 或 `active`；`expired` / `suspended` 返回 `SUBSCRIPTION_NOT_SENDABLE`
- location 授权：`operator` 必须已分配该 location；门禁在幂等结果重放之前执行，因此撤销 assignment 后旧 `Idempotency-Key` 也不能继续读取或提交该地点结果
- 出参：`scan_event_id`, `mail_job_id`, `person_code`, `action`, `action_source`, `mail_subject`, `status`, `effective_status`, `mail_status`, `can_cancel`, `cancel_until`, `server_time`, `canceled_at`, `retry_count`, `scheduled_at`, `error_message`, `deduplicated`, `same_action_warning`
- 新建事件与前一有效动作相同时，`same_action_warning` 返回 `{ previous_scan_event_id, previous_received_at }`（时间为 UTC ISO 8601）。首扫、正常转换、窗口内去重与幂等重放均返回 `null`。重放原记录的当前提示可从历史详情读取。
- 正常响应示例：

```json
{
  "scan_event_id": "55555555-5555-4555-8555-555555555555",
  "mail_job_id": "66666666-6666-4666-8666-666666666666",
  "person_code": "01K0ABC10001",
  "action": "entry",
  "action_source": "person_action_code",
  "mail_subject": "【Poolduck Tenant】【Office A】からのお知らせ-入室",
  "status": "sent",
  "retry_count": 0,
  "scheduled_at": null,
  "error_message": null,
  "deduplicated": false,
  "same_action_warning": null
}
```

- 错误：
  - `location_id` 非法或不属于当前 tenant：返回 `LOCATION_NOT_FOUND`
  - 动作码格式无效：返回 `ACTION_CODE_INVALID`，不创建扫码事件或邮件任务
  - 动作码中的 `person_code` 未找到当前 tenant/location 的 active 映射邮箱：返回 `SCAN_CODE_NOT_MAPPED`，响应不含 `scan_event_id`，不创建 scan event、case、mail job 或逐请求数据库审计
  - 10 秒内出现相反动作：返回 `SCAN_ACTION_CONFLICT`
  - `Idempotency-Key` 格式无效或被不同请求复用：返回 `IDEMPOTENCY_KEY_INVALID` 或 `IDEMPOTENCY_KEY_CONFLICT`
  - 请求包含 `custom_message` / `custom_text` / `mail_body` 等额外字段：返回 `400 Bad Request`

### POST `/api/mail-jobs/{mail_job_id}/send`
- 说明：受控处理已经到期的 `queued` 任务。自动领取与本接口都核对任务创建时的模式及当前全局配置。模式不符时返回 `failed` / `MAIL_MODE_CHANGED`，本次调用不触达 provider。前端沿用扫码主流程。
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：重试执行时仅 `trial` 或 `active` 可继续；`expired` / `suspended` 将任务安全终止为 `failed` / `SUBSCRIPTION_NOT_SENDABLE`
- 状态转换：
  - `queued` -> `sent`：sandbox 成功
  - sandbox 失败：依次在 30 秒、2 分钟、10 分钟后自动重试
  - 三次重试仍失败：终止为 `failed`；加上首次发送最多执行四次 provider 调用
  - 原子领取把 `queued` 临时改为 `processing`，并发处理器不能重复发送
  - `sent`：返回 `MAIL_JOB_ALREADY_SENT`，不重复发送
- 出参：`mail_job_id`, `status`, `retry_count`, `scheduled_at`, `provider_result`
- sandbox 配置：`MAIL_MOCK_SEND_RESULT=success` 默认成功；设置为 `failure` 或 `failed` 时模拟失败
- OCI 模式在 Staging 获准并完成预检后，`sent` 只表示 OCI accepted，不代表收件箱投递；只有明确的 429/配额拒绝进入有限退避。认证/请求 4xx 与 suppression 终态为 `failed`；超时、断线、5xx 或回执不完整进入 `delivery_unknown`，不自动重发。`error_message` 与 `provider_result.error_message` 仅返回稳定安全原因码，不透出 OCI 原始错误。
- 成功响应示例：

```json
{
  "mail_job_id": "66666666-6666-4666-8666-666666666666",
  "status": "sent",
  "provider_result": {
    "provider": "sandbox",
    "success": true,
    "provider_message_id": "sandbox_66666666-6666-4666-8666-666666666666"
  }
}
```

- 首次失败响应示例（HTTP 仍为成功处理，任务进入自动重试队列）：

```json
{
  "mail_job_id": "66666666-6666-4666-8666-666666666666",
  "status": "queued",
  "retry_count": 1,
  "scheduled_at": "2026-07-23T00:00:30.000Z",
  "provider_result": {
    "provider": "sandbox",
    "success": false,
    "error_message": "Sandbox provider simulated failure"
  }
}
```

- 错误：
  - 邮件任务不属于当前 tenant：返回 `MAIL_JOB_NOT_FOUND`
  - 任务状态不允许发送：返回 `MAIL_JOB_ALREADY_SENT` 或 `MAIL_JOB_STATUS_NOT_SENDABLE`
  - 订阅无效：任务终止为 `failed`，安全错误为 `SUBSCRIPTION_NOT_SENDABLE`

### GET `/api/mail-jobs/{mail_job_id}`
- 说明：查询邮件发送结果与失败原因
- 权限：已登录用户（`tenant_manager` / `operator`）
- location 授权：operator 只能处理已分配 location 的任务；撤销后新请求返回 `MAIL_JOB_NOT_FOUND`
- 订阅要求：无（历史结果可查）
- 租户边界：仅使用 JWT 中的 `tenant_id`；其他 tenant 的 ID 统一返回 `MAIL_JOB_NOT_FOUND`
- location 授权：operator 只能查询已分配 location 的任务；tenant_manager 不受 assignment 限制
- 出参：`mail_job_id`, `action`, `status`, `created_at`, `sent_at`, `error_message`, `retry_count`, `scheduled_at`, `context`, `scan_event`
- `context` 返回 `tenant_name`、`location_name`、`person_name`、`person_code` 和 `snapshot_source`。若来源为 `scan_relation`，这些字段在扫码创建任务时固化。若来源为 `legacy_backfill`，字段取自迁移时关联的租户、地点和人员资料。后续改名不改写快照。
- `scan_event` 返回 `action`, `action_source`；旧数据为 `unknown` / `legacy_unknown`
- `error_message` 是安全展示文本。
  - `OCI_QUOTA_REJECTED` 显示配额或频率限制，任务为 `queued` 且有 `scheduled_at` 时提示等待自动重试，为 `failed` 时提示已停止重试。
  - `OCI_AUTH_REJECTED` 显示系统未通过邮件服务的发信认证，本次任务不会自动重试。
  - `RECIPIENT_SUPPRESSED` 显示邮件服务已停止向该收件地址投递，本次任务不会自动重试。
- 无原因时返回 `null`，保留现有 `Sandbox provider simulated failure` 文本。其余原因统一为“邮件发送失败”。响应不包含完整收件地址、正文、provider secret 或原始 provider 错误。

### GET `/api/scan-events/{id}`
- 说明：查询单条扫码记录（含关联邮件任务状态）
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：无（历史记录可查）
- 租户边界：仅使用 JWT 中的 `tenant_id`；其他 tenant 的 ID 统一返回 `SCAN_EVENT_NOT_FOUND`
- location 授权：operator 只能查询已分配 location 的记录；撤销后单条与列表查询立即不可见
- 出参：`scan_event_id`, `location_id`, `location_name`, `person_code`, `person_name`, `scan_code`, `scan_type`, `action`, `action_source`, `received_at`, `status`, `mail_job`；关联 `mail_job` 同时返回固化的 `action`
- 详情与列表项的 `action` 保留原始动作，`effective_action` 反映最新修正；没有修正时沿用原动作。已取消行的 `effective_action` 为 `null`，邮件的 `mail_job.action` 仍保留创建时的快照。存在修正时 `adjustment_kind` 为 `replace_action`，否则为 `null`。仅经理详情返回 `adjustment_version`（无修正为 0）及最新 `adjustment`（`adjustment_id`、`reason`、`actor_user_id`、`recorded_at`，无修正为 `null`）。
- 详情与列表每项都返回 `same_action_warning`。服务端在仍保留的同租户、地点和人员映射中，按发生时间与稳定 ID 取紧邻的前一条有效进入或离开。前序为设备扫码时返回 `previous_scan_event_id` 和 `previous_received_at`；前序为补录时，`previous_scan_event_id` 为 `null`，并返回 `previous_adjustment_id`，`previous_received_at` 使用声明发生时间。前序动作不同或无有效前序时返回 `null`。已取消、未知动作或缺少人员/地点关联的记录均跳过。邮件投递成功与否不决定动作有效性。
- 列表和详情中 `mail_job.error_message` 的安全展示规则与邮件任务列表和详情一致。

### GET `/api/scan-events`
- 查询：`location_id`, `action`, `status`, `created_from`, `created_to`, `cursor`, `limit`（默认 25，最大 100）
- 说明：按地点、邮件状态、有效动作和日期查询设备扫码记录，用于页面“扫码记录栏”展示
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：无（历史记录可查）
- 状态筛选：`waiting` / `queued` / `processing` / `sent` / `failed` / `canceled` / `delivery_unknown`
- 出参：`{ items: [...], next_cursor }`；按 `created_at DESC, id DESC` 稳定排序，下一页原样传回 `next_cursor`
- 可选 `action` 只接受 `entry` 或 `exit`，其他值（包括空串及重复参数）返回 HTTP 400。分页前按最新修正后的有效动作匹配。已取消和有效动作仍为 `unknown` 的记录仅在省略动作条件时可见。
- 日期、邮件状态、动作与游标只筛选返回的行。每条记录的前序依据可来自其他页面、筛选范围外或前一日。
- 非本 tenant 的 `location_id` 返回 `LOCATION_NOT_FOUND`
- operator 未分配的 `location_id` 同样返回 `LOCATION_NOT_FOUND`；不提供 location 过滤条件时，列表也只包含已分配地点

### 扫码历史修正与独立漏扫补录（ADR-027）

| 方法与路径 | 请求 |
| --- | --- |
| `POST /api/scan-events/{scan_event_id}/adjustments` | `location_id`、`person_code`、`action`、`reason`、`expected_version` |
| `POST /api/scan-adjustments/missing` | `location_id`、`person_code`、`action`、`reason`、`occurred_at` |
| `GET /api/scan-adjustments/missing` | 必填 `location_id`；可选 `occurred_from`（含）、`occurred_before`（不含）、`cursor`、`limit`（默认 25，最大 100） |
| `GET /api/scan-adjustments/missing/{adjustment_id}` | 独立补录 UUID |

- 写入仅限本租户经理，地点与人员使用规范业务码，动作限 `entry`、`exit`。原因去除首尾空白后须为 1–500 字。请求头 `Idempotency-Key` 必填，使用 8–200 位可见 ASCII 字符；每次操作生成新键，同一次操作重试沿用原键。同一租户和经理的两种操作共享键范围，跨入口复用已提交的键返回冲突。修正首次传 `expected_version=0`，之后传设备详情的 `adjustment_version`。修正可用于停用人员或地点；补录要求两者均启用。
- `occurred_at` 和日期筛选边界使用带时区的 ISO 8601 时间，精确到毫秒。补录范围含两端，下限为数据库当前时间减 168 小时、地点创建时间、人员映射创建时间三者中的最晚值，上限为数据库当前时间。按日查询传入显示时区的当日零点及次日零点。
- 首次成功返回 201，同键同内容且仍获权时返回 200 和原回执。回执包含 `adjustment_id`、`kind`、`scan_event_id`、`original_action`、`action`、`recorded_at`；修正增加 `version`，补录返回空设备 ID 和原动作，并增加 `action_source=manual_adjustment`、`occurred_at`、`mail_job=null`。
- 400 表示输入或时间范围无效；403 表示角色无权或订阅不可写。新写入要求 `trial` / `active`，且同一个数据库时刻已达到订阅开始时间并早于结束时间。不存在、无权访问、归属不符或已清理的目标统一返回 404；目标已取消、待删除、补录对象停用、版本冲突或同键异内容返回 409。只读期间，同一经理仍获权时可按原键取回已提交且仍保留的回执。
- 补录列表返回 `{ items, next_cursor }`，按 `occurred_at DESC, adjustment_id DESC` 排序；游标沿用原地点和时间筛选。列表和详情返回补录标记、动作、发生时间及地点人员标识；列表两角色均不含原因、操作者或记录时间，经理详情增加 `reason`、`actor_user_id`、`recorded_at`。operator 只能查询当前获权地点，读取不依赖订阅可写状态。
- 设备列表、分页及经理的 11 列 CSV 始终只含设备记录。修正后 CSV 的 `action` 和 `effective_action` 分别显示设备原动作和当前生效动作。两种调整都不会创建邮件任务、重发或修改现有邮件事实。

### 租户 operator 账号生命周期

- 权限：仅 `tenant_manager`；`operator` 返回 `ROLE_FORBIDDEN`
- `GET /api/users`：仅列出当前 token tenant 的 `operator`，不返回 `passwordHash`
- `POST /api/users`：创建当前 tenant 的 `operator`；入参必填 `username`, `password`，`email` 可选或为
  `null`，可选 `role` 只能为 `operator`
- `PATCH /api/users/{user_id}`：修改本 tenant `operator` 的 `username`、可空 `email` 或
  `status=active|inactive`；username 不可清空，可选 `role` 只能保持 `operator`
- `POST /api/users/{user_id}/password`：入参 `new_password`，由 `tenant_manager` 直接提交新密码
- 创建和重置密码均要求至少 8 位，并且至少各包含一个英文字母和数字；允许额外符号，后端使用 Argon2 保存哈希
- 修改 username/email、禁用或重置密码后立即撤销该 operator 的全部活动会话；重新启用不会恢复旧会话
- 不属于当前 tenant、跨 tenant 或目标为 `tenant_manager` 时统一返回 `MANAGED_OPERATOR_NOT_FOUND`
- 当前不能创建、修改或禁用 `tenant_manager`，因此不会通过本 API 锁死最后一个租户管理员
- 当前 tenant 内重复 username/email 分别返回 `USER_USERNAME_CONFLICT` / `USER_EMAIL_CONFLICT`；
  创建、更新、启停和重置均写审计且不记录身份原文、密码或密码哈希

### operator-location assignment

- 权限：仅 `tenant_manager`；operator 自助访问返回 `ROLE_FORBIDDEN`
- `GET /api/users/{user_id}/location-assignments`：查询当前 tenant operator 的显式 assignments，返回 `{ operator_id, locations }`
- `PUT /api/users/{user_id}/location-assignments`：以 `{ "location_ids": ["<8 位 location_code>", ...] }` 原子替换全部 assignments；空数组表示撤销全部
- `DELETE /api/users/{user_id}/location-assignments/{location_id}`：撤销单个 assignment
- 只能操作当前 tenant 的 `operator` 与 active location；重复 ID 返回 `400`，不存在、停用、伪造或跨 tenant location 统一返回 `ASSIGNABLE_LOCATION_NOT_FOUND`
- assignment 设置与撤销写入审计，元数据只包含资源 ID 和计数，不包含邮箱、姓名或密码
- 迁移后既有 operator 默认为无地点；只有上述显式授权成功后才可访问 location 业务路径

## 群发邮件

以下路径均位于 `/api/bulk-mail`，只接受租户登录会话。群发与扫码使用同一全局发信配置。服务端从已授权的业务人员映射读取目标邮箱。同一份预览重复确认只建立一批。

| 方法及路径 | 用途 |
| --- | --- |
| GET `/availability` | 返回 `{available}` 表示受支持环境的群发入口是否开放。入口和记录查询独立于发信配置。 |
| GET `/recipients` | 返回 `{locations}`。地点含 `id`、`name`、`people`，每位活动人员含 `id`、`name`、`eligibility`。仅列会话租户的有效地点，operator 限当前授权地点。`eligible` 可选，`invalid_address` 表示地址不可用，`opted_out` 表示该地址已在本租户退订，`unavailable` 表示当前发信通道不可用。仅 `eligible` 的人员另含不透明的 `selection_key`。响应不包含邮箱。 |
| POST `/preview` | 请求仅含 `person_ids`、`subject`、`body`。成功响应含服务端签名的 `preview_id`、每地点人数、人员总数、去重地址数、完整文本及 `selection_keys`。该数组按本次请求中 `person_ids` 的顺序给出各人员映射的当前不透明版本。签名绑定租户、操作人、当时的全局发信模式与收件快照，新提交有效期 15 分钟。OCI 下，仅大小写有别的两个有效映射分别可以选择，一起预览时返回 `409 BULK_ADDRESS_CONFLICT`，需调整组合。 |
| POST `/confirm` | 只接收 `{preview_id}`。服务端重新核对当前发信模式、租户与地点权限、订阅、活动人员、有效原地址、退订及确认快照，成功返回 `{id}`。未确认的预览遇到模式或资格变化时返回 409，需重新预览。升级或回退后，未确认的跨版本预览须重新生成。重放已确认的旧预览，在原记录可见范围内返回原批号。 |
| GET `/records` | 返回 `records: [{id,created_at,can_stop}]` 和 `next_cursor`，用 `cursor` 读取下一页，每页 25 批。`can_stop` 表示仍可申请停止待发组。 |
| GET `/records/:id/recipients`、`/records/:id/content` | 分别返回分地点的人员及脱敏邮箱、原始确认的标题正文。经理读本租户，operator 限本人且当前仍有该批全部地点授权。不可见详情返回 404。 |
| POST `/records/:id/stop` | 按记录权限停止尚未领取的组及待重试项。重复操作返回同一批号。 |

每个 `selection_key` 绑定会话租户和操作人、发信模式、地点和人员的 ID 与名称，以及原映射地址。首次预览时，服务端复核人员资格，对已退订等资格失效情形整批返回 `409 BULK_SELECTION_CHANGED`。若地址从一个有效值换成另一个有效值，预览可以成功。页面将响应中的 `selection_keys` 与勾选时保存的版本逐一比对；任一不符即丢弃整个预览，刷新名单并保留草稿，供用户重新核对。最终确认仅提交签名的 `preview_id`，由服务端复核权限与该预览的原快照。

## 4. 邮件任务列表

### GET `/api/mail-jobs`
- 查询：`location_id`, `status`, `created_from`, `created_to`, `cursor`, `limit`（默认 25，最大 100）
- 权限：已登录用户（`tenant_manager` / `operator`）
- 订阅要求：无
- 出参：`{ items: [...], next_cursor }`，稳定排序与租户/PII 边界同单条查询
- location 授权：operator 列表仅包含已分配 location 的任务；tenant_manager 可查询本 tenant 全部任务

## 5. 审计与导出

- `GET /api/audit-logs` 仅供 `tenant_manager` 查询当前租户的操作记录。支持 `created_from`、`created_to`、`action`、`result`、`resource_type`、`actor_user_id`、`cursor` 和 `limit`。
- `GET /api/audit-logs/export` 仅供 `tenant_manager` 导出当前租户的操作记录。必填 `created_from` 和 `created_to`，两端均包含，跨度最多 31 天。无效日期或范围会返回 HTTP 400。可沿用列表的 `action`、`result`、`resource_type` 和 `actor_user_id` 筛选，按时间和记录 ID 降序导出前 5000 条匹配记录。
- 两个操作记录接口均按 `actor_user_id`（UUID）精确匹配操作者。省略该字段表示选择当前租户的全部操作者，传入空值、格式无效或重复的值会返回 HTTP 400。
- `GET /api/scan-events/export` 与 `GET /api/mail-jobs/export`：仅 `tenant_manager`，相同的时间范围限制，可组合地点、状态、动作和日期筛选。可选 `action` 与设备列表取值和错误处理相同。两个导出都先按关联设备最新有效动作匹配，再按各自的创建时间和 ID 倒序截取最多 5,000 行。邮件 CSV 的动作列仍为创建任务时的快照。
- 扫码 CSV 在 `mail_job_id` 后追加 `effective_action`。已取消行的该列为空，旧记录中无法确认的动作显示 `unknown`。
- CSV 使用 UTC ISO 时间；扫码与邮件导出包含 `person_code`、`action` 及名称上下文，扫码导出另含 `action_source`，邮件邮箱格式为 `a***z@example.com`，不含正文、provider secret 或完整邮箱；所有导出动作写审计

## 6. Platform Control（ADR-013，#111 已实现）

以下接口只允许独立 `platform_admin`，不复用 `/api/admin/*`、tenant `JwtAuthGuard` 或 nullable
tenant 查询。响应只包含 tenant/subscription/额度/脱敏 manager 摘要，不返回人员、扫码、邮件、
租户审计或其他业务明细。

### GET `/api/platform/tenants`

- 说明：查询 tenant name、`tenant_code`、subscription、`location_limit`/当前计数、
  脱敏首个 tenant_manager 和平台版本
- 权限：platform_admin
- 列表摘要包含 `deleted_at`、`purge_after`（未删除时均为 `null`）
- `recent_platform_operation` 另返回平台审计的 `action`、`result`、时间与审计 ID；平台控制台仅用 Staging 删除开始/失败审计判断清理提示，不返回租户业务审计或敏感元数据

### GET `/api/platform/auth/environment`

- 仅有效 `platform_admin` Session 可读取；响应 `Cache-Control: no-store`
- 返回 `{ environment: "production"|"staging"|"unavailable", deletion_enabled: boolean }`。Production 删除入口可用；Staging 仅在 `STAGING_TENANT_DELETE_ENABLED=true` 时可用；其他环境不可用。环境值由服务器决定，不接受客户端覆盖

### POST `/api/platform/tenants`

- Header：必填 `Idempotency-Key`
- 入参：`name`, `manager_email`, `subscription_status`（仅 `trial|active`）,
  `start_at`, `end_at`, `location_limit`
- 服务端原子生成内部 UUID、`tenant_code`、subscription、首个 tenant_manager 和一次性临时密码；
  不接收客户端 UUID/tenant_code
- 临时密码只在该逻辑操作的成功响应/安全重放中返回；数据库只保存 Argon2 哈希并要求首次登录改密，
  UI 关闭一次性凭据区域后清除
- 首次开通与 `platform.tenant.create / success`（`replayed: false`）一同提交。数据库拒写成功审计时返回 500，租户、订阅、经理和幂等记录均回滚。
- 原管理员使用相同 key 和相同规范请求可取回已提交的开通结果。有效幂等记录也可恢复在首次提交后刚到期的初始订阅。重放审计标记 `replayed: true`，该次审计写入失败仍返回 201 和原临时密码。相同 key 对应不同请求返回 `IDEMPOTENCY_KEY_CONFLICT`。

### GET `/api/platform/tenants/{tenant_code}`

- 返回 ADR-013 最小 tenant 摘要和乐观并发 `version`
- 摘要还包含 `deleted_at`、`purge_after`（未删除时均为 `null`）；不返回删除前状态快照

### GET `/api/platform/audit-logs`

- 仅独立的 active `platform_admin` Session 可读；租户 token、失效平台 Session 和普通租户身份均拒绝
- 可选筛选：`created_from`、`created_to`（ISO 时间，闭区间）、`platform_admin_id`（内部 UUID）、`action`（精确值）、`result`（`success|failure|denied`）、`target_tenant_id`（内部 UUID）；时间范围倒置返回 `INVALID_AUDIT_RANGE`
- `limit` 默认 25、最大 100；按 `created_at DESC, id DESC` 稳定分页，响应为 `{ items, next_cursor }`。游标绑定筛选条件；无效或混用筛选条件返回 `INVALID_CURSOR`
- 每行仅含 `audit_id`、管理员内部 ID、目标租户内部 ID 与可用的平台租户摘要、action、result、资源类型/安全 ID、经白名单复核的元数据及创建时间。Staging 租户已清理时摘要为 `null`，仍可显示安全清理结果。不返回邮箱、邮件正文、人员、扫码、租户 `audit_logs`、token 或任意原始元数据
- 每次成功查询写一条最小 `platform.audit.query` 审计，仅记录管理员内部 ID 和返回数量；审计写入失败时查询失败，不提供导出或修改接口
- 筛选 `action=platform.record_retention.run` 可在新执行记录的 `metadata.counts` 读取 `bulk_families`（本轮销毁的批次数）、`bulk_backlog`（仍逾期的批次数）和 `unsafe_bulk_families`（其中调用或状态尚不安全的批次数）。`scan_families`、`business_audits` 和 `platform_audits` 分别给出另三类清理量。

### PATCH `/api/platform/tenants/{tenant_code}/subscription`

- 入参：`status`, `start_at`, `end_at`, `version`
- 支持 `trial|active|expired|suspended`；高影响变更记录旧/新状态和非 PII 平台审计

普通暂停通过 subscription PATCH 写入 `suspended`；非删除中租户可通过同一 PATCH 显式写入
`trial|active`、有效 `start_at`/`end_at` 与当前 `version`。`pending_delete` / `purged` / `staging_deleting`
租户的普通订阅更新返回 `PLATFORM_TENANT_PENDING_DELETE`，不能绕过删除流程重新激活；待删除租户必须使用下述恢复接口。

### POST `/api/platform/tenants/{tenant_code}/delete`

- 仅 active `platform_admin` 且当前 Session 有效；请求体仅 `{ "password": "当前管理员密码" }`，服务端在同一次请求中重新验密
- `APP_ENV=production`：以数据库时间原子设置 tenant `status=pending_delete`、`deleted_at`、`purge_after=deleted_at + interval '1 year'` 及删除前 tenant/订阅状态快照，同时将订阅改为 `suspended`
- 目标 `subscription.status=active` 时返回 `409 PLATFORM_TENANT_ACTIVE_SUBSCRIPTION`，不修改 tenant 或订阅；`trial`、`expired`、`suspended` 可继续删除。检查与删除写入位于同一租户锁定事务中
- Production 返回 `{ tenant_code, status: "pending_delete", deleted_at, purge_after, idempotency_replayed }`；重复删除不重置期限或重复修改订阅
- Production 待删除窗口内，现存扫码/邮件家族、群发批次与租户业务审计暂停日常一年到期清理；到期终结时销毁在线记录，仅保留基本对象非 PII 墓碑。平台审计按自身一年期限处理，未结束的删除流程关联记录暂缓清理。数据库备份生命周期另行决定
- Staging 清理遇到群发在途、未闭合或缺少完整证据时返回 `409 TENANT_PURGE_BULK_MAIL_UNSAFE`，租户保持 `staging_deleting`。条件满足后可用同一删除入口重新验密并重试。
- `APP_ENV=staging` 且 `STAGING_TENANT_DELETE_ENABLED=true`：先持久化 `staging_deleting` 和订阅 `suspended`，再事务性删除目标当前对象及全部历史。成功返回 `{ tenant_code, status: "deleted", deleted_at: null, purge_after: null, idempotency_replayed }`；相同租户重复请求仍须重新验密后安全重放。失败时保留阻断状态供重新验密重试；无恢复接口
- Staging 未启用开关或其他环境返回 `PLATFORM_TENANT_DELETE_ENV_UNAVAILABLE`；该接口不接受客户端选择环境
- 错误密码返回 `PLATFORM_DELETE_PASSWORD_INVALID`，请求期间失效的 Session 返回 `PLATFORM_DELETE_SESSION_INVALID`；未知 tenant 返回 `PLATFORM_TENANT_NOT_FOUND`，已终结 tenant 返回 `PLATFORM_TENANT_PENDING_DELETE`
- `environment`、保留期及任何其他额外请求字段均拒绝；Production 删除期间的登录、Session 和既有读取继续遵循暂停订阅语义，新扫码及等待/重试邮件由现有 `suspended` 门禁阻断。Staging `staging_deleting` 拒绝租户认证及当前对象写入
- 审计只记录内部 tenant/admin ID、合法 request ID、环境、结果和原因码，不记录密码或业务 PII

### POST `/api/platform/tenants/{tenant_code}/restore`

- 仅 active `platform_admin` 且当前 Session 有效；仅 `APP_ENV=production` 开放，不接收客户端指定的环境、期限或恢复状态
- 目标必须为 `pending_delete`；服务器在持有目标 tenant 行锁的事务中，以数据库 `clock_timestamp() < purge_after` 为条件恢复删除前 tenant/subscription 状态，并清空四项生命周期字段。恰好到期及之后返回 `409 PLATFORM_TENANT_RESTORE_EXPIRED`，即使到期清理尚未运行
- 成功返回与 `GET /api/platform/tenants/{tenant_code}` 相同的最小平台摘要；恢复仅成功一次，重复请求返回 `409 PLATFORM_TENANT_NOT_PENDING_DELETE`
- Staging 或未知环境返回 `PLATFORM_TENANT_RESTORE_ENV_UNAVAILABLE`；订阅状态与快照不一致返回 `PLATFORM_TENANT_RESTORE_STATE_INVALID`，整笔事务回滚
- 不延长订阅 `end_at`，既有 Session 继续遵循原认证语义；已过期的 `trial`/`active` 仍由 ADR-003 到期门禁阻止扫码和发信。不修改人员/地点的独立删除状态，不重新排队或重发历史邮件
- 恢复立即解除记录清理冻结；创建时间超过正常一年期限的记录可被下一轮清理删除，无额外导出宽限期
- 进入恢复服务后的成功与业务拒绝使用内部 tenant/admin ID、合法 request ID、环境、结果和原因码记录脱敏平台审计；认证守卫与请求体验证在服务调用前拒绝

### PATCH `/api/platform/tenants/{tenant_code}/location-limit`

- 入参：正整数 `location_limit`, `version`
- active/inactive/pending deletion location 均计数，purged 后释放
- 额度、版本与 `platform.location_limit.update / success` 同事务提交。成功审计拒写时返回 500，保留原额度及版本。成功与拒绝使用相同的安全请求标识规则。
- 版本冲突返回 409 `PLATFORM_VERSION_CONFLICT`，新额度低于当前计数返回 409 `LOCATION_LIMIT_BELOW_CURRENT_USAGE`。
  两种拒绝均保留额度、版本及地点用量。审计存储可写时，各写入一条 `platform.location_limit.update` /
  `denied` 审计，`metadata.reason` 为对应错误码。拒绝审计沿用由 1–128 个 ASCII 字母、数字、连字符或
  下划线组成的 `X-Request-Id`，其余情况使用服务端 UUID。审计写入失败时仍返回对应的 409。
- tenant location 创建达到额度时返回 `LOCATION_LIMIT_REACHED`；创建与调额使用并发安全事务

所有平台写操作必须记录 request ID、目标内部 tenant ID、actor platform admin ID 和结果，不记录
密码、token、完整邮箱或租户业务 PII。商业价格、付款、账单、proration 和自动扩容不属于这些接口。
