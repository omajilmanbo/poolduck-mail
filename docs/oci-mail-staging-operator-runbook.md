# OCI Staging 真实邮件执行卡

本页是值守时使用的短清单；设计解释、证据格式和排障方法见
[详细准入参考](oci-mail-staging-readiness.md)。**未取得新的真实发信窗口批准前，保持
`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`；不得调用 `SubmitEmail`。**

## A. 不发信的工程预检

| 检查 | 通过条件 | 不通过时 |
|---|---|---|
| 版本与容器 | 目标 commit 已记录；Backend healthy；已核对实际生效配置为 mock/false | 停止，不切换 |
| 代码与数据 | #136–#140 测试通过；迁移已审核；当次数据库备份可读取；待发任务及 Staging 人员地址范围已由操作者核查 | 停止，修复并重查；不在记录中列出邮箱 |
| 发件身份 | 预定 region 的 Email Domain、DKIM、approved sender 为 ACTIVE；SPF 唯一，DKIM CNAME 与 DMARC 可解析 | 停止，不更换发件身份绕过问题 |
| IAM | Dynamic Group 仅匹配目标 VM；policy 仅覆盖预定 sender/domain/compartment；容器能取得 Instance Principal；无宽泛邮件管理权限 | 停止，不临时授予 `manage email-family` |
| 配额 | 已核实该 compartment 的有效分钟、每日及单封大小限制；应用 20 次/秒只是阶段性上限 | 有效配额未知则不宣称容量准入通过 |
| 观测 | 两类 OCI 邮件日志、9 条告警、Notifications 订阅及应用指标心跳可用；告警接收人可值守 | 停止，恢复告警链路 |
| 人工决策 | 用途/投诉责任人、启用与观察窗口、测试数据、回滚操作者和停止阈值已确认 | 停止，向用户取得决定 |

记录每项的时间、结果（通过、未通过或待核）及脱敏证据位置。OCI 控制面与容器状态以当次复核为准。历史身份预检与 #141 验收缺项见 [准入参考第 2 节](oci-mail-staging-readiness.md)。

### 单封窗口的队列盘点（含 #263、#264 的版本）

