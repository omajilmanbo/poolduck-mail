# Issue #116 Staging 容量测试 Runbook

本 Runbook 只适用于 OCI Staging 的合成数据与 mock/sandbox 邮件链路。结果表示单 VM 上应用、
PostgreSQL、等待队列和 mock provider 的容量，不表示真实邮件供应商投递能力，也不能外推到 Production。

## 1. 已批准边界与待批准窗口

- 目标环境必须为 `APP_ENV=staging`，邮件必须为 `MAIL_PROVIDER=mock` 或已批准的 sandbox。
- 当前单负载机上限为 50 个不同 operator session；这是默认登录 IP 限流 60 次/15 分钟下的安全上限。
- 不修改登录限流、10 秒业务去重、10 秒发送犹豫期、订阅门禁或 tenant/location 授权来取得更高数字。
- 正式运行前仍需人工确认：无人使用 Staging 的时间窗、三个场景的持续时间、停止条件以及
  provider failure 场景的临时环境切换。
- Production、真实邮件 provider、真实收件人和付费监控均不在范围内。

## 2. 工具与合成数据

| 入口 | 作用 | 输出边界 |
|---|---|---|
| `npm run capacity:seed` | 幂等创建专用 active/suspended tenant、50 个 operator 和合成人员 | 只打印数量和公共测试代码，不打印密码或内部 ID |
| `npm run capacity:plan` | 校验负载参数并显示执行计划 | 自动删除密码字段 |
| `npm run capacity:run` | 从 VM 外执行 steady/burst/mixed 负载 | 只输出聚合延迟、状态和吞吐 |
| `npm run capacity:report` | 从测试时间窗聚合 mail job、领取延迟、积压和数据库等待 | 不输出人员、邮箱、动作码、token 或内部资源 ID |
| `deploy/staging/capacity-monitor.sh` | 每 5 秒采样宿主机和容器资源 | TSV，仅含资源数值和容器名 |
| `npm run capacity:io` | 离线汇总 TSV 中负载窗口内各容器的 Block I/O 与网络增量 | JSON，按方向输出字节数、有效覆盖时长及整窗结果 |

容量账号密码必须通过 `CAPACITY_TEST_PASSWORD` 或 `CAPACITY_TEST_PASSWORD_FILE` 注入，长度至少 16；
不得进入 Git、命令输出、报告或 Issue。推荐把随机密码保存于仓库外、权限 `0600` 的临时文件，
在 seed 与外部负载机之间安全传递，测试结束后删除。

默认合成资源：

- active tenant `5A6E116001`，location `5A6E1161`，operator 前缀 `capacity-a-op-`；
- suspended tenant `5A6E116002`，location `5A6E1162`；
- active 人员池默认 4,096，确保同一人员再次出现前跨过 10 秒去重窗口；完整动作码不进入报告。

## 3. 测试场景

1. `steady`：阶梯 `1,5,10,20,40,50`，每个虚拟 operator 每秒最多提交一次有效扫码，每档 5 分钟。
2. `burst`：相同阶梯且不设置 think time，用于找到短时排队与超时拐点；每档建议 30–60 秒。
3. `mixed`：80% 有效扫码、10% unmapped、10% suspended 拒绝；在单独批准的子窗口将
   `MAIL_MOCK_SEND_RESULT` 临时设为 `failure`，验证 retry/积压后恢复 `success`。

每个场景单独记录 run start/end、应用 commit、实际规格、负载机位置和 provider result。
provider failure 与 success 结果不得混入同一容量数字。
负载器对同一合成人员强制至少 10 秒重用间隔；burst 不会通过快速循环人员池绕过业务去重。
每次运行最多预登录 50 个不同 operator，连续场景之间至少等待完整的 15 分钟登录限流窗口，
否则登录 429 属于预期安全门禁而不是容量退化。

## 4. 停止与通过条件

负载器自动停止当前阶梯：最近至少 20、至多 50 个请求中的 timeout/5xx 比率达到 5%。
每档满足以下条件才可继续增加并发：

- API 意外响应率 < 5%，p95 <= 2 秒；
- `claimed_at >= send_not_before`，提前领取数恒为 0；
- mail claim p95 <= 2 秒、p99 <= 5 秒，且稳态结束无持续增长的 waiting/queued/processing 积压；
- 无容器 restart/OOM，PostgreSQL 无持续 lock waiter/未授予锁；
- 主机可用内存不少于 1 GiB，根分区使用率低于 80%，负载机自身未饱和。

