# 管理员操作手册（初版）

## 1. 管理员职责

- `platform_admin`：tenantless 平台最高权限，人工创建/暂停/恢复 tenant，创建首个
  `tenant_manager`，修改 subscription 与 `location_limit`
- `tenant_manager`：仅管理自身 tenant 的 operator、location、人员、历史与审计，只读查看订阅
- `operator`：仅操作明确授权 location 内的人员、扫码与历史
- 处理关键告警（登录失败、Session 重放、平台写入失败、发信失败、越权尝试）

## 2. 平台控制面

ADR-006/ADR-013 已 Accepted；运行时已由 #110–#112 在本地实现。platform_admin 使用独立
`/platform/login`、`/platform` UI、`/api/platform/*` API 和 Session，不输入 tenant_code，
也不复用 tenant_manager/operator 工作台。

- 使用受控 CLI/Runbook 初始化、轮换、禁用或恢复唯一 active platform_admin；不得通过普通 UI
  创建平台账号，不得提交默认凭据
- 人工创建 tenant 时显式填写 name、首个 tenant_manager 邮箱、trial/active 时间区间和
  正整数 location_limit；tenant_code 和一次性临时密码由服务端生成
- 开通遇到 500 或网络中断时，保留当前页面和表单资料，再次提交可取回原结果。刷新或关闭页面会丢失本次提交标识，此时请先由运维核对原请求。[开通失败排查](operation.md#31-平台租户开通失败)
- 临时密码只显示一次；可在该区域一键下载包含初始 tenant name、`tenant_code`、
  首个 tenant_manager 邮箱和临时密码的 UTF-8 CSV。CSV 包含明文凭据，必须安全保存、
  通过批准的安全渠道交付，并在交付后删除；首次登录仍强制改密
- 暂停/恢复、subscription 和额度变更前核对 tenant name + tenant_code、影响摘要和 version，
  并完成二次确认。调额遇到 500 或网络中断时，先刷新核对当前额度和版本，再决定是否按原版本重试。
- 平台控制台从受保护的后端接口读取当前环境；只有服务端开放删除时显示入口。选择租户后先核对名称、`tenant_code`、环境和影响，弹窗要求重新输入当前平台管理员密码。密码只用于本次请求；提交后清空，不进入本地存储。`subscription.status=active` 时不能删除。
- Production 删除后暂停新扫码与发信，控制台显示 `purge_after`（JST）及恢复入口。平台管理员可在服务端数据库时间严格早于该时间时恢复删除前 tenant 与订阅状态；恰好到期即不可恢复。恢复不续订、不恢复人员/地点自身的待删除状态，也不重新发送历史邮件；过期订阅仍禁止扫码和发信。删除期间现存记录暂停正常一年到期清理；恢复后超期记录立即成为清理候选。到期终结时，在线扫码、邮件、回执、幂等、租户业务审计、群发批次及该租户的群发许可和退订被销毁，仅当前基本对象保留非 PII 墓碑。数据库备份不在此承诺内。
- Staging 删除会立即清除全部在线数据和历史，不能恢复，也不显示恢复按钮。若显示 `staging_deleting`，表示目标已阻断访问但清理尚未核实完成；若群发仍在处理或投递未知且调用未闭合，应等待处理结束或核实闭合，再重新验密重试。删除请求的错误显示在确认弹窗内；密码错误后可取消或重新输入。网络结果未知时控制台不显示成功，刷新服务端状态后再决定是否重试。
- 平台控制台把 Staging 清理提示分为“删除中”（最近 10 分钟内记录了开始审计）、“删除失败”（最近删除审计明确失败）和“删除结果未确认”（开始审计已超过 10 分钟、缺失或被其他平台操作覆盖）。刷新状态后，“删除中”暂不提供重试；失败或未确认时先核对，再重新验密重试。进程被强制终止可能没有失败审计，因此“结果未确认”不能当作已失败或已成功。
- platform_admin 只能查看 tenant/subscription/额度/脱敏 manager 摘要，不读取人员、扫码、
  邮件正文、收件邮箱、租户审计或 impersonate 租户用户
- 平台控制台的“平台审计”入口可按时间、管理员内部 ID、action、result 和目标租户内部 ID 查询平台操作，每页 25 条，支持前后翻页。详情只显示安全元数据；已清理的 Staging 租户不显示原客户资料。页面不能查询租户业务审计，也不能导出或修改记录。平台 Session 过期后需重新登录
- 平台控制台只读显示当前后端邮件提交模式：“模拟发信（mock）”“真实发信（OCI）”或请求失败时的“状态未知”。单封邮件的最终投递状态需另行核对。租户管理员和 operator 界面不显示此项，也不能通过租户接口读取。
- `APP_ENV=local` 时，控制台的服务端环境显示“环境未知”，并提示当前环境未开放租户删除。
- platform_admin 不受 tenant subscription 到期/暂停影响，但其账号和 Session 仍可过期、禁用和
  全量撤销。MVP 延后 TOTP，使用单 active 账号、高熵密码、限流、有限 Session、独立 audience、
  审计和异常告警作为补偿控制；TOTP 见 #114

受控 CLI 在 `backend` 目录运行，凭据只能从运行时环境注入，命令不会回显：

- `npm.cmd run platform:admin -- bootstrap`：仅在不存在 active 账号时初始化
- `npm.cmd run platform:admin -- rotate`：轮换密码、增加 identity version、撤销全部 Session
- `npm.cmd run platform:admin -- disable`：禁用并撤销全部 Session
- `npm.cmd run platform:admin -- recover`：仅在没有其他 active 账号时恢复并轮换密码

成功提交后，CLI 会在结果行末尾输出 `request_id=<UUID>`。在运维执行记录中保存该标识和操作时间。标识由 CLI 为每次执行随机生成，与邮箱、密码和命令输入无关。拒绝或事务失败时，命令返回非零退出码，没有成功结果行或成功审计。

核对合成执行记录时，从成功结果行复制 UUID。具有既有数据库只读权限的运维人员可在对应数据库的 `psql` 会话中按完整值查找：

```sql
\set cli_request_id '<从成功结果行复制的 UUID>'
SELECT id, action, result, created_at
FROM platform_audit_logs
WHERE request_id = :'cli_request_id'
  AND resource_type = 'platform_admin'
  AND result = 'success';
```

预期返回一行，`action` 与执行的 `platform.admin.bootstrap`、`platform.admin.rotate`、`platform.admin.disable` 或 `platform.admin.recover` 对应。旧审计的 `request_id` 可能为空，可按动作、执行时间和平台管理员内部 ID 核对。

Local/CI/Staging 合成账号另用显式 opt-in 的 `platform:seed`；Production 会拒绝该 seed。平台
控制台地址为 `/platform/login`，账号恢复不提供 UI。

## 3. 用户与权限管理

- `tenant_manager` 可从工作台进入“用户管理”，列出、创建、修改 username/可选邮箱、启停和重置本
  tenant 的 `operator`；`operator` 没有该入口，当前不能创建或管理其他 `tenant_manager`
- operator username 为 3–32 位小写 ASCII 字母、数字、点、下划线或连字符，首尾为字母或数字；
  `admin`、`root`、`operator` 等保留字不可使用。username 在 tenant 内唯一，邮箱可留空
- 创建或重置密码由 `tenant_manager` 直接提交新密码；至少 8 位且必须同时包含英文字母和数字，可包含额外符号
- 修改 username/email、禁用或重置密码会立即撤销目标 operator 的全部会话；API 响应和审计日志均不
  包含身份原文、密码或密码哈希
- 新建和既有 operator 默认没有 location 权限。tenant_manager 必须通过 assignment API 显式设置一个或多个 active location；空数组表示撤销全部，单地点也可单独撤销
- “用户管理”的“地点权限”列显示每个 operator 当前已分配地点；点击“配置地点”可多选当前 tenant 的 active location 并原子保存。可分配地点使用独立滚动列表，弹窗会适配较小窗口并保持取消、保存按钮可见。停用地点会明确标记且不能新增分配
- 撤销一个或多个 assignment 前页面会列出影响并要求确认；保存成功后列表立即刷新。operator 的新扫码、人员映射写入与历史请求立即被拒绝，不需要等待 token 过期或重新登录
- ADR-018 已移除未映射处理页和 case API。格式正确但没有当前 active 映射的输入只返回统一拒绝，不保存业务记录，不得把跨 tenant/location 或随机合法码当作可修正人员工单
- 页面在停用与密码重置前要求确认；新密码提交后即从表单清除，后续应通过租户批准的安全渠道交付
- 定期审查高权限账号

## 4. 订阅管理

- 只有 platform_admin 可修改 `trial` / `active` / `expired` / `suspended`、有效期和
  `location_limit`。
- tenant_manager 可通过 `GET /api/license/check` 只读查看本租户的套餐和有效期。operator 只收到扫码所需的状态和发送能力。
- 到期前由平台运营通知业务负责人；过期或暂停后禁止扫码提交、创建邮件任务、发送与重试
- location 额度统计 active、inactive 和 pending deletion，ADR-011 终结清理为 purged 后释放
- 达到额度时禁止创建新地点；提高额度立即允许后续创建；降低额度不得低于当前计数，也不会隐式
  停用、删除或冻结既有地点
- 调额返回 409 时，按目标租户内部 ID、时间、操作 `platform.location_limit.update` 和结果 `denied`
  筛选平台审计，查看固定原因 `PLATFORM_VERSION_CONFLICT` 或 `LOCATION_LIMIT_BELOW_CURRENT_USAGE`。
  版本冲突时刷新后核对版本，低于用量时先核对尚未终结清理的地点数。逐请求对账与缺失审计的处理见
  [运维与故障排查手册](operation.md#9-平台地点调额拒绝)。
- 人工额度不包含价格、付款、账单、proration 或自动扩容；商业化仍由 #102 Future 决策

## 5. 审计与合规

- 租户管理员可从工作台进入“操作记录”，页面会自动加载本租户最近七天的记录。起止时间和列表时间使用浏览器时区。可按“开始时间”“结束时间”“操作类型”和“结果”查询，操作类型和结果以中文显示。例如选择“登录”或“发送邮件”后，可再按结果缩小范围。
- 展开“更多筛选”，可按“我（管理员）”或本租户的操作员用户名精确筛选。已停用的账号会标注“已停用”。若账号列表暂时不可用，仍可查看全部记录或按自己筛选。历史记录里的未知操作、无法识别的账号和未记录操作者仍可在“全部”选项下查看。
- 点击“查询”会从第一页显示新结果。每页最多 25 条，使用“上一页”或“下一页”继续查看已提交条件的结果。
- 点击“导出 CSV”会使用表单当前选中的开始时间、结束时间、操作类型、结果和操作者，下载最多 5000 条匹配记录，范围覆盖结果的各页。时间跨度最多 31 天。若需导出本租户所有操作者的记录，请明确选择“全部操作者”。
- 扫描与邮件历史也可按当前地点导出 CSV；邮箱仅以 `a***z@example.com` 形式部分脱敏
- 核对扫码 CSV 时，`action` 显示原始动作，末列 `effective_action` 显示当前有效动作。11 列只包含设备扫码。已更正的设备行保留两种动作，已取消行的末列为空，未更正且动作无法确认的旧记录显示 `unknown`。
- 审计与导出不得包含邮件正文、密码、token 或 provider secret。ADR-024 规定 Production 租户业务审计和平台审计各按自身创建时间保留一个日历年；日常清理默认关闭，启用后才执行到期销毁。待删除租户的业务审计和关联平台操作审计在流程结束前冻结。

## 6. 地点与人员停用

地点和人员均以数据库实际写入恢复结果的时间为准。请在 14 天截止前完成恢复。即使在截止前点击“恢复”，写入时已到截止时间也会收到期限已结束的提示，包括后台尚未清理对象的情况。

- tenant_manager 新建地点时只填写名称；8 位地点 ID 由服务端生成，类型固定为 `location`，页面不再要求代码或 office/school 分类
- “停用”只暂停人员业务使用；“删除”进入 14 天恢复期。恢复入口紧邻删除状态并显示剩余天数，
  到期后当前姓名和邮箱被匿名化，公开人员 ID 不可复用；既有历史按正常一年期限另行销毁
- 已停用人员可在人员管理页“重新启用”；地点本身必须处于启用状态，重新启用不会改变人员 ID 或历史记录
- 新增人员时由服务端生成不可编辑的 12 位 `person_code`；该人员使用 `E<person_code>` 与 `X<person_code>` 两张动作码，管理员不得手工指定、复用人员 ID 或把 `V2`/`PD1`/裸人员码当作扫码写入值
- 人员列表的“查看动作码”在受控浏览器内临时生成进入/离开 × 二维码/Code 128 共四张图片，支持单张 PNG 与四张图片 ZIP 下载。下载文件名仅使用 `person_code`、动作和格式；图片不得包含姓名、邮箱、tenant/location UUID 或内部人员 UUID，也不得上传到第三方图片服务或持久化
- ADR-022 已批准以 `E<person_code>` / `X<person_code>` 替换 `V2E` / `V2X`；旧动作码直接失效，现有图片必须同步重新生成或重印。解析器与四资产不得混用格式。兼容验证面向 USB HID/Windows 布局，不把厂牌/型号列为应用准入前提
- 进入与离开图片除颜色外还使用方向图形和显著文字区分，便于黑白打印和人工核对；人员 ID 缺失或格式非法时不得生成或下载，也不得回退到内部 UUID
- 进入/离开由动作码显式决定，不设置操作员手动动作开关，也不按租户时区零点或每日扫码次数重置/推断
- 邮件任务保存发送时的 tenant/location/person 名称与 `person_code` 快照。后续改名不改写历史；审计和普通日志不得记录完整邮箱、邮件正文或批量 UUID/人员码对应关系
- “停用”可随时重新启用；“删除”进入 14 天恢复期，并立即停止新扫描、映射写入、地点授权和 queued
  邮件。期限内可恢复删除前状态；到期后地点名称及其当前人员 PII 被匿名化、operator 授权撤销，既有历史不改写但按正常一年期限另行销毁
- 已停用地点可由 tenant_manager 在地点管理页重新启用；inactive 地点已经占用人工额度，因此
  重新启用不新增额度占用，仍不依赖价格、付款或商业计费配置
- `operator` 只能维护当前租户已显式授权地点内的人员映射；只有 `tenant_manager` 可新增、编辑、停用或启用地点
- 关注 denied/fail 事件峰值
- 发生安全事件时保全日志并升级处理

## 7. ADR-017 扫码取消管理边界

- ADR-017 已批准同 location 当前授权 operator 与 tenant_manager 在数据库截止前取消等待任务；不要求
  自由文本原因，审计使用固定安全原因码并保留真实 actor、时间、目标内部 ID 和结果。
- 取消同时使误扫动作不再参与当前派生状态，但不删除或覆盖原始扫码、邮件快照、幂等、审计或
  provider 回执。管理员也不能把已取消任务改回 `queued` 或在 provider 领取后宣称撤回。
- 跨 tenant/location、无 assignment 与未知 ID 统一 not-found；assignment/session 撤销立即影响取消
  权限。person/location 停用或待删除不会阻止仍具授权者在窗口内执行降低误发风险的取消。
- 准入验证覆盖 `trial/active/expired/suspended`、person/location 启停/待删除/清除/恢复以及多 worker；
  管理员不得用手工状态修改绕过这些领取时门禁。
- 本地代码和工作台已实现该能力；管理员不得直接修改数据库把 `canceled` 或 `delivery_unknown` 恢复为可发送状态。

## 8. 扫码动作修正与漏扫补录（ADR-027）

- 在工作台选择当前地点，打开“设备扫码”，找到记录并点击“查看扫码详情”。核对原始动作和当前有效动作，选取新动作，填写原因后点击“保存更正”。在归属完整时可更正停用地点或人员的设备记录。已取消的记录不可更正。
- 补录时打开“漏扫补录”并点击“新增补录”。选择当前启用地点内的启用人员，按浏览器当前时区填写发生时间、动作和原因。发生时间须在过去 7 天内，也不能早于地点或人员映射的创建时间。保存后按发生日期查询，经理可在详情中同时核对发生与录入时间。
- 两种调整均需有效试用或订阅。设备原始动作和邮件动作快照继续保留，调整不会新建邮件任务或投递。操作员仅能查看当前获权地点的记录，原因、操作者和录入时间仅经理可在详情中查看。
- 保存结果未知时，可在工作台中打开上次提交，点击“重试保存”沿用同一次请求。整页刷新或离开工作台后，请先查询历史确认保存结果。只读期间仍可通过同一次请求取回已提交且仍保留的回执。收到记录已更新的提示时，先核对重新加载的动作，再填写更正。
