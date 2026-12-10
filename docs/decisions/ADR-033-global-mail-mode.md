# ADR-033：扫码、群发与重试共用全局发信模式

- 状态：Accepted
- 日期：2026-12-10
- 相关 Issue：[#285](https://github.com/omajilmanbo/poolduck-mail/issues/285)

## Context

ADR-032 允许指定账号在扫码走 mock 时将群发提交 OCI。负责人撤销了按账号分配通道的设计，要求业务操作和平台控制台看到同一项有效配置。两条既有虚构人员映射沿用普通业务选人规则。

## Decision

全服务只用 `MAIL_PROVIDER` 和 `REAL_MAIL_SEND_ENABLED` 选择模式。默认组合为 `mock/false`。已支持的 Staging 实发组合为 `oci_email_delivery_https/true`。配置失配时后端拒绝启动。经理和 operator 均按相同模式处理所有符合业务权限的新请求。账号、地点、请求字段和界面均不能选通道。平台控制台沿用服务端有效配置。群发保留普通确认、历史及地点授权规则。[ADR-003](ADR-003-tenant-context-and-subscription-gating.md) · [ADR-031](ADR-031-location-bulk-notice.md)

扫码使用任务中冻结的单 To 和 #151 进退室模板原文。群发按本人确认的收件与内容快照分组，每组一次 Bcc。最终 SDK 信封及邮件内容必须逐项符合该次快照。D45 B 撤销先前的两地址限制、测试标题标记和测试专用大小配置，扫码、群发及重试均适用。保留去重、按租户地址退订及原有组容量。普通群发资格按随后批准的 ADR-034 执行。[ADR-034](ADR-034-bulk-recipient-eligibility.md) · [ADR-019](ADR-019-oci-email-delivery-provider.md) · [ADR-031](ADR-031-location-bulk-notice.md)

## Alternatives considered

按账号配置通道会让工作台与控制台显示不同的投递语义。让客户端回传模式会给同一业务确认引入第二个选择来源。两者均已撤回。

## Consequences

切换影响所有后续新任务；需同时核查扫码、群发和重试。已确认任务持久化模式，预览在模式变化后需要重新生成。发送历史保留已有结果。每组的受理、抑制和未知按同一尝试对账。

## Migration impact

此次全局模式迁移保留旧批次、尝试、退订及历史用途许可记录，清除专用授权标识，停止遗留专用队列中尚未领取的组。已有调用权的组保留原尝试。旧扫码任务无模式快照时禁止领取实发，已记录 OCI 尝试的历史任务也禁止交 mock 补发。新版扫码任务的领取有数据库版本保护，旧 worker 无法取得调用权。

## Security impact

收件范围来自业务授权与人员映射，群发另外复核确认的名单、原地址和该租户的退订。最终序列化时出现额外或被替换的地址、标题或正文，整次拒绝。日志和公开回执只使用汇总及安全标识。

## Operational impact

切换及回退前盘点队列与在途尝试。D45 B 沿用已有历史快照与终态，先前被出站策略拒绝的任务或停止的批次保持原记录。共享验收只读查看健康、控制台模式和队列，现场发送由负责人自行确认。[Staging 手册](../staging-manual.md#310-全局发信模式切换与回退)

## Follow-up

#285 跟踪全局模式、数据库升级及回退的离线验收。共享环境的配置与部署回执由原运维工作项记录。
