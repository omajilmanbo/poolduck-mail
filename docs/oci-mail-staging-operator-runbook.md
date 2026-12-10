# OCI Staging 真实邮件执行卡

当前全局版的切换和回退按 [Staging 手册 §3.10](staging-manual.md#310-全局发信模式切换与回退)。A 段用于只读盘点，B 段保存旧版单封执行记录。全局模式下，新任务在创建时固化通道。

## A. 不发信的工程预检

| 检查 | 通过条件 | 不通过时 |
|---|---|---|
| 版本与容器 | 目标 commit 已记录；Backend healthy；已核对实际生效配置为 mock/false | 停止，不切换 |
| 代码与数据 | #136–#140 测试通过；迁移已审核；当次数据库备份可读取；待发任务及 Staging 人员地址范围已由操作者核查 | 停止，修复并重查；不在记录中列出邮箱 |
| 发件身份 | 预定 region 的 Email Domain、DKIM、approved sender 为 ACTIVE；SPF 唯一，DKIM CNAME 与 DMARC 可解析 | 停止，不更换发件身份绕过问题 |
| IAM | Dynamic Group 仅匹配目标 VM；policy 仅覆盖预定 sender/domain/compartment；容器能取得 Instance Principal；无宽泛邮件管理权限 | 停止，不临时授予 `manage email-family` |
| 配额 | 已核实该 compartment 的有效分钟、每日及单封大小限制；应用 20 次/秒只是阶段性上限 | 有效配额未知则不宣称容量准入通过 |
| 观测 | 两类 OCI 邮件日志、9 条告警、Notifications 订阅及应用指标心跳可用；告警接收人可值守 | 停止，恢复告警链路 |
| 人工决策 | 用途、测试数据、回滚操作者和停止条件已确认 | 停止，向用户取得决定 |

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
       count(*) FILTER (WHERE g.status IN ('queued','oci_queued','global_oci_queued') AND g.scheduled_at > (now() AT TIME ZONE 'UTC')) AS queued_for_later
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
- **停止条件。** 有历史待发、在途、未闭合或不认识的状态，或查询失败、覆盖不全，均保持 mock 并跳过真实测试。计数满足条件后仍保持 mock，按 [Staging 手册 §3.10](staging-manual.md#310-全局发信模式切换与回退) 核对本次业务收件范围、邮件内容及发件身份。完成安装后由负责人通过正常业务入口确认新任务。

## B. 历史单封验收

旧版曾在 mock 下创建任务并在独占窗口切换后核对单封。升级 ADR-033 后只能由负责人通过正常入口创建当时模式的新任务。历史单封执行步骤见 [417a071 固定版](https://github.com/omajilmanbo/poolduck-mail/blob/417a0711af569145da3edf3a7f1dafd9f393d21a/docs/oci-mail-staging-operator-runbook.md)。[#145 的单封及回滚](testing/staging-oci-mail-single-send-2026-10-16.md) 仅记录 2026-10-16 当次结果。

## C. 停止与回滚

任意误收件、complaint、hard bounce、suppressed、`delivery_unknown`、认证失败、日志缺失、
跨租户或收件快照不符时立即停止；连续 3 次配额拒绝也停止。告警**不会自动停发**。
操作者按 [Staging 部署手册](staging-manual.md) 恢复 `MAIL_PROVIDER=mock`、
`REAL_MAIL_SEND_ENABLED=false` 并重建 Backend，确认健康与实际运行参数。
保留 attempt 和 OCI 日志；`delivery_unknown` 不自动重发，不改写历史终态。

同时核对扫码自动领取、手动重试、群发在途及未来预约。先冻结，再恢复 mock，使用 A 的只读汇总对账。保留未闭合的调用记录。全局发信模式回退时清除被取代的专用配置。群发收件资格版本切换按[部署手册](deployment.md#群发收件资格升级与回退)冻结处理器、核对队列，保留历史登记和明确退订。
