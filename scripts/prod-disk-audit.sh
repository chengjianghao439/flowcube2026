#!/usr/bin/env bash
# 生产机镜像、磁盘与 IO 只读盘点脚本（单次复用 SSH 会话，零写操作）。
# 用法：bash scripts/prod-disk-audit.sh [ssh-alias]
# 绝不执行 docker rmi / prune / rm / 容器启停；清理仍须人工核对清单后按低 IO 逐项确认执行。
set -euo pipefail

SSH_TARGET="${1:-${FLOWCUBE_AUDIT_SSH_TARGET:-flowcube-prod}}"
APP_PATH="${FLOWCUBE_SERVER_APP_PATH:-/opt/flowcube}"

if [[ ! "$SSH_TARGET" =~ ^[A-Za-z0-9._@-]+$ ]]; then
  echo "❌ 无效的 SSH 目标别名：$SSH_TARGET" >&2
  exit 2
fi
if [[ ! "$APP_PATH" =~ ^/[A-Za-z0-9._/-]+$ || "$APP_PATH" == *".."* ]]; then
  echo "❌ 无效的服务器应用目录：$APP_PATH" >&2
  exit 2
fi

SSH_OPTS=(
  -o BatchMode=yes
  -o ConnectTimeout=15
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=3
  -o ControlMaster=auto
  -o ControlPersist=120
)

ssh "${SSH_OPTS[@]}" "$SSH_TARGET" env "APP_PATH=$APP_PATH" bash -s <<'EOF'
set -euo pipefail

echo "=== 1. 主机时间、负载与部署提交 ==="
date '+%Y-%m-%d %H:%M:%S %z'
uptime
if [ -d "$APP_PATH/.git" ]; then
  git -C "$APP_PATH" log -1 --format='HEAD=%H (%cs %s)'
fi

echo
echo "=== 2. 核心容器运行与重启状态 ==="
docker ps -a --format 'table {{.Names}}\t{{.Status}}\t{{.Image}}\t{{.ID}}'
for name in flowcube-mysql flowcube-backend flowcube-frontend; do
  if docker inspect "$name" >/dev/null 2>&1; then
    docker inspect -f "$name: id={{slice .Id 0 12}} image={{slice .Image 0 19}} restarts={{.RestartCount}} started={{.State.StartedAt}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}" "$name"
  else
    echo "$name: MISSING"
  fi
done

echo
echo "=== 3. 磁盘余量与当前 IO 基线 ==="
df -Pm / /tmp "$APP_PATH" | awk 'NR==1 || !seen[$6]++'
vmstat 1 2
if command -v iostat >/dev/null 2>&1; then
  iostat -x 1 2
else
  echo "(iostat 未安装)"
fi

echo
echo "=== 4. 镜像留存与无引用候选清单（仅只读盘点，未删除任何镜像） ==="
used_ids="$(docker ps -aq | xargs -r docker inspect -f '{{.Image}}' | sort -u)"
docker images --no-trunc --format '{{.ID}}|{{.Repository}}:{{.Tag}}|{{.Size}}|{{.CreatedAt}}' | awk -F'|' -v used="$used_ids" '
BEGIN {
  n = split(used, arr, "\n")
  for (i = 1; i <= n; i++) if (arr[i] != "") in_use[arr[i]] = 1
  printf "%-14s %-12s %-58s %s\n", "STATUS", "SIZE", "REPO:TAG", "IMAGE_ID"
}
{
  id = $1; ref = $2; size = $3
  status = (id in in_use) ? "IN_USE" : "UNREFERENCED"
  printf "%-14s %-12s %-58s %s\n", status, size, ref, substr(id, 1, 19)
  unique[id] = status
}
END {
  total = 0; active = 0; unref = 0
  for (k in unique) {
    total++
    if (unique[k] == "IN_USE") active++
    else unref++
  }
  printf "\n汇总：唯一镜像 %d 个（在用 %d / 未被容器引用 %d）\n", total, active, unref
}
'

echo
echo "=== 5. 本地回环就绪探针 ==="
ready_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/api/ready || echo 000)"
echo "http://127.0.0.1:8080/api/ready => HTTP ${ready_code}"
EOF
