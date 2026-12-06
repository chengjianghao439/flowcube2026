#!/usr/bin/env bash
# 在 CI 中交付同一份 APK/EXE：HTTPS 或受信中转优先，完整性门禁相同，失败回退 SCP。
set -euo pipefail
file="${1:?missing local artifact}"; target="${2:?missing SSH target}"
port="${3:?missing SSH port}"; destination="${4:?missing remote artifact}"
[[ "$destination" == /tmp/* && "$destination" != *"'"* ]] || exit 2
base=$(basename "$file")
[[ "$base" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || exit 2
sha=$(node -e 'const fs=require("fs"),c=require("crypto"); console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$file")
bytes=$(node -e 'console.log(require("fs").statSync(process.argv[1]).size)' "$file")
helper=""
parts_dir=""
local_parts=""
opts=(-o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ServerAliveCountMax=6)
cleanup() {
  if [ -n "$local_parts" ]; then rm -rf "$local_parts" >/dev/null 2>&1 || true; fi
  timeout -k 5 30 ssh "${opts[@]}" -p "$port" "$target" \
    "rm -f '$helper' '$destination.relay.pending' '$destination.relay.partial' '$destination.relay'; if [ -n '$parts_dir' ]; then rm -rf '$parts_dir'; fi" >/dev/null 2>&1 || true
}
make_verified_exe_readable() {
  if [[ "$base" == *.exe ]]; then
    # The verified installer is a release asset. A private relay umask may leave
    # it at 0600, which the container's publishing user cannot read.
    local command
    printf -v command 'test -f %q && test ! -L %q && chmod 0644 %q' "$destination" "$destination" "$destination"
    timeout -k 5 30 ssh "${opts[@]}" -p "$port" "$target" "$command"
  fi
}
helper=$(timeout -k 5 30 ssh "${opts[@]}" -p "$port" "$target" 'umask 077; mktemp /tmp/flowcube-asset-receiver.XXXXXXXXXX')
[[ "$helper" =~ ^/tmp/flowcube-asset-receiver\.[a-zA-Z0-9]{10}$ ]] || { echo '远端接收脚本暂存路径无效' >&2; exit 1; }
trap cleanup EXIT
receive_args=(python3 "$helper" "$destination" "$sha" "$bytes" "$base")
if [[ "$base" == *.exe ]]; then
  [[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]*$ && "${GITHUB_RUN_ATTEMPT:-}" =~ ^[1-9][0-9]*$ ]] || exit 2
  receive_args+=("$GITHUB_RUN_ID" "$GITHUB_RUN_ATTEMPT")
fi
printf -v receive_command '%q ' "${receive_args[@]}"
if [ -n "${DEPLOY_ARTIFACT_ID:-}" ] && timeout -k 5 30 scp "${opts[@]}" -P "$port" scripts/receive-deploy-artifact.py "$target:$helper"; then
  if node scripts/deploy-artifact-url.js | timeout -k 10 1100 ssh "${opts[@]}" -p "$port" "$target" "$receive_command"; then
    make_verified_exe_readable
    exit 0
  fi
fi
echo '::warning::安装包 HTTPS/中转不可用，回退 SCP'
split_threshold="${FLOWCUBE_SCP_SPLIT_THRESHOLD_BYTES:-52428800}"
[[ "$split_threshold" =~ ^[0-9]+$ ]] || split_threshold=52428800
split_streams="${FLOWCUBE_SCP_SPLIT_STREAMS:-4}"
[[ "$split_streams" =~ ^[2-8]$ ]] || split_streams=4
if [ "$bytes" -ge "$split_threshold" ] && [ "$bytes" -ge "$split_streams" ] && command -v split >/dev/null 2>&1 && command -v xargs >/dev/null 2>&1; then
  parts_dir=$(timeout -k 5 30 ssh "${opts[@]}" -p "$port" "$target" 'umask 077; mktemp -d /tmp/flowcube-asset-parts.XXXXXXXXXX')
  [[ "$parts_dir" =~ ^/tmp/flowcube-asset-parts\.[a-zA-Z0-9]{10}$ ]] || { echo '远端分片目录路径无效' >&2; exit 1; }
  local_parts=$(mktemp -d "${RUNNER_TEMP:-/tmp}/flowcube-asset-parts.XXXXXXXXXX")
  part_bytes=$(( (bytes + split_streams - 1) / split_streams ))
  split -b "$part_bytes" -d -a 3 "$file" "$local_parts/part-"
  echo "==> 安装包回退分片并行上传：${bytes} 字节，并行度 ${split_streams}"
  # 每个分片使用独立 TCP 连接且禁用 ControlMaster 复用（不创建 UNIX socket，避免 RUNNER_TEMP 路径超过 108 字节 SUN_LEN 限制）
  (cd "$local_parts" && printf '%s\n' part-*) | timeout -k 20 1800 xargs -P "$split_streams" -I{} \
    timeout -k 10 1800 scp "${opts[@]}" -o ControlMaster=no -o ControlPath=none -P "$port" "$local_parts/{}" "$target:$parts_dir/{}"
  printf -v merge_command 'cat %q/part-* > %q && rm -rf %q && stat -c%%s %q' "$parts_dir" "$destination" "$parts_dir" "$destination"
  merged_bytes=$(timeout -k 10 300 ssh "${opts[@]}" -p "$port" "$target" "$merge_command")
  [ "$merged_bytes" = "$bytes" ] || { echo "::error::安装包合并后字节数不一致（${merged_bytes} ≠ ${bytes}）" >&2; exit 1; }
else
  timeout -k 10 1800 scp "${opts[@]}" -P "$port" "$file" "$target:$destination"
fi
# SCP 也核对同一 runner 摘要，不仅依赖传输协议成功。
printf -v verify_command "test \"\$(sha256sum %q | cut -d ' ' -f1)\" = %q" "$destination" "$sha"
timeout -k 5 120 ssh "${opts[@]}" -p "$port" "$target" "$verify_command"
make_verified_exe_readable
