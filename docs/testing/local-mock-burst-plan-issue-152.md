# #152 本地 mock 扫码与邮件队列 burst 计划

状态 **待人工批准**。截至 2026-11-30（JST），实际 OCI Staging 运行 `701569b1648903374681f962cf258fd02465a185`，记录显示前后端为 Node 24.22.3、mock 且真实发送关闭。本文的本地候选是当时已核对的主线 `65ea9733ba807b549be10e51bde4409656753d40`，已包含 #194、#197 和 #244。Staging 仅作发布事实参照。[实际发布记录](business-requirements-matrix.md#O07) · [主线候选](https://github.com/omajilmanbo/poolduck-mail/commit/65ea9733ba807b549be10e51bde4409656753d40) · [Node 24 决策](../decisions/ADR-030-node-runtime-major.md)

批准须在 [#152](https://github.com/omajilmanbo/poolduck-mail/issues/152) 记录操作者、监控与叫停负责人、日期与 JST 起止时间、已验证候选的完整 SHA、本地 Docker 环境、下列参数和剩余验收缺口。临近窗口时复核最新已验证提交，若改用新候选，先按同样的离线检查确认工具与夹具兼容，把新 SHA 纳入审批。实际读写数据库、启动服务、发 HTTP 及施加负载均在批准后执行。变更窗口、目标、并发或停止线须重新批准。全程使用本地合成数据、`MAIL_PROVIDER=mock`、`REAL_MAIL_SEND_ENABLED=false`，预算为零云费用、零真实投递。

## D04 待批准参数

| 窗口内分钟 | 阶段 | 拟批准负载和推进条件 |
|---|---|---|
| 0–25 | 准备与低负载回归 | 核对隔离、seed、备份并验证恢复，执行 API smoke，再跑 1 并发 × 30 秒 |
| 25–45 | steady 对照 | 5、10、20 并发各 120 秒，每用户间隔至少 1,000 ms，分别运行，计划上界约 5/10/20 请求/秒 |
| 45–65 | 短时 burst | 10、20 并发各 30 秒，闭环无 think time，每档单独启动和排空，最大 20 个在途请求 |
| 65–80 | mixed-success 与隔离探针 | 10 并发 × 60 秒，1,000 ms 间隔，约 10 请求/秒，目标 80% 有效、10% unmapped、10% suspended。隔离探针使用独立子窗口 |
| 80–100 | mock failure 与重启恢复 | 1 并发 × 5 秒，1,000 ms 间隔，至多 5 次请求。观察首次通用失败后停负载，重建后端恢复 mock success，观察计划重试。受控重启仅在此子窗口 |
| 100–120 | 低负载回归与撤销 | 重跑同一 smoke 和 1 并发 × 30 秒阶段，排空并导出脱敏结果，停止专用服务 |

推荐窗口 2 小时，含准备、采样、降温和撤销。时间不足时跳过剩余档位并记录缺测。每档开始前 backlog 必须为 0，采样正常，上一档达到推进条件。每 15 分钟滚动窗口最多 50 次登录尝试，包含重跑与人工探针；接近预算则等待，登录 429 时停止当前档并检查计数。请求超时 5 秒，人员复用至少 10.5 秒。闭环 burst 的到达率随响应时间变化，审批口径为并发/时长上限和每 5 秒 **500 个数据库新 job** 的采样停止线。报告另列实际完成 RPS、每秒入队及处理速率。若审批要求硬性开放环 RPS 上限或逐秒 HTTP 到达证明，需先补负载器或入口采集。

## 批准后的本地环境准备

使用独占的本地 Linux Docker 引擎与独立候选 checkout。确认 Docker context 的端点属于本机、无共享工作负载，准备 PostgreSQL 16、候选 Dockerfile 固定的 Node 24 基础镜像及构建依赖。记录实际镜像 ID、Node/工具版本、CPU/内存/磁盘和 Docker 资源限制。使用下面的独立 Compose 配置，确保出口隔离、零发布端口、零外部挂载凭据。负载容器与后端共享网络命名空间并单独计量 CPU 和内存。镜像构建可在批准的本地准备期完成，运行期保持隔离。

在候选 checkout 根目录的专用 Bash 会话中执行。`TEST_CONTEXT` 必须预先设为审核通过的本地 Docker context。`APPROVED_CANDIDATE_SHA` 从 D04 批准记录复制，完整匹配独立 checkout 后再使用下列命令。以下生成的密码和签名仅用于本次本地实例。

```bash
: "${APPROVED_CANDIDATE_SHA:?copy the approved full candidate SHA from D04}"
[[ "$APPROVED_CANDIDATE_SHA" =~ ^[0-9a-f]{40}$ ]] || exit 1
test "$(git rev-parse HEAD)" = "$APPROVED_CANDIDATE_SHA" || exit 1
test -z "$(git status --porcelain)" || exit 1
umask 077
export RUN_DIR="$(mktemp -d)"
export RUN_ID="issue152-$(date -u +%Y%m%d%H%M%S)"
export CAPACITY_DB_PASSWORD="$(openssl rand -hex 24)"
export CAPACITY_JWT_SECRET="$(openssl rand -hex 32)"
export CAPACITY_DB_NAME=capacity152
export BURST_MOCK_RESULT=success
openssl rand -hex 24 > "$RUN_DIR/capacity-password"
C=(docker --context "${TEST_CONTEXT:?choose the approved local context}" compose
   --project-directory "$PWD" --env-file /dev/null -f "$RUN_DIR/compose.yaml" -p "$RUN_ID")
```

将以下配置保存为 `$RUN_DIR/compose.yaml`。启动前用 `"${C[@]}" config --quiet` 检查，使用 `config --no-interpolate` 核对拓扑，避免输出展开后的凭据。确认项目名和 volume 全新。[仓库 Compose](../../docker-compose.yml) 有固定容器名和端口映射，隔离运行使用下列配置。

```yaml
services:
  postgres:
    image: postgres:16
    environment:
      POSTGRES_USER: capacity152
      POSTGRES_DB: capacity152
      POSTGRES_PASSWORD: ${CAPACITY_DB_PASSWORD:?required}
    volumes:
      - db:/var/lib/postgresql/data
    healthcheck:
      test: [CMD, pg_isready, -U, capacity152, -d, capacity152]
      interval: 2s
      timeout: 2s
      retries: 20
  backend:
    build: ./backend
    image: poolduck-issue152:${RUN_ID:?required}
    environment:
      APP_ENV: local
      APP_PORT: '3001'
      API_BASE_URL: http://127.0.0.1:3001
      DATABASE_URL: postgresql://capacity152:${CAPACITY_DB_PASSWORD:?required}@postgres:5432/${CAPACITY_DB_NAME:?required}
      JWT_SECRET: ${CAPACITY_JWT_SECRET:?required}
      TENANT_CONTEXT_ENFORCED: 'true'
      MAIL_PROVIDER: mock
      REAL_MAIL_SEND_ENABLED: 'false'
      MAIL_JOB_PROCESSOR_ENABLED: 'true'
      MAIL_MOCK_SEND_RESULT: ${BURST_MOCK_RESULT:-success}
      OCI_MAIL_APP_ALERTS_ENABLED: 'false'
      RECORD_RETENTION_PROCESSOR_ENABLED: 'false'
      CAPACITY_TEST_PASSWORD_FILE: /run/secrets/capacity_password
    secrets: [capacity_password]
    depends_on:
      postgres:
        condition: service_healthy
    healthcheck:
      test: [CMD, node, -e, "fetch('http://127.0.0.1:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 5s
      timeout: 3s
      retries: 24
  loadgen:
    image: poolduck-issue152:${RUN_ID:?required}
    pull_policy: never
    network_mode: service:backend
    command: [sleep, infinity]
    environment:
      APP_ENV: local
      MAIL_PROVIDER: mock
      REAL_MAIL_SEND_ENABLED: 'false'
      DATABASE_URL: postgresql://capacity152:${CAPACITY_DB_PASSWORD:?required}@postgres:5432/capacity152
    secrets: [capacity_password]
volumes:
  db:
secrets:
  capacity_password:
    file: ${RUN_DIR:?required}/capacity-password
networks:
  default:
    internal: true
```

1. 运行 `"${C[@]}" up -d --build --wait backend`，再运行 `"${C[@]}" up -d loadgen`。检查运行容器的非敏感环境键、网络归属、无端口发布与健康状态。确认后端只连接本项目的 `postgres`。检查两个应用工具容器的 `node --version` 和镜像 ID。样本来自 [容量 seed](../../backend/scripts/staging-capacity-seed.mjs) 与 [本地 seed](../../backend/scripts/local-seed.mjs)。

   [#244](https://github.com/omajilmanbo/poolduck-mail/pull/244) 的私有输入适用于 Staging 的 `staging:seed` 和 `smoke:api -- --staging`。Staging 首次播种使用六个分角色私有输入，常规冒烟只消费 `active.operator`。本计划的 `capacity:seed` 用本次专用的临时容量密码文件，`local:seed` 与普通 `smoke:api` 使用 Local 合成夹具。普通冒烟的默认夹具仅用于 loopback API，本地 seed 仅允许本地/测试数据库。执行时核对 `APP_ENV=local`、`API_BASE_URL=http://127.0.0.1:3001` 和本 Compose 的 `postgres`，不加载、传递或复制 Staging 私有夹具文件。[Staging 的私有输入约定](../staging-manual.md)

   ```bash
   "${C[@]}" exec -T -e CAPACITY_OPERATOR_COUNT=50 -e CAPACITY_PERSON_COUNT=4096 backend npm run capacity:seed
   "${C[@]}" exec -T backend npm run local:seed
   "${C[@]}" exec -T postgres pg_dump -U capacity152 -Fc capacity152 > "$RUN_DIR/preload.dump"
   "${C[@]}" exec -T postgres pg_restore -l < "$RUN_DIR/preload.dump" > /dev/null
   "${C[@]}" exec -T postgres createdb -U capacity152 capacity152_restore
   "${C[@]}" exec -T postgres pg_restore -U capacity152 --exit-on-error -d capacity152_restore < "$RUN_DIR/preload.dump"
   ```

2. 每条命令须成功。对照主库与恢复库的 tenant、location、person、scan event、mail job 行数和迁移版本。保留 dump 与已验证的恢复库直至回归结束。测试前核对容量样本为 active 50 operators、4,096 persons、1 location；suspended 1 operator、100 persons、1 location。核对邮箱均属于 `example.local`，记录计数。额外的 local seed 含第二个可发信 tenant、独立地点和收件人、未分配给其 operator 的地点，以及 suspended 探针账号。基准期内只允许本计划操作，涉及同一个人时保留至少 10.5 秒冷却。生成的 `E`/`X` 动作符合 ADR-022，负载器逐池切换动作；低负载单档可能只覆盖 `E`，另用探针覆盖 `X`。
3. 先完成下文的第二会话无 HTTP 核验。随后执行 `"${C[@]}" exec -T backend npm run smoke:api`，确认登录、历史、取消后无 attempt、重扫后 `sent`，并记录空队列起点。用两个 active tenant 的不同 operator session 分别向各自授权地点发请求，交叉提交对方地点和未分配地点（均为 `404 LOCATION_NOT_FOUND`），无 session 预期 401。同一授权地点提交其他 tenant 的合法人员码，预期 `404 SCAN_CODE_NOT_MAPPED`。混合档的 suspended 请求预期 `403 SUBSCRIPTION_NOT_SENDABLE`。可用 [API 契约](../api.md) 及 [现有 smoke 请求](../../backend/scripts/api-smoke-test.mjs) 编写该子窗口的命令，只记录断言计数。当前 `person_code` 全局唯一，使用独立映射、目标互换和错误地点测试隔离。

## 第二会话监控与停机核验

在同一台本机打开独立 Bash 会话。操作者只提供 `TEST_CONTEXT` 和 `RUN_ID` 两个值。值守人用自己的本地 Docker 权限执行以下命令。容器 ID 在每次操作前按项目和服务标签重新查询，候选同时包含运行中和已停止的容器。找不到或多于一个便停止核验并通知操作者。

```bash
# 在第二会话将两个占位符替换为本次值
TEST_CONTEXT='<已批准的本地 Docker context>'
RUN_ID='<本次 issue152-YYYYMMDDhhmmss>'
endpoint=$(docker context inspect "$TEST_CONTEXT" --format '{{.Endpoints.docker.Host}}') || exit 1
[[ "$endpoint" == unix:///* && "$RUN_ID" =~ ^issue152-[0-9]{14}$ ]] || exit 1
D=(docker --context "$TEST_CONTEXT")

container_id() {
  local service="$1" id
  case "$service" in postgres|backend|loadgen) ;; *) return 2 ;; esac
  id=$("${D[@]}" ps --all --quiet --no-trunc \
    --filter "label=com.docker.compose.project=$RUN_ID" \
    --filter "label=com.docker.compose.service=$service") || return 1
  if [[ ! "$id" =~ ^[0-9a-f]{64}$ ]]; then
    printf 'Expected one container for %s/%s\n' "$RUN_ID" "$service" >&2
    return 1
  fi
  printf '%s\n' "$id"
}

project_stats() {
  local postgres_id backend_id loadgen_id
  postgres_id=$(container_id postgres) && backend_id=$(container_id backend) &&
    loadgen_id=$(container_id loadgen) || return 1
  "${D[@]}" stats --no-stream "$postgres_id" "$backend_id" "$loadgen_id"
}

record_project_io() {
  local backend_id postgres_id observed_at rows
  backend_id=$(container_id backend) && postgres_id=$(container_id postgres) || return 1
  printf 'timestamp\tkind\tname\tnetwork_io\tblock_io\n'
  while [[ "$(container_id backend)" == "$backend_id" && "$(container_id postgres)" == "$postgres_id" ]]; do
    observed_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    rows=$("${D[@]}" stats --no-stream --no-trunc \
      --format '{{.ID}}\t{{.NetIO}}\t{{.BlockIO}}' "$backend_id" "$postgres_id") || return 1
    awk -F '\t' -v at="$observed_at" -v backend="$backend_id" -v postgres="$postgres_id" '
      BEGIN { OFS = "\t" }
      ("id:" $1) == ("id:" backend) { backend_net = $2; backend_block = $3; b++ }
      ("id:" $1) == ("id:" postgres) { postgres_net = $2; postgres_block = $3; p++ }
      END {
        if (b != 1 || p != 1) exit 1
        print at, "container", "poolduck-mail-backend", backend_net, backend_block
        print at, "container", "poolduck-mail-postgres", postgres_net, postgres_block
      }' <<< "$rows" || return 1
    sleep 5
  done
  return 1
}

project_stop() {
  local service="$1" id
  case "$service" in backend|loadgen) ;; *) return 2 ;; esac
  id=$(container_id "$service") || return 1
  "${D[@]}" stop -t 1 "$id"
}

start_queue_watch() {
  local id
  id=$(container_id postgres) || return 1
  "${D[@]}" exec -it "$id" psql -X -U capacity152 -d capacity152
}
```

第一笔手动 HTTP 请求之前完成以下核验。此时 loadgen 容器只运行 `sleep`，回归、预登录和负载器尚未启动。

1. 执行 `project_stats`，确认三个容器均能采样。单独执行 `start_queue_watch`，运行下文查询至少两次并确认空队列及采样时间递增，使用 `Ctrl+C` 结束采样，再输入 `\q` 退出。
2. 记录 `container_id loadgen`，执行 `project_stop loadgen`。重新查询 ID，并执行 `id=$(container_id loadgen) && "${D[@]}" inspect --format '{{.State.Status}}' "$id"`，预期 `exited`。保持 PostgreSQL 和 backend 运行。
3. 操作者在准备会话用 `"${C[@]}" up -d --no-deps --force-recreate loadgen` 重建。值守人复查 `container_id loadgen` 与 `project_stats`，确认新 ID 唯一、可采样，且旧 ID 已退出项目。本轮后端在 failure 阶段计划重建，每次恢复后重新运行 `project_stats` 获取当前容器。若任何核验失败，保持 loadgen 停止，查明原因后重做核验再进入 smoke。

## 单档执行与停止

先用 `npm run capacity:reconcile -- --plan` 预览单档配置。它复用负载器的计划模式，不连接 API 或数据库。批准后，开启独立监控会话，按表逐档执行。移除 `--plan` 后 `capacity:reconcile` 会实际发起请求，须先由监控负责人放行。每次只运行当前档，切换场景前完成采样和排空。[对账工具使用说明](../development.md#9-本地容量逐请求对账152)

```bash
run_step() {
  local scenario="$1" concurrency="$2" seconds="$3" action="$4"
  local flags=()
  case "$action" in
    plan) flags=(-- --plan) ;;
    run) ;;
    *) return 2 ;;
  esac
  "${C[@]}" exec -T \
    -e APP_ENV=local -e CAPACITY_BASE_URL=http://127.0.0.1:3001 \
    -e CAPACITY_TEST_PASSWORD_FILE=/run/secrets/capacity_password \
    -e CAPACITY_SCENARIO="$scenario" -e CAPACITY_STEPS="$concurrency" \
    -e CAPACITY_STEP_SECONDS="$seconds" -e CAPACITY_REQUEST_TIMEOUT_MS=5000 \
    -e CAPACITY_MAX_UNEXPECTED_RATE=0.05 -e CAPACITY_P95_LIMIT_MS=2000 \
    -e CAPACITY_PERSON_COUNT=4096 -e CAPACITY_PERSON_REUSE_MS=10500 \
    loadgen timeout --kill-after=5s "$((seconds + 90))s" npm run --silent capacity:reconcile "${flags[@]}"
}

# 只预览并记录参数
run_step burst 10 30 plan
```

监控负责人放行后，再单独执行当档的运行命令，例如 `run_step burst 10 30 run`。随后核对对账报告和排空状态。

steady/mixed 使用默认 1,000 ms，burst 使用默认 0 ms。切换 failure 前停止 loadgen，并确认无在途请求和 backlog。设置 `export BURST_MOCK_RESULT=failure` 后运行 `"${C[@]}" up -d --wait --no-deps --force-recreate backend`，随后用 `"${C[@]}" up -d --no-deps --force-recreate loadgen` 重新接入后端命名空间。核对实际配置，再执行 `run_step steady 1 5 plan` / `run_step steady 1 5 run`。观察 `queued`、`PROVIDER_FAILURE` 和首次约 30 秒的退避。停止 loadgen，设置 `export BURST_MOCK_RESULT=success`，重跑两条重建命令并核对配置。记录恢复前后各次 attempt、终态与恢复秒数。现有退避间隔为 30/120/600 秒，恢复到 `success` 仍遵循已排定的重试时间。

| 门槛 | 操作 |
|---|---|
| 任何越权访问、收件快照错误、重复 job、提前 claim/调用、已取消 job 的 attempt、配置或样本偏离、非计划重启/OOM | 立即停止全部负载，保留脱敏证据，禁止升档 |
| 最近 20–50 个请求的 timeout/5xx/网络失败 ≥5% | 负载器自动停止当前档；操作者同时阻止下一档。即使进程退出码为 0，也要求 `stopped_early=false` 且 `slo_pass=true` |
| 档位意外响应 ≥5%、API p95 >2 秒、无有效样本或报告不完整 | 停止升档，核对错误分类与服务状态。预期的 mixed 404/403 单列。逐请求对账须 `passed`，`failed`、`incomplete` 或缺少对账末行均停止升档 |
| 任一采样 backlog ≥2,500、最老已到期 job 等待 >120 秒、5 秒内新 job >500，或最后一个请求结束后 180 秒未排空 | 停止负载并进入恢复。baseline/mixed 要求 claim p95 ≤2 秒、p99 ≤5 秒，且无持续增长积压；burst 单列延迟和清空秒数，按峰值及恢复上限判断 |
| DB lock waiter 或未授予锁连续两次采样非零，连接达到 `max_connections` 的 80%，主机可用内存 <1 GiB、运行盘 ≥80%，或主机/负载器 CPU ≥90% 持续 30 秒 | 停止负载并检查饱和位置；采样中断亦停止升档 |

紧急停止在第二会话执行 `project_stop loadgen`，确认在途 HTTP 结束。健康的 worker 可继续处理合成积压。若发现隔离或安全断言失败，另执行 `project_stop backend` 并保留数据库，复核后才能恢复。若第二会话无法唯一定位，立即通知操作者在准备会话使用本项目 Compose 执行停机。故障窗口的预期 `queued` 单独计时，180 秒恢复要求从最后一次计划重试成为 due 起算；窗口截止仍未清空则记失败。

需要回退数据时，停止 loadgen 与 backend，保留原库供脱敏诊断。核对已还原的 `capacity152_restore` 仍符合备份行数，设置 `CAPACITY_DB_NAME=capacity152_restore`（导出给 Compose）和 `BURST_MOCK_RESULT=success`，用相同候选重建 backend，在恢复库运行 health 和低负载 smoke。逐请求工具仅接收 `capacity152`，恢复库不运行 `capacity:reconcile`。回退后停止本轮升档；恢复库 smoke 记在恢复栏，原窗口的结果仍按原库证据判定。禁止重排或改写 job/attempt，并保持 `delivery_unknown` 的人工处置规则。正常回归或故障处置结束后执行 `"${C[@]}" down`。操作者核对本次项目/卷标识后再撤销本次卷，仅保留脱敏汇总并按 Local 保留期处理临时数据和密码。

## 指标、对账与验收边界

在第二会话执行 `start_queue_watch`，粘贴以下只读查询。每秒刷新，`new_jobs_5s` 为滚动窗口，`backlog` 与 `oldest_due_seconds` 用于判停。该专用库内只有测试流量，只读结果仅含时间和聚合计数。监控窗口运行中可以按 `Ctrl+C` 结束采样，输入 `\q` 后执行停机。也可用相同的两个值在另一个 Bash 中提前备好停机命令。

```sql
WITH sample AS (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS utc_now),
jobs AS (
  SELECT created_at, status,
    CASE
      WHEN status = 'waiting' THEN send_not_before
      WHEN status = 'queued' THEN COALESCE(scheduled_at,
        CASE WHEN send_not_before IS NULL THEN created_at END)
    END AS due_at
  FROM mail_jobs
)
SELECT utc_now,
  (SELECT count(*) FROM jobs WHERE created_at >= utc_now - interval '5 seconds') AS new_jobs_5s,
  (SELECT count(*) FROM jobs WHERE status IN ('waiting', 'queued', 'processing')) AS backlog,
  (SELECT coalesce(extract(epoch FROM utc_now - min(due_at)), 0)
    FROM jobs WHERE due_at <= utc_now) AS oldest_due_seconds,
  (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS connections,
  (SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock') AS lock_waiters,
  (SELECT count(*) FROM pg_locks WHERE NOT granted) AS ungranted_locks
FROM sample;
\watch 1
```

- 每 5 秒记录 UTC、容器 CPU/内存、宿主 CPU/可用内存/磁盘、PostgreSQL 活跃连接与等待（`pg_stat_activity` 按 `wait_event_type` 聚合，`pg_locks` 统计未授予，不导出 SQL 文本），阶段前后核对 restart/OOM。容器 CPU/内存用 `project_stats`，Linux 宿主指标可参考 [#116 采样脚本](../../deploy/staging/capacity-monitor.sh)。从负载启动前持续采样至排空后。
- 记录每档 HTTP 请求数、完成 RPS、预期/意外比例、P50/P95/P99、状态和超时/断线/5xx。用同一连接按 DB 时间读取 `mail_jobs`：每 5 秒统计新建数、`waiting/queued/processing` 总数与最老已到期年龄；按 `mail_delivery_attempts.completed_at/status/error_code` 聚合完成和失败分类；记录从最后一次请求结束至首次 backlog 为 0 的耗时。建议队列安全采样 1 秒，资源趋势采样 5 秒。结果注明队列峰值为观测峰值，等待时间从 `send_not_before` 或本次重试 `scheduled_at` 到领取计算。用 [容量报告脚本](../../backend/scripts/capacity-db-report.mjs) 在 `backend` 容器内设置 `CAPACITY_RUN_STARTED_AT` 和 `CAPACITY_RUN_FINISHED_AT` 运行 `npm run capacity:report`，分别在停止和排空后读同一阶段、每个涉及的 tenant。报告 `mail_jobs_per_second` 是创建率。脚本给出查询时积压、最终 `claimed_at` 与初始 `send_not_before` 的差值和瞬时 DB 等待；重试后的单次等待应从 attempt 时序另查。
- 每档的逐请求关联用 `capacity_reconcile.complete`；该档只允许本负载器写入扫码记录，人员映射保持固定。在独立子窗口另核对定向探针、attempt 归属、领取与取消时序。断言 `provider_invoked_at >= send_not_before`，已取消 job 必须零 attempt。排空后以 `scan_events`、`mail_jobs` 和 `mail_delivery_attempts` 的计数差核对终态与 backlog；阶段聚合和逐请求结果分别记录。
- 批准后在采样窗口外执行 `"${C[@]}" exec -T backend node scripts/adr017-release-validation.mjs`。镜像已有编译产物，[ADR-017 验证脚本](../../backend/scripts/adr017-release-validation.mjs) 会连接项目 PostgreSQL 并创建自己的临时库来验证截止边界、争抢、订阅状态矩阵和 stale claim 恢复。另在低负载扫描同一合成人员，在 10 秒内同动作换 key 应返回同一 event/job，换动作应为 `409 SCAN_ACTION_CONFLICT`，跨过边界用新 key 应建新 job；相同 key / 相同请求重放须保持原 ID。截止前取消必须成功且零 attempt，截止后应拒绝取消。数据库脚本模拟尚未调用的 stale claim 恢复和已调用未确认的 `delivery_unknown`，后者无自动重发。failure 子窗口重建后端以验证进程重启后的 `queued` 恢复。

### 容器 I/O

批准后，在另一个已初始化的监控 Bash 会话将 `record_project_io` 写到权限受限的 TSV，例如 `(umask 077; record_project_io > "$IO_TSV")`。函数只按本项目标签选择 backend 和 postgres，容器 ID 变更时停止当前采样；为新实例另开文件。TSV 中的固定名称是输入别名，容器本身仍使用本项目隔离名称。`capacity:io` 只识别四个预设名称，本地没起前端和代理，这两项无观测；loadgen 与 backend 共享网络命名空间，网络计数不能归因到单独进程。

每档取 `capacity_load.complete` 的 `run_started_at`、`run_finished_at` 作为 UTC 窗口，在 `backend/` 对该档 TSV 离线执行。

```bash
npm run --silent capacity:io -- "$IO_TSV" "$START_UTC" "$END_UTC" 10
```

示例 `10` 是允许的最大相邻采样秒数，报告应同时记录实际配置。分开计算负载、冷却和实例重建前后，记录 `covered_ms` 和 `observed_bytes`。整窗覆盖不足时 `window_bytes` 为 `null`，保留有效部分，未知结果不填 0。容器 Block I/O 和网络字节为估算。根盘占用、卷 IOPS、延迟与瓶颈归因需另有观测。[#197 与合成验证](https://github.com/omajilmanbo/poolduck-mail/pull/197) · [TSV 窗口语义](staging-capacity-runbook.md#61-离线汇总容器-io)

### 验收证据

| 验收 | 工具证据与 D04 待测项 |
|---|---|
| 逐项 fake 429、timeout、5xx | [OCI fake 契约](../../backend/test/oci-mail-contract.spec.ts) 与 [队列重试测试](../../backend/test/mail-job-retry.spec.ts) 有历史离线证据。运行中 [mock provider](../../backend/src/mail-jobs/sandbox-mail.provider.ts) 支持统一成功/失败。逐项错误在活跃队列中的注入和表现仍待验证 |
| 逐请求、排队和收件人对账 | [#194](https://github.com/omajilmanbo/poolduck-mail/pull/194) 的 `capacity:reconcile` 已合入。对账以只读快照匹配幂等键哈希、event/job、去重、tenant/location 和收件快照。无 HTTP 回执可按存储关联核实，关联缺失记为缺证据。历史 PG16 模块验收覆盖 `passed`、`failed`、`incomplete`。实际 burst 对账、定向隔离探针、取消和领取时序仍待窗口 |
| I/O 与瓶颈归因 | [#197](https://github.com/omajilmanbo/poolduck-mail/pull/197) 已提供 TSV 增量汇总及合成覆盖测试。当前本地窗口的 I/O、吞吐、清空时间与瓶颈归因等待同窗实测 |

记录 `通过 / 失败 / 缺证据 / 未执行`，缺证据项保留在 #152。结果按阶段填入 [#116 结果模板](staging-capacity-result-template.md) 的对应指标，附审批引用、实际 SHA/窗口、场景参数、每项对账计数、停止与低负载回归结果。导出前删除配置中的动作码和标识，禁止附原始响应、凭据、邮箱、正文、姓名、内部 ID 或请求明细。记录未执行档位和测量开销。建议根据证据定位下一步，若 HTTP p95 平稳而队列增长，优先检查 worker 领取速率；若 API 与 DB 等待共同上升，先分解 SQL 和 DB 资源消耗。

## 与 #116 对比

[历史结果](staging-capacity-result-2026-09-24.md) 使用 `734a42294691bc28a1033c117a62b142a1d9fac6`，OCI A1 单机 2 OCPU/12 GB/100 GB，公网 TLS/Caddy，mock success。steady 20 并发 × 300 秒获得 19.211 RPS、API p95 50 ms、claim p95 964 ms、档位报告积压 0；40/50 并发队列 SLO 失败。burst 20 并发为 91.277 RPS，50 并发为 93.220 RPS，整段即时报告有 12,182 waiting，约 10 分钟排空。历史 burst 的 HTTP 与 job 窗口相差 5 条，历史 provider-failure 未执行。对齐 API 与队列口径逐档比较 10/20 并发与 30 秒 burst，同时附候选、硬件、本地直连与公网路径、稳态时长和样本差异。本计划的工作量用于观察本机短时恢复。历史 I/O 原始窗口数据和负载机余量未知。当前候选的实际吞吐、队列恢复及瓶颈归因须在 D04 窗口取证。本机 mock 数据不代表 OCI TPS、配额、计费或真实投递能力。

## 审批前验证记录

- 已合入的工具证据包括 [#194 的合成单测和 PG16 只读模块验收](https://github.com/omajilmanbo/poolduck-mail/pull/194) 与 [#197 的 TSV 合成验算](https://github.com/omajilmanbo/poolduck-mail/pull/197)。早期 `a052518` 上的 38 项 fake 合同/重试单测和 5 项内存对账示例见 [草稿历史快照](https://github.com/omajilmanbo/poolduck-mail/blob/17a693b95c4ef0576c5d46e9cd87536130369660/docs/testing/local-mock-burst-plan-issue-152.md#审批前验证记录)。
- [#244 的本地合成回归](https://github.com/omajilmanbo/poolduck-mail/pull/244) 使用 Node 24.22.3、PG16.16、隔离网络和 mock。证据覆盖私有输入的解析、seed 重跑、角色和会话，不计入本计划的任何负载指标。本轮另跑 `node --test scripts/staging-credentials.test.mjs`，2/2 通过，仅使用随机合成值。

- 本轮在候选 `65ea973` 上用宿主 Node 24.16.0 阻断 Node 网络连接，运行 `npm run capacity:test`，24/24 通过。8 种单档参数通过 `npm run --silent capacity:reconcile -- --plan`，均返回 `capacity_load.plan`，保留原并发、时长、节奏和 loopback 目标。
- 本轮离线 `docker compose config` 通过 `capacity152` 与 `capacity152_restore` 两种配置。核对了内部网络、零发布端口及本地 mock 配置。5 段 Bash 语法通过，fake Docker 验证了只预览的命令分发、项目内角色别名和重建分窗。生成的合成 TSV 经 `capacity:io` 验算通过，覆盖 5,000 ms，PostgreSQL Block 读写为 500 / 1,024 B，网络收发为 100 / 200 B。

本地服务、备份恢复、真实采样及按档吞吐、队列结果与瓶颈归因均待 D04。
