# Issue 与产品改进归档

本文集中记录项目开发里程碑、当前跟进项和产品改进 Issue。README 不再维护 Issue 编号、执行顺序或开发历史。

GitHub Issue 是 Scope、状态、验收标准和讨论记录的权威来源；本文是仓库内的阶段性索引，不替代 GitHub。Issue 状态可能变化，执行前必须打开对应 GitHub Issue 确认。

## 1. 维护规则

- 新建产品功能、体验改进或业务流程变更 Issue 时，必须在“产品改进”登记。
- 新建缺陷、工程改进、运维或基础设施 Issue 时，登记到对应分类。工程改进指不直接新增产品功能，但用于改善代码质量、依赖版本、可维护性或内部结构的工作。
- Issue 拆分、合并、关闭或 Scope 变化后，同步更新本文件的摘要和分类。
- 摘要只说明目标，不复制完整 Scope、Out of scope、验收标准或讨论内容。
- 没有 Issue 编号的候选项标记为“待建 Issue”，不得直接进入实现。
- 涉及行为或架构决策的项目需标明是否需要人工确认；重要决策仍按 ADR 流程处理。

建议登记格式：

| Issue | 分类 | 摘要 | 阶段备注 | 人工确认 |
|---|---|---|---|---|
| `#<id>` | 产品改进 / 缺陷 / 工程改进 / 运维 / 基础设施 | 一句话目标 | 实时状态见 GitHub | 是 / 否 |

## 2. 产品改进

