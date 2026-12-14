#!/usr/bin/env bash
set -euo pipefail

# 修复专项 smoke 的「本批专属临时 MySQL 实例」runner（2026-09-29 越界写入事故后新增）。
#
# 为什么需要它：`npm run smoke:purchase-repair` 与 `npm run smoke:legacy-receivable-repair`
# （后者含 `audit-business-consistency.smoke.test.js`）会对 16 张表做全表清理与写入，且硬要求
# 库名 `flowcube_repair20260908_test`。同一库名在本机回环 3307 的既有实例上同样成立 —— 2026-09-29
# 就是这样误清了旧库（见 docs/incident-repair-db-2026-09-29.md）。因此这两条命令**只允许**跑在
# 本脚本新建的一次性实例上；测试侧 `tests/helpers/repairInstanceOwnership.js` 会用 `docker inspect`
# /`docker volume inspect` 交叉核验容器与数据卷的本批 label、创建时间与实时端口映射，不通过即在
# 写入前拒绝。
#
# 硬约束：
#   · 所有 docker 操作之前先验证 docker context 是本机 Unix socket；
#   · 容器与数据卷**由本脚本显式创建**并带本批随机标识与 label，同名资源已存在即拒绝复用；
#   · 清理标记**只在拿到 docker 实际返回的容器 ID 之后**才置位——绝不在「打算创建」时就置位，
#     否则创建失败时会按名字去删可能属于别人的同名资源；
#   · 建库前先断言目标库不存在，再 `CREATE DATABASE`（**不用** `IF NOT EXISTS` —— 它不证明新建）；
#   · 建库与迁移之前，核验「我连的就是本批刚建的容器与卷」（ID/名/label/端口映射/卷挂载/卷 label）；
#   · 退出时按**精确 ID/卷名**只清理本批资源，并逐项复核确实已退出；任一项无法确认即**非 0**。
#
# 不使用本脚本、直接跑那两条 smoke 会在测试内被归属门拒绝（写入之前失败）——这是预期行为。
#
# 用法：npm run repair:smoke-ephemeral
# 普通本地数据库套件可用 npm run dev:test-db -- smoke:mainline smoke:finance
# 前置：本机 colima `flowcube` profile 已启动（`npm run dev:mysql8` 可拉起），且已有 `mysql:8.0` 镜像。
# 约束：不触碰共享 3307 实例、不迁移 flowcube_dev8、不回显任何口令（随机口令只传给本批临时容器与
#       迁移/smoke 子进程，不写入归属文件、仓库文件或日志；容器退出时删除）。

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAINTENANCE="$ROOT/scripts/local-test-db.cjs"
CTX='colima-flowcube'
IMAGE='mysql:8.0'
DB_NAME='flowcube_repair20260908_test'
DB_COLLATION='utf8mb4_0900_ai_ci'   # 与 CI 默认一致，避免在开发实例的 unicode_ci 上跑出假差异
CONFIG_DIR="$HOME/.config/flowcube"

# Only named suites may use this runner. All modes keep the same ownership proof
# and teardown; an unknown argument must fail before the first Docker operation.
SUITE="${1:-repair}"
case "$SUITE" in
  repair) ;;
  --local)
    shift
    DB_NAME="$(node "$MAINTENANCE" --select "$@")"
    unset FLOWCUBE_TEST_ENV_FILE
    ;;
  --go-live) DB_NAME='flowcube_golive20261006_test' ;;
  --inbound-edit) DB_NAME='flowcube_inboundedit20261010_test' ;;
  --retention-reprint) DB_NAME='flowcube_retentionreprint20261010_test' ;;
  --change-records) DB_NAME='flowcube_changerecords20261010_test'; CONFIG_DIR="${TMPDIR:-/tmp}" ;;
  --pda-audit-log-api) DB_NAME='flowcube_pdaauditapi_test'; CONFIG_DIR="${TMPDIR:-/tmp}" ;;
  --pda-audit-log-migration) DB_NAME='flowcube_pdaaudit293_test'; CONFIG_DIR="${TMPDIR:-/tmp}" ;;
  *) echo '[ephemeral] unsupported validation suite' >&2; exit 1 ;;