在创建本次受控任务**之前**，用能覆盖全部租户的只读数据库连接执行以下整段 SQL。[#198 演练](testing/local-mail-batch-reconciliation-2026-11-19.md)覆盖扫码队列；现行版本还须盘点独立群发队列。统计全部日期和租户，包括未来才到期的任务。任务、批次、组和尝试分别计数。

```sql
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

SELECT status, count(*) AS scan_jobs,
       count(*) FILTER (WHERE status = 'queued' AND scheduled_at > (now() AT TIME ZONE 'UTC')) AS queued_for_later
FROM mail_jobs GROUP BY status ORDER BY status;

SELECT count(*) AS batches,
       count(*) FILTER (WHERE bulk_mail_family_safe(tenant_id, id, false)) AS settled_batches
FROM bulk_mail_batches;

SELECT g.status, (b.stopped_at IS NOT NULL) AS batch_stopped, count(*) AS groups,
       count(*) FILTER (WHERE g.status = 'queued' AND g.scheduled_at > (now() AT TIME ZONE 'UTC')) AS queued_for_later
FROM bulk_mail_groups g JOIN bulk_mail_batches b ON (b.tenant_id, b.id) = (g.tenant_id, g.batch_id)
GROUP BY g.status, (b.stopped_at IS NOT NULL) ORDER BY 1, 2;

SELECT status, count(*) AS attempts, count(*) FILTER (WHERE completed_at IS NULL) AS incomplete,
       count(*) FILTER (WHERE status NOT IN ('deferred', 'not_submitted')
                        AND provider_call_closed_at IS NULL) AS missing_call_closure
FROM bulk_mail_attempts GROUP BY status ORDER BY status;

COMMIT;
```

- **扫码。** 历史 `waiting`（含犹豫期）、`queued`（含未来重试和额度延后）、`processing` 任一非零就停止。已结算的 `sent`、`failed`、`canceled` 可保留。对 `delivery_unknown` 核对既有对账结论，结果未明就停止，禁止重发。
- **群发。** 未停止批次的 `queued` 组可能在恢复 mock 后按顺序、到期时间、资格和额度被领取。`processing` 是在途状态，过期领取按 `delivery_unknown` 收尾并停止后续组。批次总数须等于 `settled_batches`，且所有尝试的 `incomplete`、`missing_call_closure` 为 0。这里复用 [#261 的闭合判定](development.md#群发保留与应用回退验收)：已完成的 `deferred`、`not_submitted` 没有 provider 调用；已结算的历史组和尝试可以保留。闭合不证明送达，未对账的 unknown 仍停止。
- **停止条件。** 有历史待发、在途、未闭合或不认识的状态，或查询失败、覆盖不全，均保持 mock 并跳过真实测试。计数满足条件后仍保持 mock，按 B 段核对本次任务身份、标题中的 `[POOLDUCK TEST]` 和最终信封，再决定是否放行。#153 新窗口、发件范围的实际配额和实例发信权限各自核准。

## B. 独立批准后的验证

1. **先确认独占，再盘点。** 取得本次窗口批准后，按 [Staging 部署手册](staging-manual.md) 核对备份和实际配置，所有 Backend 保持 `mock/false`。验证已获准的独占措施：除值守人本次扫码外，不能新增扫码或群发任务；所有实例的自动领取和手动发送都须阻断至核对完成，并在重建 Backend 时继续受控。确认后执行 A，记录基线。无法排除并发建单、发送或提前重试，保持 mock，跳过真实测试。
2. **在 mock 下只建一单。** 用虚构租户、地点、人员和业务内容，经正常扫码一次建立任务。私下记录返回的 `scan_event_id` 和 `mail_job_id`。在同一个新的只读快照内重跑 A，并按这两个标识核对同一条 `mail_jobs` 记录的租户、地点和人员。该任务须为 `waiting`、关联尝试数为 0；全库排除该任务 ID 后，`waiting/queued/processing` 须为 0，群发汇总须与基线一致。任何差异或无法辨认的历史任务均跳过，保留 mock。

   在 psql 私下绑定本次返回的 `mail_job_id`、`scan_event_id`，把下列查询放在 A 的 `COMMIT` 前。三项预期依次为 1、0、0。

   ```sql
   SELECT count(*) FILTER (WHERE id = :'mail_job_id'::uuid AND scan_event_id = :'scan_event_id'::uuid
                            AND status = 'waiting') AS expected_waiting,
          count(*) FILTER (WHERE id <> :'mail_job_id'::uuid
                            AND status IN ('waiting', 'queued', 'processing')) AS other_pending,
          (SELECT count(*) FROM mail_delivery_attempts
           WHERE mail_job_id = :'mail_job_id'::uuid) AS prior_attempts
   FROM mail_jobs;
   ```

3. **核对实际标题和信封。** 在受控界面检查这条任务落库的 `subject` 确实含完整的 `[POOLDUCK TEST]`。标题由租户名和地点名生成，过长会截短。核对同一任务的 `to_email`、最终唯一 To、空 Cc/Bcc 及组地址展开后的全部成员，与本次同意的收件范围逐项匹配。标记缺失、任何成员未知或范围不符，保持 mock 并跳过。公开记录只留计数及核对结论。[ADR-019](decisions/ADR-019-oci-email-delivery-provider.md)
4. **最少投递，逐次对账。** 仅在上述核对完成且能只放行该任务的一次尝试时，才按批准窗口启用 `MAIL_PROVIDER=oci_email_delivery_https` 和 `REAL_MAIL_SEND_ENABLED=true`。先限一封一次调用，达到验证目的即按 C 回滚。任何重试前，先核对前次 attempt、对应的 OCI `OutboundAccepted`、`OutboundRelayed` 及受控收件结果。已接受、已转交或已收到即不重发。只有明确临时拒绝、可证实前次未被接受且仍在批准上限内，才可放行一次重试。日志缺失或前次结果未知，停止并保持或恢复 mock；收件箱暂未见邮件不足以放行重试。后续小批量另按 #153 的批准范围执行。

**当前候选的判定：跳过真实测试。** 在 `fc3868e`，扫码的 10 秒犹豫期结束后，worker 即可自动领取 `waiting`；关闭定时 worker 后，手动发送入口仍可领取到期的 `queued` 重试。现有本机证据未证明共享部署能独占全部入口、只放行已核对的一次尝试并在下一次领取前完成对账。值守人不能靠倒计时抢先检查，也不得通过改写状态触发发送。[ADR-017](decisions/ADR-017-scan-send-cancellation-grace-period.md) · [#198 本机演练](testing/local-mail-batch-reconciliation-2026-11-19.md)

[#145 的 2026-10-16 单封与回滚](testing/staging-oci-mail-single-send-2026-10-16.md) 已记录当次 HTTPS 提交的
正向效果。#141 的非目标身份和非目标 sender 拒绝效果继续跟踪。

## C. 停止与回滚

任意误收件、complaint、hard bounce、suppressed、`delivery_unknown`、认证失败、日志缺失、
跨租户或收件快照不符时立即停止；连续 3 次配额拒绝也停止。告警**不会自动停发**。
操作者按 [Staging 部署手册](staging-manual.md) 恢复 `MAIL_PROVIDER=mock`、
`REAL_MAIL_SEND_ENABLED=false` 并重建 Backend，确认健康与实际运行参数。
保留 attempt 和 OCI 日志；`delivery_unknown` 不自动重发，不改写历史终态。

在 `fc3868e`，Staging 的群发预览、确认和 worker 领取都要求有效配置为 `mock/false`。这是该历史版本的行为。含 ADR-032 入口修正的版本在有效的扫码 OCI 配置下仍开放群发工作区。单封执行卡的独占性需同时核对专用群发通道与在途组，不能以群发入口隐藏为依据。恢复 mock 且 worker 启用后，扫码待发或重试可能到期领取。过期的扫码领取若有调用前的尝试凭据可回队，已调用且结果未知的任务转人工对账。群发按 A 中的分组规则恢复，已停止或已结算组不会重发。重跑 A 的汇总，核对两类队列及群发尝试数，按 B 对账单封尝试。遇到未解释的变化即停止后续验证并保留记录。