| Issue | 摘要 | 阶段备注 | 人工确认 |
|---|---|---|---|
| [#328](https://github.com/omajilmanbo/poolduck-mail/issues/328) | 平台运维手册说明数据库备份原理、恢复申请及恢复后核对 | 实施状态见 GitHub | 否，沿用 ADR-014 |
| [#326](https://github.com/omajilmanbo/poolduck-mail/issues/326) | 统一正式产品名「見えるもん」，新扫码通知面向家长说明学生入退室时间 | 实施状态见 GitHub | 否 |
| [#324](https://github.com/omajilmanbo/poolduck-mail/issues/324) | 保留「テナントコード」并在利用ガイド操作步骤前说明管理者和オペレーター的职责 | 实施状态见 GitHub | 否 |
| [#322](https://github.com/omajilmanbo/poolduck-mail/issues/322) | 面向学習塾统一生徒名簿和教室等用语，按管理者与オペレーター说明使用场景和步骤 | 实施状态见 GitHub | 否 |
| [#321](https://github.com/omajilmanbo/poolduck-mail/issues/321) | 登录后在扫码主页产品名右侧显示所属租户名称，缩小「利用ガイド」按钮 | 实施状态见 GitHub | 合并前由负责人审阅 |
| [#320](https://github.com/omajilmanbo/poolduck-mail/issues/320) | 按首次设置顺序编排利用ガイド，先创建拠点、添加操作员并分配拠点，再登记利用者和扫码 | 实施状态见 GitHub | 否 |
| [#319](https://github.com/omajilmanbo/poolduck-mail/issues/319) | 对齐入室和退室各行的二维码与条形码预览区、码值和 PNG 下载按钮 | 实施状态见 GitHub | 否 |
| [#317](https://github.com/omajilmanbo/poolduck-mail/issues/317) | 将账号管理页的新增按钮统一为「アカウントを追加」，同步利用ガイド | 实施状态见 GitHub | 否 |
| [#313](https://github.com/omajilmanbo/poolduck-mail/issues/313) | 为公开利用ガイド提供桌面吸顶侧栏、手机可收合目录和逐章返回链接 | 实施状态见 GitHub | 否 |
| [#311](https://github.com/omajilmanbo/poolduck-mail/issues/311) | 明确扫码取消、订正与冲突结果，统一日语界面、状态和帮助文案 | 实施状态见 GitHub | 否 |
| [#308](https://github.com/omajilmanbo/poolduck-mail/issues/308) | 登录平台控制台后可查阅日语运维手册，覆盖常用操作、风险提示和故障初查 | 实施状态见 GitHub | 否，沿用平台鉴权 |
| [#305](https://github.com/omajilmanbo/poolduck-mail/issues/305) | 缩窄扫码记录姓名列，给入退室区分及连续扫码提示留出空间 | 实施状态见 GitHub | 否 |
| [#301](https://github.com/omajilmanbo/poolduck-mail/issues/301) | 日语使用手册与在线帮助同步 | 实施状态见 GitHub | 否 |
| [#300](https://github.com/omajilmanbo/poolduck-mail/issues/300) | 群发与租户、平台操作记录改用日语业务名称 | 实施状态见 GitHub | 否 |
| [#299](https://github.com/omajilmanbo/poolduck-mail/issues/299) | 人员、地点、用户管理与首次改密日语化 | 实施状态见 GitHub | 否 |
| [#298](https://github.com/omajilmanbo/poolduck-mail/issues/298) | 日语工作台和平台控制台、隐藏内部值并紧凑排列扫码记录 | 实施状态见 GitHub | 否 |
| [#295](https://github.com/omajilmanbo/poolduck-mail/issues/295) | 在设备扫码列表及同栏两种 CSV 中按最新有效进入或离开动作筛选 | 实施状态见 GitHub | 否 |
| [#290](https://github.com/omajilmanbo/poolduck-mail/issues/290) | 简化设备扫码列表，移除邮件任务列和连续提示中的内部编号 | 验收见[连续同动作提示](testing.md#连续同动作提示)，实施状态见 GitHub | 是，展示范围已确认 |
| #61 | 自动处理扫码后创建的 `queued` mail job，并移除 GUI 手动发送按钮；真实 SMTP/provider 不在该项范围内 | 已完成并关闭 | 是，改变邮件发送行为 |
| #73 | 实现 tenant_manager 的 location 管理 API 与安全停用规则 | 已完成并关闭；不依赖商业配额或计费配置 | 是，停用行为与 queued 任务处理已确认 |
| #83 | 商业订阅概览、location allowance 与续订提醒 | 已关闭为 `not_planned`；MVP 仅保留 #64/#65 的安全门禁与页面修正 | 是，商业化范围延后 |
| [#84](https://github.com/omajilmanbo/poolduck-mail/issues/84) | 定义按授权地点选人、自定义邮件、确认后批量提交及页内发送记录 | [早期暂缓](https://github.com/omajilmanbo/poolduck-mail/issues/84#issuecomment-5043849096)后于 2026-11-30 恢复设计。[初稿](https://github.com/omajilmanbo/poolduck-mail/issues/84#issuecomment-7269384305)已按负责人复审意见重写，[ADR-031](decisions/ADR-031-location-bulk-notice.md) 已 Accepted 并合入主线，设计 Issue 已完成 | 是，MVP 范围与记录权限已批准 |
| [#255](https://github.com/omajilmanbo/poolduck-mail/issues/255) | 提供群发工作台入口与授权收件人树 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/255#issuecomment-7363369957) | 是，设计已获批准 |
| [#256](https://github.com/omajilmanbo/poolduck-mail/issues/256) | 实现群发自定义文本与最终确认弹窗 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/256#issuecomment-7363379134) | 是，设计已获批准 |
| [#257](https://github.com/omajilmanbo/poolduck-mail/issues/257) | 固化群发确认快照并幂等建批 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/257#issuecomment-7363382224) | 是，设计已获批准 |
| [#258](https://github.com/omajilmanbo/poolduck-mail/issues/258) | 让独立群发处理器向 mock 成组提交 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/258#issuecomment-7363384950) | 是，设计已获批准 |
| [#259](https://github.com/omajilmanbo/poolduck-mail/issues/259) | 处理群发待发取消、有限重试与未知结果 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/259#issuecomment-7363388384) | 是，设计已获批准 |
| [#260](https://github.com/omajilmanbo/poolduck-mail/issues/260) | 实现按批发送记录及两项独立展开 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/260#issuecomment-7363391302) | 是，设计已获批准 |
| [#261](https://github.com/omajilmanbo/poolduck-mail/issues/261) | 将群发记录纳入到期与租户删除处理 | [#264](https://github.com/omajilmanbo/poolduck-mail/pull/264) 已合并，以 #263 的 `3d3dab7` 为比较基线。已完成[本机 PG16 验收](development.md#群发保留与应用回退验收)，含旧版回退、删除后的共享 mock 额度及平台审计查询 | 是，D14 关键变更，见 #264 合并记录 |
| [#262](https://github.com/omajilmanbo/poolduck-mail/issues/262) | 跑通群发 mock 浏览器到数据库的全流程 | [隔离 mock 验收完成，已关闭](https://github.com/omajilmanbo/poolduck-mail/issues/262#issuecomment-7363393755) · [Q01](testing/business-requirements-matrix.md#Q01) | 是，设计已获批准 |
| [#285](https://github.com/omajilmanbo/poolduck-mail/issues/285) | 12 月 9 日按 ADR-032 上线指定账号自测；12 月 10 日负责人改为全局 provider，撤销账号分配模式；D45 B 随后撤销测试标题、两地址及测试专用出站配置 | [ADR-033](decisions/ADR-033-global-mail-mode.md) · [实施 PR #289](https://github.com/omajilmanbo/poolduck-mail/pull/289) | 是，全局出站、历史任务与回退按 D14 审查 |
| #85 | 接入经过批准的真实邮件 provider 与投递回执 | ADR-019 Accepted；Staging 已完成一次受控单封并回滚 mock，#141 负面权限、#139 有效配额及 #153 小批量仍跟踪，#146 为可选后续 | 是，每次真实启用仍需独立批准 |
| #90 | 用 ADR 定义 tenant、location、person 的短业务 ID、内部主键与 location 简化模型 | ADR-007 Accepted，已关闭 | 是，已确认 |
| #91 | 按批准的 ID ADR 引入 8–12 位 tenant 公共 ID 并迁移登录入口 | 已完成并关闭；纳入本次阶段 PR | 是，涉及认证与数据迁移 |
| #92 | 自动生成 location ID，将类型统一为 `location`，简化创建并补充地点/人员重新启用 | 已完成并关闭；纳入本次阶段 PR | 是，ADR-007 已 Accepted |
| #93 | 引入有序人员 ID，并固化 person → location → tenant 的邮件上下文追溯 | 已完成并关闭；纳入本次阶段 PR | 是，涉及历史数据迁移 |
| #94 | 用 ADR 定义人员扫码进入、离开及异常场景的动作判定规则 | ADR-008 Accepted，已关闭 | 是，已确认 |
| #95 | 按批准规则记录进出动作，并同步扫码历史与固定邮件正文 | 已完成并关闭；纳入本次阶段 PR | 是，动作 ADR 已确认 |
| #96 | 实现 operator-location assignment 模型及所有服务端业务路径的授权门禁 | 已完成并关闭；纳入本次阶段 PR | 是，已确认 fail-closed 迁移 |
| #97 | 在用户管理页配置 operator 的 location 权限并验证实际可见范围 | 已完成并关闭；纳入本次阶段 PR | 是，涉及权限 UI |
| #98 | 用 ADR 定义 operator 用户名、可选邮箱与 tenant_manager 邮箱登录规则 | ADR-010 Accepted，已关闭 | 是，已确认 |
| #99 | 实现用户名/邮箱双模式登录及相应的 operator 账号管理 | 已完成并关闭；纳入本次阶段 PR | 是，ADR-010 已确认 |
| #100 | 用 ADR 规划真实邮箱注册 tenant 与首个 tenant_manager 的流程 | 已登记，实时状态与 Scope 见 GitHub | 是，涉及真实邮箱与注册安全 |
| #101 | 基于已批准的 `person_code` 生成人员二维码与 Code 128 条形码图片，并支持安全预览和下载 | 已完成并关闭；纳入本次阶段 PR | 否，依赖 #90 与 #93 |
| #102 | 用 ADR 定义按启用 location 数量与单据点活动人员计算的边际阶梯计费模型 | P3/Future；仅服务未来商业化，不阻塞任何 MVP 功能 | 是，涉及计费口径、proration 与安全上限 |
| #104 | 为人员与地点增加 14 天可恢复删除和到期终结清理 | 已完成并关闭；纳入本次阶段 PR | 是，ADR-011 Accepted |
| #109 | 用 ADR 定义 tenantless `platform_admin` 平台控制面、人工租户开通、订阅状态与 location 额度管理 | ADR-013 Accepted，已完成并关闭 | 是，已确认人工额度、独立控制面及 ADR-009 局部 supersede |
| #110 | 实现 platform_admin 独立身份、Session、bootstrap 与恢复 CLI | 本地已实现并验证；尚未提交或部署 | 是，涉及最高权限认证、Secret 与恢复 |
| #111 | 实现平台 tenant/subscription/location_limit API 与并发安全额度门禁 | 本地已实现并验证；尚未提交或部署 | 是，涉及租户创建、订阅、额度和迁移 |
| #112 | 建立独立 platform_admin 登录与平台控制台 UI | 本地已实现并验证；尚未提交或部署 | 是，涉及最高权限 UI 与一次性凭据 |
| #113 | 建立平台合成 seed、E2E、Staging smoke 与恢复 Runbook | Local/CI 资产与 Staging Runbook 已实现；按用户范围未执行 Staging | 是，涉及 Staging 身份、Secret、迁移和恢复 |
| #114 | 用独立 ADR 定义 platform_admin TOTP MFA、恢复码与丢失设备恢复 | P3/Future；不阻塞 ADR-013 MVP | 是，涉及最高权限 MFA 与 break-glass |
| #117 | 用 ADR 检讨扫码枪兼容的动作码负载格式 | ADR-015 Accepted；本地已直接切换 `V2E` / `V2X`、Docker 部署并完成 smoke | 是，涉及动作码/API 契约 |
| #118–#121 | 原双读、四资产迁移、发布迁移与旧解析器移除任务 | 已关闭为 not planned；上线前无业务数据，迁移链路被 ADR-015 直接替换决策取代 | 否，不再执行 |
| #122 | 用 ADR 检讨自动生成 `person_code` 后未映射扫码状态与独立管理页面是否仍有必要 | ADR-018 Accepted；服务上线前直接移除未映射 event/case、API/UI 与历史状态，本地实现和验证已完成 | 是，已确认无业务数据且无需保留历史 |
| #123 | 用 ADR 定义扫码后 10 秒可取消发送的犹豫期、竞态和历史语义 | ADR-017 Accepted；已完成并关闭，后续代码拆分为 #124、#125、#127–#129 | 是，已确认取消语义、角色、边界、重扫、未知投递与 SLO |
| #124 | 建立 ADR-017 waiting/canceled/delivery_unknown 状态、首次等待字段与可回滚迁移 | 本地已实现并验证；尚未部署 | 是，涉及 schema、backfill 与 guarded rollback |
| #125 | 实现扫码取消 API、location 授权、原子竞态与幂等重扫 | 本地已实现并验证；尚未部署 | 是，涉及 auth、tenant isolation、历史有效性与审计 |
| #126 | 定义并实现扫码速率限制、聚合指标与告警 | 上线前安全/运维门禁；不恢复未映射 case/page | 是，需批准阈值、通知责任人与失败降级 |
| #127 | 实现到期发送 worker、多实例原子领取、订阅/资源重检与安全恢复 | 本地已实现并验证；尚未部署 | 是，涉及自动发信、故障恢复与 SLO |
| #128 | 实现扫码记录右侧取消按钮、服务端倒计时与历史终态 | 本地已实现并验证；尚未部署 | 是，涉及安全 UX 与服务端权威状态 |
| #129 | 完成 ADR-017 竞态/E2E/smoke、迁移回滚、文档与运维准入 | 2026-08-19 本地准入实现与证据已完成，待 PR 人工审核；本轮未部署 Staging/Production | 是，需人工审核完整准入证据 |
| #136 | 为 OCI 邮件 provider 增加选择器与真实发信配置门禁 | 已实现并在受控单封中验证；合并与 Issue 验收待 PR | 是，涉及真实发信门禁 |
| #137 | 在现有邮件抽象下接入 OCI HTTPS 提交、Instance Principal 与可追溯标识 | 已实现并完成一次受控 OCI 提交；合并与 Issue 验收待 PR | 是，涉及真实发信与数据模型 |
| #138 | 区分 OCI accepted、transient、permanent、suppressed 与 unknown 结果 | fake 异常测试及受控成功路径通过；合并与 Issue 验收待 PR | 是，涉及重试和误发风险 |
| #139 | 按 OCI 实际配额进行 provider 节流与积压观测 | [本机 PG16 验收](testing/local-oci-pacing-2026-11-19.md)通过跨租户双 worker、连接重建和 50 ms 全局预约延期核对。按 ADR-019 修订保持开放 | 是，运维待核实 compartment 有效分钟、每日、单封额度及成本 |
| #140 | 建立 fake OCI client 契约测试与安全异常回归 | 合成 fake 契约及安全回归已实现；独立 allowlist 条款由 ADR-019 的收件快照规则取代，合并与验收待 PR | 是，涉及 tenant/邮件目标地址异常 |
| #144 | 确认 Staging 发件域、DNS、人员邮箱测试数据、配额与启用前提 | 发件域、DKIM、sender、SPF、DMARC 和受控测试数据已核查并完成单封；有效 compartment quota 留在 #139 跟踪 | 是，下一真实窗口仍须单独批准 |
| #146 | 设计 OCI 异步回执同步为产品级投递状态的方案 | P3 可选后续；不阻塞 #85 首次真实 provider | 是，涉及 tenant scope、PII 与 schema |
| #149 | 仅在平台管理员界面显示发信模式，并规划整租户删除与恢复 | 模式展示已实现；ADR-023 Accepted，实施拆分为 #157、#160–#166 | 是，涉及租户数据删除与恢复 |
| #150 | 将人员动作码改为 `E` / `X` 单字符前缀并同步扫码资产 | ADR-022 Accepted；旧码直接失效且图片同步更换 | 是，涉及动作码/API 契约 |
| #151 | 调整扫码通知邮件文本格式 | 当时采用日文 v2 固定模板，后续新任务见 #326 | 是，涉及邮件内容 |
| #155 | 在客户端提供可打开的 HTML 使用手册 | 本地已实现；静态页面、入口、文档同步及前端测试已验证 | 否，仅展示现有操作说明 |
| #157 | 增加租户删除生命周期字段与安全迁移 | ADR-023 实施子项；实时状态见 GitHub | 是，涉及 schema 与迁移 |
| #158 | 增加租户删除后的认证与业务访问门禁 | 已关闭为 not planned；删除期间沿用 `suspended` 语义 | 是，原范围涉及权限与租户隔离 |
| #159 | 删除租户时安全终止待发送邮件 | 已关闭为 not planned；复用现有暂停订阅发信门禁 | 是，原范围涉及误发与不可变历史 |
| #160 | 平台删除 API 重新验密并启动 Production 恢复期 | ADR-023 实施子项；实时状态见 GitHub | 是，涉及最高权限与数据状态 |
| #161 | 实现 Production 租户恢复 API 与到期拒绝 | ADR-023 实施子项；实时状态见 GitHub | 是，涉及恢复授权与期限 |
| #162 | 实现 Production 当前对象非 PII 墓碑清理事务 | 本地已实现并验证；待后续集成与部署 | 是，ADR-023 Accepted，涉及 PII 与历史关系 |
| #163 | 增加 Production 到期清理调度、重试与告警 | 本地已实现并验证；生产开关与告警路由待人工审核 | 是，涉及自动清理 |
| #164 | 实现 Staging 整租户立即受控清理 | 本地已实现并验证；环境开关默认关闭，启用待人工审核 | 是，涉及不可恢复的数据删除 |
| #165 | 在平台控制台增加租户删除与恢复界面 | 本地已实现并验证；确认文案待人工审核 | 是，涉及高影响操作确认 |
| #166 | 完成整租户删除恢复集成验收与运维文档 | 本地跨模块与回滚验收通过；环境放行及生产告警路由待人工审核 | 是，涉及发布门禁与数据安全 |
| #169 | 限制客户端扫码历史每页显示条数，并增加状态与日期过滤 | 本地已实现；每页 25 条、服务端筛选与游标翻页已验证，待后续发布 | 否，复用现有分页与过滤 API |
| #190 | 补充扫码工作台两种 CSV 的空结果与失败重试反馈 | 工作台显示下载、空结果与失败状态；实时状态见 GitHub | 否，复用现有导出契约 |
| [#245](https://github.com/omajilmanbo/poolduck-mail/issues/245) | 让扫码工作台两种 CSV 跟随当前历史筛选 | D09 A 已批准，实施状态见 GitHub | 已确认 |
| #171 | 对扫码、邮件和回执记录家族实施 Production 一年到期销毁 | 本地实现；日常清理默认关闭，生产启用和合成数据库验收待审核 | 是，涉及不可逆业务历史销毁 |
| #172 | 对租户业务审计与平台审计实施 Production 一年到期销毁 | 本地实现；日常清理默认关闭，生产启用和合成数据库验收待审核 | 是，涉及不可逆审计销毁 |
| #173 | 将记录销毁接入租户删除窗口冻结、恢复和终结清理 | 本地实现；生产终结清理开关与合成数据库验收待审核 | 是，涉及整租户数据生命周期 |
| #174 | 为平台管理员提供独立的平台审计查询 API | 本地实现；平台鉴权与白名单测试通过，发布待验收 | 是，涉及平台授权与审计可见范围 |
| #175 | 在平台控制台新增平台审计页面 | 本地实现；筛选分页与空状态测试通过，发布待验收 | 是，涉及平台审计展示 |
| [#181](https://github.com/omajilmanbo/poolduck-mail/issues/181) | 在授权扫码历史中提示去重窗口外的连续同动作异常 | ADR-008 §3 | 现行规则已确认 |
| [#182](https://github.com/omajilmanbo/poolduck-mail/issues/182) | 为管理员追加错扫修正与漏扫补录，保留原始记录并提供受控 API | Accepted ADR-027，[接口 PR #281](https://github.com/omajilmanbo/poolduck-mail/pull/281) | 评审、合并状态见 PR |
| [#183](https://github.com/omajilmanbo/poolduck-mail/issues/183) | 在授权历史中展示修正依据、有效动作并提供管理员操作入口 | 依赖 #182 的契约，[联验记录](testing/business-requirements-matrix.md#S09) | 合成浏览器联验通过 |
| #195 | 修复本地跨端口平台控制台读取邮件模式与环境失败 | 本地实现；实时状态见 GitHub | 否，沿用现有只读接口与权限 |
| #231 | 修复租户登录页首次加载时已输入的租户码被清空 | 实时状态见 GitHub | 否 |
| [#205](https://github.com/omajilmanbo/poolduck-mail/issues/205) | 操作记录 CSV 沿用当前表单筛选，按所选操作者精确导出 | D11 已选 A。实时状态见 GitHub | 选择已确认 |
| [#240](https://github.com/omajilmanbo/poolduck-mail/issues/240) | 租户操作记录默认显示最近七天，可按中文操作类型、结果和本租户可见账号筛选 | 实时状态见 GitHub | 否 |

后续所有产品能力、用户体验和业务流程改进 Issue 均追加到本节。

## 3. 当前运维与工程补强

| Issue | 分类 | 摘要 | 阶段备注 | 人工确认 |
|---|---|---|---|---|
| [#199](https://github.com/omajilmanbo/poolduck-mail/issues/199) | 工程改进 | 按界面就绪状态同步退出重登和人员编辑的浏览器验收 | 实时状态见 GitHub | 否 |
| [#201](https://github.com/omajilmanbo/poolduck-mail/issues/201) | 产品缺陷 | 防止人员详情回填覆盖姓名和邮箱草稿，支持读取失败后重试 | 合成数据已复现，实时状态见 GitHub | 是，修复须审查人员资料交互 |
| [#247](https://github.com/omajilmanbo/poolduck-mail/issues/247) | 缺陷 | 首次改密后立即撤销该租户经理所有设备的旧 access/refresh 会话 | D33 A 已批准 [ADR-013 第 9 节](decisions/ADR-013-platform-admin-control-plane-and-manual-tenant-provisioning.md)；本机合成双会话、并发、隔离及回滚验收通过，关键代码待 PR 复审，Staging 由 #225 统一部署 | 是，认证与并发边界已确认 |
| [#219](https://github.com/omajilmanbo/poolduck-mail/issues/219) | 缺陷 | 用 PostgreSQL 时间显示新扫码和历史记录的可取消窗口 | 实时状态见 GitHub | 否，沿用 ADR-017 |
| #38 | 运维 | [PostgreSQL 备份与恢复策略](backup-restore.md) | 已明确 Staging 删除前加密副本按原期限隔离、恢复前逐项清理并复查；实施及季度演练另立工作项 | 是，设计已选定；ADR-014 已采纳，实施另批 |
| [#204](https://github.com/omajilmanbo/poolduck-mail/issues/204) | 缺陷 | 租户审计列表可按当前查询条件前后翻页，提交新条件回到首页 | 复用 #78 的租户查询游标，每页最多 25 条；实时状态见 GitHub | 否 |
| [#236](https://github.com/omajilmanbo/poolduck-mail/issues/236) | 工程改进 | 关键 E2E 在启动已构建的前端后执行，验证审计页首访和 CSV 原始字节 | [本机复现步骤](development.md#关键-e2e-本机复现)，实时状态见 GitHub | 否 |
| #39 | 运维 | 日志、监控与告警策略 | 策略文档已完成并关闭；集中采集与真实告警仍待独立实施 | 是 |
| [#248](https://github.com/omajilmanbo/poolduck-mail/issues/248) | 缺陷 | 首次开通及地点调额与成功审计原子提交，已提交的开通可同键恢复 | 实时状态见 GitHub | 是，关键事务交负责人审阅 |
| [#207](https://github.com/omajilmanbo/poolduck-mail/issues/207) | 缺陷 | 按安全请求标识追溯平台租户开通的已确认回滚 | 实时状态见 GitHub，排查步骤见运维手册 §3.1 | 是，平台审计变更需独立人工审查 |
| #225 | 工程改进 | Node.js 主版本与 Staging 工件晋级 | 24 与 22 均通过复验；Node 24 实施候选的[CI、双镜像复载及 mock 回执](testing/issue-225-node-runtime-2026-11-20.md)已记录，实际 Staging 验收待发布窗口 | 负责人于 2026-11-24 批准 D20 A，采用 Node 24。[ADR-030](decisions/ADR-030-node-runtime-major.md) |
| #227 | 运维 | 从 Backend 完成响应核对 API 5xx 比率和 p95 连续超时 | 已以本机合成请求验证单进程聚合日志及开关 | 目标环境采集、通知和恢复另行确认 |
| #170 | 工程改进 | 为 ADR-024 的一年记录销毁建立到期索引、外键矩阵和安全迁移 | 本地实现；合成数据库迁移验收待审核 | 是，涉及数据迁移 |
| #176 | 运维 | 完成 ADR-024 的销毁发布验收、告警与文档对齐 | 文档、计数工具与合成验收矩阵本地准备；PostgreSQL 端到端验收待执行 | 是，生产启用须人工审核 |
| #116 | 运维 | Staging 单机扫码容量与低成本监控 | 9 月 24 日 mock/success 实测 20 并发、19.211 次有效扫码/秒；[九项验收复核](testing/staging-capacity-result-2026-09-24.md)记录历史 I/O、负载机余量和次要瓶颈归因缺口，TSV 窗口汇总已用合成样本验证 | 是，provider-failure 及补测窗口、容量告警接收人/值班和新增费用待批准 |
| #141 | 基础设施 | 为 Staging Compute 配置最小范围的 Instance Principal 发信权限 | 仓库已复核最小授权声明；历史预检已验证容器身份，#145 受控单封已验证当次正向 SubmitEmail；非目标身份和 sender 的拒绝效果待验证，凭据边界仅完成相关源码复核。保持开放。见 [准入清单第 2 节](oci-mail-staging-readiness.md) | 是，后续真实发信窗口独立批准 |
| #142 | 运维 | 建立 OCI Email Domain 投递日志、指标、告警和人工对账路径 | 90 天日志、九条告警与订阅已应用，合成告警已送达，受控单封出现 accept/relay；合并与验收待 PR | 是，日志与告警责任已确认 |
| #143 | 工程改进 | 对齐 OCI provider 的环境、部署、运维和测试文档 | 执行卡及详细参考已人工审阅，单封与回滚验证完成；本地修订待 PR | 是，后续真实窗口另批 |
| #145 | 运维 | 在受控窗口启用 Staging OCI 发信并验证单封与回滚 | 2026-10-16 单封获 OCI accept/relay 且收件确认，已回滚 mock；原小批量范围拆至 #153 | 是，已批准单封窗口；后续窗口另批 |
| #215 | 缺陷 | 续期 local、Staging 和平台的可发送合成订阅，避免跨年后 CI 和部署冒烟失效 | 补跨年、旧行续期和重复执行回归；实时状态见 GitHub | 否，目标环境部署仍走原审批 |
| #152 | 运维 | 用合成数据与 mock/fake provider 执行短时高并发扫码和邮件队列测试 | 待批准测试参数；真实 OCI 压测不在默认范围 | 是，需批准窗口和停止阈值 |
| #153 | 运维 | 在新批准窗口进行有限的小批量 Staging OCI 真实发信与回滚验收 | [本机逐封对账与回退演练](testing/local-mail-batch-reconciliation-2026-11-19.md)已完成；Staging 批次四条 AC 待当次窗口留证 | 是，须再次批准真实发信窗口和收件数据 |
| #217 | 缺陷 | 在扫码历史、邮件任务查询和工作台中区分配额拒绝、发信认证拒绝和停止投递 | #85 的隔离验收复现配额与发信认证拒绝；独立审查及实时状态见 GitHub | 否，沿用 ADR-019 的分类与现有重试规则 |
| [#192](https://github.com/omajilmanbo/poolduck-mail/issues/192) | 缺陷 | 用 CLI 输出的 `request_id` 精确定位四种平台账号操作的成功审计 | 本地实现并验证，待 PR 人工审查 | 是，按已接受的 ADR-013 和现有审查流程 |
| #211 | 运维 | 在迁移、恢复和 seed 后离线核对人员与地点租户、公码唯一、删除状态及成功历史关联 | PostgreSQL 合成验证及运行入口见[离线完整性检查](operation.md#offline-integrity) | 是，数据工具需独立人工审查 |
| [#213](https://github.com/omajilmanbo/poolduck-mail/issues/213) | 工程改进 / 运维 | 按 ADR-005 实现可重跑的人工 Staging 部署脚本并保留分步恢复手册 | 实现和本机隔离验收；真实发布另批窗口 | 是 |
| #86 | 基础设施 | Staging 域名、TLS 与访问控制 | ADR-012 Accepted；总体跟踪，Caddy/Let's Encrypt 实施见 #107 | 是 |
| #107 | 基础设施 | 按 ADR-012 为 Staging 接入 Caddy、Let's Encrypt、HTTPS 路由与证书续期 | 已完成并部署；80/443 公网入口于 2026-07-29 人工批准 | 是，ADR-012 与公网入口已确认 |
| #187 | 工程改进 | 稳定地点创建后重新启用的前端 CI 回归用例 | 实时状态见 GitHub | 否 |
| #209 | 缺陷 | 为平台地点调额的版本冲突和低于用量拒绝补齐请求关联审计 | 本地 PostgreSQL 已对账两类拒绝、成功及审计拒写；待独立人工审查 | 是，涉及平台审计 |

## 4. 已完成的 MVP 基线里程碑

本节只保留阶段成果索引，不作为 Issue 当前状态依据。

| Issue | 阶段成果 |
|---|---|
| #17 | MVP 技术栈 ADR 定版与文档对齐 |
| #18 / #19 / #20 | Frontend、Backend 工程骨架与 CI 基线 |
| #31 | 阶段成果与文档一致性审查 |
| #35 / #36 | 三环境基础设施设计与 Local Docker Compose |
| #37 / #48 | Staging 部署设计与 OCI Always Free Terraform 基线 |
| #41 / #43 | Issue 人工前提模板与基础设施参数台账 |
| #21 | Prisma 数据库迁移与初始模型 |
| #22 / #33 | 租户登录、认证与 tenant context |
| #23 | 订阅状态检查与扫码/发送门禁 |
| #24 | location 与人员映射只读 API |
| #25 | 扫码事件与固定邮件任务生成 API |
| #26 | mock/sandbox provider 与手动发送触发 API |
| #55 | 本地 seed 与 API smoke |
| #56 | MVP 登录与扫码工作台 |
| #60 | Frontend、Backend、PostgreSQL 本地容器组 |
| #57 | GUI 黑盒与 E2E smoke |
| #58 | Staging 部署、seed 与环境 smoke |

## 5. 实施依赖摘要

- 数据模型、认证与 tenant context 是订阅门禁、location 映射、扫码和邮件任务的前置。
- 订阅门禁和 location/person mapping 是扫码邮件任务生成的前置。
- 本地 seed、API smoke、GUI 与容器基线共同构成 Staging 验证前置。
- Staging 扩大测试范围前仍需备份恢复、集中监控告警、域名、TLS 与访问控制。
- 真实邮件 provider、Production 发布和自动化部署必须使用独立 Issue，并经过人工确认。

## 6. 历史编号说明

ADR-004 的 Follow-up 保留了 ADR 编写时的旧编号映射。后续实际拆分为 #20 CI、#21 数据库迁移、#26 sandbox mail provider、#33 认证与租户上下文。当前 Scope 始终以 GitHub Issue 为准。

## 7. 缺陷

| Issue | 摘要 | 阶段备注 | 人工确认 |
|---|---|---|---|
| [#315](https://github.com/omajilmanbo/poolduck-mail/issues/315) | 修复用户与运维手册章末返回操作，使页面和键盘焦点回到手册开头 | 实时状态见 GitHub | 否 |
| [#303](https://github.com/omajilmanbo/poolduck-mail/issues/303) | 统一人员与地点删除和到期清理的 UTC 时钟，修正非 UTC 会话下的 14 天恢复期偏移 | ADR-011、#104 的修正，实时状态见 GitHub | 涉及终结清理，须经 D14 复核 |
| [#293](https://github.com/omajilmanbo/poolduck-mail/issues/293) | 撤销普通群发单独用途登记条件，统一选人、预览、确认与领取的资格判断，保留明确退订 | [ADR-034](decisions/ADR-034-bulk-recipient-eligibility.md)，实施状态见 GitHub | 是，产品决定已确认，实现须经 D14 审查 |
| [#222](https://github.com/omajilmanbo/poolduck-mail/issues/222) | 在工作台的订阅过期或暂停提示中补充联系管理员的指引 | 实时状态见 GitHub | 合并须经独立审查 |
| [#246](https://github.com/omajilmanbo/poolduck-mail/issues/246) | 让操作员仅能查看扫码所需的订阅信息 | 实时状态见 GitHub | D19 A 已批准，授权响应须经独立审查 |
| [#224](https://github.com/omajilmanbo/poolduck-mail/issues/224) | 在数据库最终更新时核对地点与人员的 14 天恢复期限 | ADR-011、#104 的修正，实时状态见 GitHub | 合并须经独立审查 |