esac
[[ "$SUITE" = --local || "$#" -le 1 ]] || { echo '[ephemeral] unsupported validation suite arguments' >&2; exit 1; }
export LC_ALL=C
RESOURCE_ARGS=()
if [[ "$SUITE" = '--local' || "$SUITE" = '--inbound-edit' || "$SUITE" = '--retention-reprint' || "$SUITE" = '--change-records' || "$SUITE" = '--pda-audit-log-migration' || "$SUITE" = '--pda-audit-log-api' ]]; then
  RESOURCE_ARGS=(--memory 768m --memory-swap 768m --cpus 1)
fi
if [[ "$SUITE" = '--pda-audit-log-migration' || "$SUITE" = '--pda-audit-log-api' ]]; then
  RESOURCE_ARGS+=(--pull=never)
fi

BATCH_ID="$(date +%Y%m%d%H%M%S)-$(node -e 'process.stdout.write(require("node:crypto").randomBytes(3).toString("hex"))')"
CTR="flowcube-repair-ephemeral-${BATCH_ID}"
VOL="flowcube-repair-ephemeral-${BATCH_ID}-data"
OWNERSHIP_FILE="$CONFIG_DIR/repair-ephemeral-${BATCH_ID}.json"

# 清理标记：**只有在 docker 实际创建成功之后才置位**。资源名虽含本批随机 batchId，但绝不在
# 「打算创建」时就置位——那样在并发同名创建或创建失败时会误删不属于本批的资源。
CTR_CREATED=0
VOL_CREATED=0
FILE_CREATED=0
CTR_ID=''
DOWNLOADS_DIR=''

log() { echo "[repair-ephemeral] $*"; }

d() { docker --context "$CTX" "$@"; }