任一跨 tenant 读取、真实误发、提前 provider 调用、数据库异常、容器 OOM/restart 或磁盘逼近阈值时，
立即停止全部负载并执行恢复检查。最大可持续并发取“完整稳定时段内全部条件通过”的最高阶梯，
不是瞬时成功峰值。

## 5. 准备与 dry-run

1. 记录 Staging commit、`nproc`、内存、根盘、卷 VPU/GB、Compose 状态和容器 restart count。
2. 创建数据库备份并用 `pg_restore -l` 验证；确认无真实数据和外部测试冲突。
3. 在 backend 容器内执行 seed。密码文件先复制到容器临时路径，seed 后立即删除：

   ```bash
   sudo docker cp /path/outside/repo/capacity-password poolduck-mail-backend:/tmp/capacity-password
   sudo docker compose -f docker-compose.yml -f docker-compose.staging.yml exec -T \
     -e CAPACITY_TEST_PASSWORD_FILE=/tmp/capacity-password backend npm run capacity:seed
   sudo docker compose -f docker-compose.yml -f docker-compose.staging.yml exec -T \
     backend rm -f /tmp/capacity-password
   ```

4. 在 VM 外的负载机先运行计划模式和 1 用户、30 秒 dry-run：

   ```powershell
   cd backend
   npm.cmd run capacity:plan
   $env:CAPACITY_BASE_URL = "https://app.poolducktest.com"
   $env:CAPACITY_TEST_PASSWORD_FILE = "<repo 外密码文件>"
   $env:CAPACITY_STEPS = "1"
   $env:CAPACITY_STEP_SECONDS = "30"
   npm.cmd run capacity:run
   ```

5. dry-run 前后执行 `/health`、`/healthz`、登录、订阅拒绝、tenant/location isolation 和 mock mail smoke。

## 6. 正式采集

每个场景开始前在 VM 上启动 5 秒采样；默认 420 次覆盖约 35 分钟：

```bash
mkdir -p /opt/poolduck-mail/metrics/capacity
chmod 700 /opt/poolduck-mail/metrics/capacity
CAPACITY_MONITOR_SAMPLES=420 deploy/staging/capacity-monitor.sh \
  /opt/poolduck-mail/metrics/capacity/<run-id>-host.tsv
```

负载机同步记录本机 CPU、可用内存与时段（Windows 见 6.2）。若权限不足，在报告填“负载机余量未知”。按场景设置 `CAPACITY_SCENARIO`、`CAPACITY_STEPS`、`CAPACITY_STEP_SECONDS` 后运行
`npm run capacity:run`。保存 JSON 输出时权限设为 `0600`；先人工扫描敏感信息，再决定是否提交聚合摘要。

测试结束后把负载输出中的 `run_started_at/run_finished_at` 传给 backend 容器：

```bash
sudo docker compose -f docker-compose.yml -f docker-compose.staging.yml exec -T \
  -e CAPACITY_RUN_STARTED_AT=<UTC> -e CAPACITY_RUN_FINISHED_AT=<UTC> \
  backend npm run capacity:report
```

### 6.1 离线汇总容器 I/O

在有权读取该 TSV 的机器上，从 `backend/` 运行以下命令。每次只给一个连续的实际负载窗口，采用负载 JSON 的 UTC 起止时间（保留毫秒），分开处理不同场景、暂停与恢复期。

```sh
npm run --silent capacity:io -- "$TSV" "$START_UTC" "$END_UTC" 10
```

末项为允许的最大相邻采样间隔（秒）。默认采集器每轮执行 Docker stats 后睡眠 5 秒，上例取 10 秒容许采集耗时。按实际采集设置选择并在报告保留该参数。工具只对两个时间戳均在窗内的相邻样本求差。容器缺行、超长间隔、方向缺值或未知单位会中断该方向的覆盖。若某个计数比上次可读值低，工具跳过两者之间该容器所有方向的增量，从新基线继续。仅凭容器名和舍入计数无法识别采样间未显现的重建；如果另有 restart/recreate 记录，按实例生命周期分窗。

