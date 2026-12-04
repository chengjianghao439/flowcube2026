#!/usr/bin/env bash
# Publish the same verified Actions artifact through both release surfaces.
set -euo pipefail
version="${RELEASE_VERSION:?}"
tag="${RELEASE_TAG:?}"
source_sha="${TARGET_SHA:?}"
artifact="${DESKTOP_ARTIFACT:?}"
artifact_sha="${DESKTOP_ARTIFACT_SHA:?}"
downloads_path="${SERVER_DOWNLOADS_PATH:?}"
ssh_target="${SERVER_USER:?}@${SERVER_HOST:?}"
ssh_port="${SERVER_SSH_PORT:?}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$tag" = "v$version" ]]
[[ "$source_sha" =~ ^[a-f0-9]{40}$ && "$artifact_sha" =~ ^[a-f0-9]{64}$ ]]
[[ "$(basename "$artifact")" =~ ^[A-Za-z0-9_.-]+\.exe$ ]]

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"
manifest_sig_args=()
pubkey_active=0
if [ -n "${FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY:-}" ] || [ -f "$repo_root/desktop/build/update-manifest-pubkey.pem" ]; then
  pubkey_active=1
fi
if [ -n "${RELEASE_MANIFEST_ED25519_PRIVATE_KEY:-}" ]; then
  # 私钥仅在当前发布 runner 内存签名，绝不通过 SSH 或环境变量传入生产服务器。
  manifest_sig="$(
    MANIFEST_VERSION="$version" \
    MANIFEST_SHA256="$artifact_sha" \
    MANIFEST_FILENAME="FlowCube-Setup-${version}.exe" \
    MANIFEST_PUBKEY_FILE="$repo_root/desktop/build/update-manifest-pubkey.pem" \
    node -e '
      const fs = require("fs");
      const { signManifestPayload, verifyManifestSignature } = require(process.argv[1]);
      const info = {
        version: process.env.MANIFEST_VERSION,
        sha256: process.env.MANIFEST_SHA256,
        filename: process.env.MANIFEST_FILENAME,
      };
      const signed = signManifestPayload(info, process.env.RELEASE_MANIFEST_ED25519_PRIVATE_KEY);
      const pubInput = (process.env.FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY || "").trim()
        || (fs.existsSync(process.env.MANIFEST_PUBKEY_FILE) ? fs.readFileSync(process.env.MANIFEST_PUBKEY_FILE, "utf8") : "");
      if (pubInput && !verifyManifestSignature({ ...info, ...signed }, pubInput)) {
        console.error("RELEASE_MANIFEST_ED25519_PRIVATE_KEY 与已配置的桌面公钥不匹配");
        process.exit(1);
      }
      process.stdout.write(signed.signature);
    ' "$repo_root/desktop/lib/manifestSignature.js"
  )"
  manifest_sig_args=("--signature=$manifest_sig" "--signature-alg=ed25519")
elif [ "$pubkey_active" = 1 ]; then
  echo '::error::已启用桌面更新清单 Ed25519 公钥验签，但缺少 RELEASE_MANIFEST_ED25519_PRIVATE_KEY，拒绝发布未签名清单' >&2
  exit 1
fi

ssh_opts=(-o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=20
  -o ServerAliveInterval=30 -o ServerAliveCountMax=6
  -o ControlMaster=auto -o ControlPersist=120 -o "ControlPath=${RUNNER_TEMP:?}/desktop-release-%C")
ssh_remote() {
  timeout -k 5 120 ssh "${ssh_opts[@]}" -p "$ssh_port" "$ssh_target" "$@"
}
cleanup_remote_tmp() {
  ssh_remote "rm -rf '$remote_tmp'" >/dev/null 2>&1 \
    || echo "::warning::远端中转目录清理失败，请手工检查 $remote_tmp"
  ssh -p "$ssh_port" "${ssh_opts[@]}" -O exit "$ssh_target" >/dev/null 2>&1 || true
}

github_args=(--tag "$tag" --version "$version" --source-sha "$source_sha" --sha256 "$artifact_sha" --file "$artifact")
node scripts/publish-release-asset.cjs "${github_args[@]}" --check-only 1

remote_tmp=$(ssh_remote 'umask 077; mktemp -d /tmp/flowcube-desktop-release.XXXXXXXXXX')
[[ "$remote_tmp" =~ ^/tmp/flowcube-desktop-release\.[a-zA-Z0-9]{10}$ ]] || { echo '远端暂存目录无效' >&2; exit 1; }
trap cleanup_remote_tmp EXIT
remote_artifact="$remote_tmp/$(basename "$artifact")"
remote_script="$remote_tmp/release-desktop.js"
timeout -k 5 120 scp "${ssh_opts[@]}" -P "$ssh_port" scripts/release-desktop.js "$ssh_target:$remote_script"
bash scripts/transfer-release-asset.sh "$artifact" "$ssh_target" "$ssh_port" "$remote_artifact"

ssh_remote "chmod 0644 '$remote_script' '$remote_artifact'"

server_publish() {
  local command
  printf -v command '%q ' flock -w 60 "${downloads_path}/.desktop-publish.lock" \
    docker run --rm --user node:node --entrypoint node \
    --mount "type=bind,source=$downloads_path,target=$downloads_path" \
    --mount "type=bind,source=$remote_script,target=/tmp/release-desktop.js,readonly" \
    --mount "type=bind,source=$remote_artifact,target=/tmp/$(basename "$artifact"),readonly" \
    -e "FLOWCUBE_DOWNLOADS_ROOT=$downloads_path" -e "FLOWCUBE_RELEASE_NOTES_B64=${RELEASE_NOTES_B64:-}" \
    flowcube-backend /tmp/release-desktop.js "$version" \
    "--artifact=/tmp/$(basename "$artifact")" "--source-sha=$source_sha" "--sha256=$artifact_sha" \
    ${manifest_sig_args[@]+"${manifest_sig_args[@]}"} "$@"
  ssh_remote "$command"
}

server_publish --dry-run --check-write-access
if [ "${ATTACH_DESKTOP_RELEASE:-false}" = true ]; then
  node scripts/publish-release-asset.cjs "${github_args[@]}" --prepare-only 1
fi
server_publish
if [ "${ATTACH_DESKTOP_RELEASE:-false}" = true ]; then
  node scripts/publish-release-asset.cjs "${github_args[@]}" --complete-existing 1 --origin "${ERP_ORIGIN:?}"
fi