# 所有 docker 操作的第一道门：context 必须是本机 Unix socket（禁止把这些写库命令发往远程 Docker）。
require_local_context() {
  command -v docker >/dev/null 2>&1 || { echo '[repair-ephemeral] 未安装 docker。' >&2; exit 1; }
  local endpoint
  endpoint="$(docker context inspect "$CTX" --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
  if [[ "$endpoint" != unix://* ]]; then
    echo "[repair-ephemeral] colima-flowcube profile 未就绪（本机 Docker socket 不可用）。请先运行：npm run dev:mysql8" >&2
    exit 1
  fi
}

# 0=存在、1=确认不存在、2=无法确认（查询本身失败，不得当作「不存在」）。
container_exists() {
  local out
  if ! out="$(d ps -aq --filter "id=${1}" 2>/dev/null)"; then return 2; fi
  if [[ -n "$out" ]]; then return 0; fi
  return 1
}
volume_exists() {
  local out
  if ! out="$(d volume ls -q --filter "name=^${1}$" 2>/dev/null)"; then return 2; fi
  if [[ -n "$out" ]]; then return 0; fi
  return 1
}

# docker 的时间戳带纳秒，统一规范到毫秒 ISO，便于两侧机械比较。
norm_time() {
  node -e 'const d = new Date(process.argv[1]); if (Number.isNaN(d.getTime())) process.exit(1); process.stdout.write(d.toISOString())' "$1"
}

# 只导出本批已验明归属并新建的合成库。口令从容器内读取，不落盘。
archive_failure() (
  umask 077
  local dir tmp
  dir="$(node "$MAINTENANCE" --directory)" || exit 1
  [[ -n "$dir" ]] || exit 1
  tmp="$(mktemp "$dir/.partial.XXXXXXXX")" || exit 1
  trap 'rm -f "$tmp"' EXIT
  # 变量由容器内的 sh 展开。
  # shellcheck disable=SC2016
  d exec "$CTR_ID" sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -uroot \
    --single-transaction --quick --hex-blob --set-gtid-purged=OFF --no-tablespaces \
    --routines --events --triggers "$1"' sh "$DB_NAME" | gzip -c > "$tmp" || exit 1
  node "$MAINTENANCE" --publish "$tmp" "$BATCH_ID" "$DB_NAME"
)

# 清理只操作本批资源，并逐项复核「确实已退出」；无法确认即失败，最终以非 0 结束。
cleanup() {
  local rc=$? st=0 failed=0
  if [[ "$rc" != 0 && "$FILE_CREATED" = 1 && -z "${CI:-}" && -z "${GITHUB_ACTIONS:-}" ]]; then
    archive_failure || echo '[test-db] 失败快照归档失败，临时资源仍按原约定回收。' >&2
  fi
  if [[ "$CTR_CREATED" = 1 ]]; then
    st=0; container_exists "$CTR_ID" || st=$?
    if [[ "$st" = 0 ]]; then
      d rm -f "$CTR_ID" >/dev/null 2>&1 || true
      st=0; container_exists "$CTR_ID" || st=$?
    fi
    if [[ "$st" != 1 ]]; then
      echo "[repair-ephemeral] 清理失败：容器 ${CTR_ID} 未确认退出（状态码 ${st}）" >&2; failed=1
    fi
  fi
  if [[ "$VOL_CREATED" = 1 ]]; then
    st=0; volume_exists "$VOL" || st=$?
    if [[ "$st" = 0 ]]; then
      # 容器退出后卷名可能已被其他任务重新使用，删除前重新确认标签。
      if [[ "$(d volume inspect -f '{{index .Labels "flowcube.repair.batch"}}' "$VOL")" = "$BATCH_ID" \
         && "$(d volume inspect -f '{{index .Labels "flowcube.repair.role"}}' "$VOL")" = 'ephemeral-smoke' ]]; then
        d volume rm "$VOL" >/dev/null 2>&1 || true
      fi
      st=0; volume_exists "$VOL" || st=$?
    fi
    if [[ "$st" != 1 ]]; then
      echo "[repair-ephemeral] 清理失败：数据卷 ${VOL} 未确认退出（状态码 ${st}）" >&2; failed=1
    fi
  fi
  if [[ "$FILE_CREATED" = 1 ]]; then
    rm -f "$OWNERSHIP_FILE" 2>/dev/null || true
    if [[ -e "$OWNERSHIP_FILE" ]]; then
      echo "[repair-ephemeral] 清理失败：归属文件 ${OWNERSHIP_FILE} 仍在" >&2; failed=1
    fi
  fi
  if [[ -n "$DOWNLOADS_DIR" ]]; then
    rm -rf "$DOWNLOADS_DIR"
    if [[ -e "$DOWNLOADS_DIR" ]]; then failed=1; fi
  fi
  if [[ "$failed" != 0 && "$rc" = 0 ]]; then rc=1; fi
  if [[ "$failed" = 0 ]]; then
    log "cleanup confirmed: container=${CTR_CREATED}, volume=${VOL_CREATED}, ownership=${FILE_CREATED}, downloads=$([[ -n "$DOWNLOADS_DIR" ]] && echo 1 || echo 0)"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# —— 1. 先验 context，再做任何 docker 操作 ——
require_local_context
node "$MAINTENANCE" --maintain || echo '[test-db] 本机测试快照维护未完成。' >&2

# —— 2. 拒绝复用任何同名资源（实例必须全新，否则归属证据退化为上次运行的残留）——
if ! taken_ctr="$(d ps -aq --filter "name=^${CTR}$" 2>/dev/null)"; then
  echo '[repair-ephemeral] 无法查询容器（docker context 异常），中止。' >&2; exit 1
fi
if [[ -n "$taken_ctr" ]]; then
  echo "[repair-ephemeral] 拒绝：同名容器已存在（${CTR}）。不复用、不覆盖，请先人工核实。" >&2; exit 1
fi
st=0; volume_exists "$VOL" || st=$?
if [[ "$st" != 1 ]]; then
  echo "[repair-ephemeral] 拒绝：同名数据卷已存在或无法确认（${VOL}，状态码 ${st}）。" >&2; exit 1
fi
if [[ -e "$OWNERSHIP_FILE" ]]; then
  echo "[repair-ephemeral] 拒绝：归属文件已存在（${OWNERSHIP_FILE}）。不复用旧证据。" >&2; exit 1
fi

ROOT_PW="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"

# —— 3. 显式创建本批数据卷与容器；**验证归属之后才置清理标记** ——
log "创建本批数据卷与容器（${CTR}，随机回环端口）…"
d volume create \
  --label "flowcube.repair.batch=${BATCH_ID}" \
  --label "flowcube.repair.role=ephemeral-smoke" \
  "$VOL" >/dev/null

# `docker volume create` 对**已存在的卷是幂等成功**（不报错，也不会改其 label）。因此预检与创建
# 之间若被别人占用了同名卷，这里仍会「成功」返回。必须在验证「卷确实带本批 label」之后才置
# 清理标记，否则退出时会删掉不属于本批的卷。验证不通过时**保留现场，不删除**。
VOL_BATCH="$(d volume inspect -f '{{index .Labels "flowcube.repair.batch"}}' "$VOL" 2>/dev/null || true)"
VOL_ROLE="$(d volume inspect -f '{{index .Labels "flowcube.repair.role"}}' "$VOL" 2>/dev/null || true)"
if [[ "$VOL_BATCH" != "$BATCH_ID" || "$VOL_ROLE" != 'ephemeral-smoke' ]]; then
  echo "[repair-ephemeral] 拒绝：数据卷 ${VOL} 不是本批新建（label 不符）。保留现场，不删除。" >&2
  exit 1
fi
VOL_CREATED=1

CTR_ID="$(d create ${RESOURCE_ARGS[@]+"${RESOURCE_ARGS[@]}"} \
  --name "$CTR" \
  -e MYSQL_ROOT_PASSWORD="$ROOT_PW" \
  -p 127.0.0.1::3306 \
  -v "${VOL}:/var/lib/mysql" \
  --label "flowcube.repair.batch=${BATCH_ID}" \
  --label "flowcube.repair.role=ephemeral-smoke" \
  "$IMAGE")"
if [[ ! "$CTR_ID" =~ ^[0-9a-f]{64}$ ]]; then
  echo '[repair-ephemeral] docker create 未返回容器 ID。' >&2
  exit 1
fi
# 同理：只有确认这个 ID 指向的容器确实带本批 label 之后，才允许在退出时删除它。
CTR_BATCH="$(d inspect -f '{{index .Config.Labels "flowcube.repair.batch"}}' "$CTR_ID" 2>/dev/null || true)"
CTR_ROLE="$(d inspect -f '{{index .Config.Labels "flowcube.repair.role"}}' "$CTR_ID" 2>/dev/null || true)"
if [[ "$CTR_BATCH" != "$BATCH_ID" || "$CTR_ROLE" != 'ephemeral-smoke' ]]; then
  echo "[repair-ephemeral] 拒绝：容器 ${CTR_ID} 不是本批新建（label 不符）。保留现场，不删除。" >&2
  exit 1
fi
# 只允许唯一的本批命名卷，拒绝 tmpfs、宿主目录和继承挂载。
DATA_MOUNT="$(d inspect -f '{{if and (not .HostConfig.Tmpfs) (not .HostConfig.VolumesFrom) (eq (len .Mounts) 1)}}{{range .Mounts}}{{if and (eq .Type "volume") (eq .Destination "/var/lib/mysql")}}{{.Name}}{{end}}{{end}}{{end}}' "$CTR_ID")"
if [[ "$DATA_MOUNT" != "$VOL" ]]; then
  echo '[test-db] MySQL 数据挂载未通过核对，保留现场。' >&2
  VOL_CREATED=0
  exit 1
fi
CTR_CREATED=1
d start "$CTR_ID" >/dev/null

# 首启的临时 server 只开放 socket，mysqladmin ping 即使认证失败也返回 0。
# 只认本批口令通过最终 TCP server 的 SELECT 1；连接限 2 秒，失败间隔 2 秒。
mysql_ready() {
  d exec -e MYSQL_PWD="$ROOT_PW" "$CTR_ID" mysql --protocol=TCP --host=127.0.0.1 --port=3306 --connect-timeout=2 \
    -uroot -N -B -e 'SELECT 1' >/dev/null 2>&1
}
for _ in $(seq 1 90); do
  if mysql_ready; then
    break
  fi
  sleep 2
done
if ! mysql_ready; then
  echo '[repair-ephemeral] 临时实例未能在预期时间内通过 TCP 本批口令认证（SELECT 1）。' >&2
  exit 1
fi

# 通过本批容器的管理通道取公钥，与应用首次连接无关。
DB_SERVER_PUBLIC_KEY_BASE64="$(d exec "$CTR_ID" cat /var/lib/mysql/public_key.pem | base64 | tr -d '\r\n')"
[[ -n "$DB_SERVER_PUBLIC_KEY_BASE64" ]] || exit 1
export DB_SERVER_PUBLIC_KEY_BASE64

if [[ "$(d exec -e MYSQL_PWD="$ROOT_PW" "$CTR_ID" mysql -uroot -N -B -e 'SELECT @@datadir')" != '/var/lib/mysql/' ]]; then
  echo '[test-db] MySQL 实际数据目录与专属卷不符，保留现场。' >&2
  CTR_CREATED=0
  VOL_CREATED=0
  exit 1
fi

HOST_PORT="$(d port "$CTR_ID" 3306/tcp | head -n1 | sed -E 's/.*:([0-9]+)$/\1/')"
if [[ ! "$HOST_PORT" =~ ^[0-9]+$ ]]; then
  echo "[repair-ephemeral] 无法解析宿主回环端口：$(d port "$CTR_ID" 3306/tcp)" >&2
  exit 1
fi
# 双保险：临时实例端口绝不允许落在共享/长期实例端口上（3307 开发实例、3306 旧实例）。
if [[ "$HOST_PORT" = 3306 || "$HOST_PORT" = 3307 ]]; then
  echo "[repair-ephemeral] 临时实例分到了共享端口 ${HOST_PORT}，拒绝继续。" >&2
  exit 1
fi

SERVER_UUID="$(d exec -e MYSQL_PWD="$ROOT_PW" "$CTR_ID" mysql -uroot -N -B -e 'SELECT @@server_uuid' | tr -d '[:space:]')"
if [[ -z "$SERVER_UUID" ]]; then
  echo '[repair-ephemeral] 无法读取实例 @@server_uuid。' >&2
  exit 1
fi

# —— 4. 建库/迁移之前，核验「我连的就是本批刚建的容器与卷」——
VERIFY_ID="$(d inspect -f '{{.Id}}' "$CTR_ID")"
VERIFY_NAME="$(d inspect -f '{{.Name}}' "$CTR_ID" | sed 's#^/##')"
VERIFY_BATCH="$(d inspect -f '{{index .Config.Labels "flowcube.repair.batch"}}' "$CTR_ID")"
VERIFY_ROLE="$(d inspect -f '{{index .Config.Labels "flowcube.repair.role"}}' "$CTR_ID")"
VERIFY_PORT="$(d port "$CTR_ID" 3306/tcp | head -n1)"
VERIFY_VOL="$(d inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/mysql"}}{{.Name}}{{end}}{{end}}' "$CTR_ID")"
VERIFY_VOL_BATCH="$(d volume inspect -f '{{index .Labels "flowcube.repair.batch"}}' "$VOL")"
VERIFY_VOL_ROLE="$(d volume inspect -f '{{index .Labels "flowcube.repair.role"}}' "$VOL")"
if [[ "$VERIFY_ID" != "$CTR_ID" || "$VERIFY_NAME" != "$CTR" || "$VERIFY_BATCH" != "$BATCH_ID" \
   || "$VERIFY_ROLE" != 'ephemeral-smoke' || "$VERIFY_PORT" != "127.0.0.1:${HOST_PORT}" \
   || "$VERIFY_VOL" != "$VOL" || "$VERIFY_VOL_BATCH" != "$BATCH_ID" || "$VERIFY_VOL_ROLE" != 'ephemeral-smoke' ]]; then
  echo "[repair-ephemeral] 目标归属自检未通过（容器/卷的 ID、名、label、端口映射或挂载与本批不符），拒绝建库与迁移。" >&2
  exit 1
fi

# —— 5. 先断言库不存在，再新建 ——
EXISTS="$(d exec -e MYSQL_PWD="$ROOT_PW" "$CTR_ID" mysql -uroot -N -B -e \
  "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME='${DB_NAME}'")"
if [[ -n "$EXISTS" ]]; then
  echo "[repair-ephemeral] 拒绝：临时实例上已存在库 ${DB_NAME}（实例并非全新）。" >&2
  exit 1
fi
d exec -e MYSQL_PWD="$ROOT_PW" "$CTR_ID" mysql -uroot -e \
  "CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE ${DB_COLLATION}" >/dev/null

# —— 6. 归属文件：绑定容器与卷的精确身份、创建时间、端口映射与**本轮 runner 进程身份**；不含口令 ——
CONTAINER_CREATED_AT="$(norm_time "$(d inspect -f '{{.Created}}' "$CTR_ID")")"
VOLUME_CREATED_AT="$(norm_time "$(d volume inspect -f '{{.CreatedAt}}' "$VOL")")"
# 本轮的活跃标记：测试侧会用同一条 `ps -o lstart=` 复核该 PID 仍存活且启动身份一致。
# 这样「runner 已退出/异常中止留下的残留证明文件」即使还在时间窗内也会被拒绝。
RUNNER_PID=$$
RUNNER_STARTED="$(ps -p $$ -o lstart= | tr -s ' ' | sed -e 's/^ *//' -e 's/ *$//')"
mkdir -p "$CONFIG_DIR"
node - "$OWNERSHIP_FILE" "$BATCH_ID" "$CTR_ID" "$CTR" "$CONTAINER_CREATED_AT" "$VOL" "$VOLUME_CREATED_AT" \
  "$HOST_PORT" "$SERVER_UUID" "$DB_NAME" "$RUNNER_PID" "$RUNNER_STARTED" <<'NODE'
const fs = require('node:fs')
const [file, batchId, containerId, containerName, containerCreatedAt,
  volumeName, volumeCreatedAt, hostPort, serverUuid, database, runnerPid, runnerStarted] = process.argv.slice(2)
fs.writeFileSync(file, JSON.stringify({
  batchId, containerId, containerName, containerCreatedAt,
  volumeName, volumeCreatedAt,
  host: '127.0.0.1', hostPort: Number(hostPort), serverUuid, database,
  runnerPid: Number(runnerPid), runnerStarted,
  createdAt: new Date().toISOString(),
}, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
NODE
FILE_CREATED=1

if [[ "$SUITE" = '--local' || "$SUITE" = '--go-live' || "$SUITE" = '--inbound-edit' || "$SUITE" = '--retention-reprint' || "$SUITE" = '--change-records' || "$SUITE" = '--pda-audit-log-migration' || "$SUITE" = '--pda-audit-log-api' ]]; then
  DOWNLOADS_DIR="$(mktemp -d "${TMPDIR:-/tmp}/flowcube-golive-downloads.XXXXXX")"
  export APP_UPDATE_DOWNLOADS_DIR="$DOWNLOADS_DIR"
  JWT_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  export JWT_SECRET
  export LOGISTICS_WORKER_ENABLED=0 DINGTALK_ALERT_WEBHOOK='' DINGTALK_WEBHOOK='' LOKI_URL='' SENTRY_DSN=''
  export DISABLE_PRINT_JOB_SWEEPER=1
fi

log "迁移 ${DB_NAME}（目标：127.0.0.1:${HOST_PORT}）…"
cd "$ROOT"
if [[ -z "${JWT_SECRET:-}" ]]; then
  JWT_SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
  export JWT_SECRET
fi
# Fresh owned test databases explicitly install the approved synthetic role baseline.
# The ordinary production migrator retains its strict before-state assertions.
NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT="$HOST_PORT" DB_NAME="$DB_NAME" DB_USER=root \
  DB_PASSWORD="$ROOT_PW" node tests/helpers/prepareQaRoleTestDatabase.js
if [[ "$SUITE" = '--inbound-edit' || "$SUITE" = '--retention-reprint' || "$SUITE" = '--change-records' || "$SUITE" = '--pda-audit-log-migration' || "$SUITE" = '--pda-audit-log-api' ]]; then
  # Direct migration executor consumes only explicit synthetic env; scripts/migrate.js loads backend/.env.
  NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT="$HOST_PORT" DB_NAME="$DB_NAME" DB_USER=root \
    DB_PASSWORD="$ROOT_PW" node -e 'require("./backend/src/database/migrate").runMigrations().catch(() => { console.error("[inbound-edit] migration failed"); process.exitCode = 1 })'
elif [[ "$SUITE" != '--local' ]]; then
  # 普通本地套件已由 prepareQaRoleTestDatabase 跑完全量迁移。
  NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT="$HOST_PORT" DB_NAME="$DB_NAME" DB_USER=root \
    DB_PASSWORD="$ROOT_PW" npm --prefix backend run migrate
fi

run_smoke() {
  NODE_ENV=test DB_HOST=127.0.0.1 DB_PORT="$HOST_PORT" DB_NAME="$DB_NAME" DB_USER=root \
    DB_PASSWORD="$ROOT_PW" \
    FLOWCUBE_REPAIR_INSTANCE_FILE="$OWNERSHIP_FILE" FLOWCUBE_REPAIR_DOCKER_CONTEXT="$CTX" \
    npm run "$1"
}

if [[ "$SUITE" = '--local' ]]; then
  for suite in "$@"; do
    log "执行 ${suite}…"
    run_smoke "$suite"
  done
elif [[ "$SUITE" = '--go-live' ]]; then
  log '执行上线新增处置/供应商退款真实链路（独占本批实例）…'
  run_smoke smoke:go-live-runtime
  log '验证客户/供应商旧电话形状的条件迁移（同专属实例）…'
  FLOWCUBE_PARTY_PROFILE_MYSQL_PROOF=1 run_smoke test:party-profile
elif [[ "$SUITE" = '--inbound-edit' ]]; then
  log '执行收货草稿编辑、运费记录与真实并发验收（独占本批实例）…'
  run_smoke smoke:inbound-edit-runtime
elif [[ "$SUITE" = '--retention-reprint' ]]; then
  log '执行日志保留期与手动补打真实链路（专属实例、打印桩）…'
  run_smoke smoke:retention-reprint-runtime
elif [[ "$SUITE" = '--change-records' ]]; then
  log '执行变更审计、调整交接与打印元数据（专属合成实例、打印桩）…'
  run_smoke smoke:change-records-runtime
  if [[ "${FLOWCUBE_CHANGE_REGRESSIONS:-0}" = '1' ]]; then
    log '逐套复核归属并运行受影响的既有回归（同一专属合成实例）…'
    run_smoke smoke:change-records-regressions
  fi
elif [[ "$SUITE" = '--pda-audit-log-api' ]]; then
  log '执行PDA日志接口追加写入、字符边界和失败反馈（专属实例，无删行）…'
  run_smoke smoke:pda-audit-log-api-runtime
elif [[ "$SUITE" = '--pda-audit-log-migration' ]]; then
  log '执行PDA293双表预检、重入和历史日志保全（专属实例，无应用/GUI/权限探针）…'
  run_smoke smoke:pda-audit-log-migration-runtime
else
  log '执行采购修复 smoke（串行第一项）…'
  run_smoke smoke:purchase-repair
  log '执行应收修复 + 一致性扫描 smoke（串行第二项）…'
  run_smoke smoke:legacy-receivable-repair
fi

log '全部通过。清理本批容器/数据卷/归属文件…'