- 每个 Compose 容器分别输出 `block_read`、`block_write`、`network_rx`、`network_tx`。Docker 的 B/kB/MB 等使用十进制，KiB/MiB 等使用二进制，展示值本身经过舍入。
- `observed_bytes` 是有效采样区间的估算增量，`covered_ms` 是这些区间时长之和。没有有效区间时字节数为 `null`。两端及中间区间全部覆盖时才给出 `window_bytes`，其余填“未知”，保留可用的部分观测。
- TSV 使用每轮执行 Docker stats 前的 UTC 秒级标签。窗口覆盖按标签计算，实际读取计数的时刻受采集耗时影响。根盘使用率来自 `df`，容器 Block I/O 读写字节来自 Docker。卷 IOPS、I/O 延迟和饱和度需独立证据。

### 6.2 Windows 外部负载机采样

在负载机的普通 PowerShell 中粘贴以下命令。末尾的 `3` 表示约每秒采一次，共三次，可直接空载预检。正式窗口获批后，在独立终端提前启动采样，将次数调到足以覆盖该场景，结束时可按 Ctrl+C。

```powershell
@'
import { cpus, freemem } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
function read() {
  const cores = cpus();
  let idle = 0, total = 0;
  for (const { times } of cores) {
    idle += times.idle;
    total += times.user + times.sys + times.idle;
  }
  return { utc: new Date().toISOString(), ms: performance.now(), n: cores.length, idle, total };
}
let prev = read();
for (let i = 0; i < Number(process.argv[2]); i++) {
  await wait(1000);
  const next = read(), total = next.total - prev.total, idle = next.idle - prev.idle;
  const valid = next.utc > prev.utc && next.n > 0 && next.n === prev.n && total > 0 && idle >= 0 && idle <= total;
  const available = freemem();
  console.log(JSON.stringify({ start_utc: prev.utc, end_utc: next.utc,
    elapsed_ms: Math.round(next.ms - prev.ms),
    cpu_busy_pct: valid ? Number((100 * (total - idle) / total).toFixed(1)) : null,
    available_mib: available > 0 ? Math.floor(available / 1048576) : null }));
  prev = next;
}
'@ | node --input-type=module - 3
```

每行只输出整机汇总。Windows 上 CPU 总时间取所有逻辑核的 user、sys、idle 之和，中断时间已计入内核时间。可用内存取区间末的读数（MiB）。要留档，可在命令末尾追加 `| Out-File -Encoding utf8 -FilePath "$env:TEMP\loadgen-run01.jsonl"`，每次使用新的文件名。[Node 24.16.0 的 Windows 计时实现](https://github.com/nodejs/node/blob/v24.16.0/deps/uv/src/win/util.c#L621-L627)

按 API 与队列报告的同一 UTC 窗口，选起止均在窗内的完整行，记录实际覆盖时段、有效样本的 CPU 峰值和最低可用内存。中断时保留已输出的完整行，缺口与 `null` 记为未知。窗内没有有效样本时填“负载机余量未知”。空载预检只证明可以采样，9 月 24 日的负载机余量仍未知。

## 7. 恢复与结果模板

停止负载后恢复 `MAIL_MOCK_SEND_RESULT=success`，只重建 backend；等待 waiting/retry 队列达到终态，
然后重复 health、订阅、隔离和 mail smoke。不得手工把 canceled/delivery_unknown 改回 queued，
也不得为清理结果删除数据库历史。

容量报告使用 [`staging-capacity-result-template.md`](staging-capacity-result-template.md)，至少记录：

- 时间窗、commit、2 OCPU/12 GB/100 GB 与卷性能、Compose/Node/PostgreSQL 版本；
- 场景、数据规模、阶梯、持续时间、负载机位置和自身资源余量；
- 每档请求数、RPS、p50/p95/p99、timeout/5xx、预期 4xx 与意外错误；
- mail job/s、状态分布、claim p50/p95/p99、积压、early claim；
- 主机/容器 CPU、内存、磁盘、网络、block IO、restart/OOM、DB connection/lock waiter；
- 最大可持续并发、首要/次要瓶颈、置信边界、监控建议和后续 Issue。

原始指标默认只保留在 Staging 30 天；不得提交含密码、Cookie、完整邮箱、动作码、正文、数据库连接串、
OCI Secret 或内部对象映射的输出。
