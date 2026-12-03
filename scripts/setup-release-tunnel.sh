#!/usr/bin/env bash
set -euo pipefail

: "${FLOWCUBE_WG_PRIVATE_KEY:?缺少发布隧道私钥}"
: "${FLOWCUBE_WG_SERVER_PUBLIC_KEY:?缺少发布隧道服务器公钥}"
: "${FLOWCUBE_WG_ENDPOINT:?缺少发布隧道入口}"
: "${FLOWCUBE_WG_SERVER_IP:?缺少发布隧道服务器地址}"
: "${FLOWCUBE_WG_CLIENT_IP:?缺少发布隧道客户端地址}"

for address in "$FLOWCUBE_WG_SERVER_IP" "$FLOWCUBE_WG_CLIENT_IP"; do
  [[ "$address" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)[0-9.]+$ &&
    "$address" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo '发布隧道须使用私有 IPv4 地址' >&2; exit 1; }
done
[[ "$FLOWCUBE_WG_SERVER_IP" != "$FLOWCUBE_WG_CLIENT_IP" ]]

use_wss_relay=false
if [[ "$FLOWCUBE_WG_ENDPOINT" =~ ^wss://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9/_-]+$ ]]; then
  use_wss_relay=true
elif [[ ! "$FLOWCUBE_WG_ENDPOINT" =~ ^[A-Za-z0-9.-]+:51820$ ]]; then
  echo '发布隧道入口须使用 wss:// 路径或 UDP 51820' >&2
  exit 1
fi
[[ "$FLOWCUBE_WG_SERVER_PUBLIC_KEY" =~ ^[A-Za-z0-9+/]{43}=$ &&
   "$FLOWCUBE_WG_PRIVATE_KEY" =~ ^[A-Za-z0-9+/]{43}=$ ]] || { echo 'WireGuard 密钥格式无效' >&2; exit 1; }

umask 077
key_file=
ready_file=
relay_started=false
created=false
interface=flowcube-wg
relay_unit=flowcube-wg-ws-relay
relay_runtime_bin=/run/flowcube-wg-ws-relay.js
cleanup() {
  local result=$?
  if [ -n "$key_file" ]; then sudo rm -f -- "$key_file"; fi
  if [ -n "$ready_file" ]; then sudo rm -f -- "$ready_file"; fi
  if (( result != 0 )); then
    if "$relay_started"; then
      sudo systemctl stop "$relay_unit" >/dev/null 2>&1 || true
      sudo rm -f -- "$relay_runtime_bin"
    fi
    if "$created"; then sudo ip link delete dev "$interface"; fi
  fi
}
trap cleanup EXIT
private_key=$FLOWCUBE_WG_PRIVATE_KEY
unset FLOWCUBE_WG_PRIVATE_KEY
if ! command -v wg >/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends wireguard-tools
fi

# Ubuntu 26.04 的 AppArmor 只允许 wg 从 /etc/wireguard 读密钥。
sudo mkdir -p -m 0700 -- /etc/wireguard
key_file=$(sudo mktemp /etc/wireguard/.flowcube-ci-key.XXXXXX)
printf '%s\n' "$private_key" | sudo tee "$key_file" >/dev/null
unset private_key

wg_endpoint="$FLOWCUBE_WG_ENDPOINT"
wg_mtu=1420
if "$use_wss_relay"; then
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  node_bin="$(command -v node)"
  [ -n "$node_bin" ] || { echo '缺少 node 运行时，无法启动 WSS 发布隧道桥接' >&2; exit 1; }
  ready_file=/run/flowcube-wg-ws.ready
  sudo rm -f -- "$ready_file"
  sudo install -m 0700 "$script_dir/wg-ws-relay.js" "$relay_runtime_bin"
  sudo systemctl stop "$relay_unit" >/dev/null 2>&1 || true
  sudo systemctl reset-failed "$relay_unit" >/dev/null 2>&1 || true
  sudo systemd-run --unit="$relay_unit" \
    --property=KillMode=process \
    "$node_bin" "$relay_runtime_bin" \
    --mode client \
    --url "$FLOWCUBE_WG_ENDPOINT" \
    --private-key-file "$key_file" \
    --server-public-key "$FLOWCUBE_WG_SERVER_PUBLIC_KEY" \
    --ready-file "$ready_file"
  relay_started=true
  local_port=
  for _ in $(seq 1 150); do
    if [ -s "$ready_file" ]; then
      local_port=$(tr -d '[:space:]' < "$ready_file")
      break
    fi
    if ! sudo systemctl is-active --quiet "$relay_unit"; then
      sudo journalctl -u "$relay_unit" --no-pager -n 20 >&2 || true
      exit 1
    fi
    sleep 0.1
  done
  if [[ ! "$local_port" =~ ^[0-9]{2,5}$ ]]; then
    echo '发布隧道 WSS 握手超时' >&2
    sudo journalctl -u "$relay_unit" --no-pager -n 20 >&2 || true
    exit 1
  fi
  wg_endpoint="127.0.0.1:$local_port"
  wg_mtu=1280
fi

sudo ip link add dev "$interface" type wireguard
created=true
if "$use_wss_relay"; then
  sudo wg set "$interface" private-key "$key_file" peer "$FLOWCUBE_WG_SERVER_PUBLIC_KEY" \
    endpoint "$wg_endpoint" persistent-keepalive 25 allowed-ips "$FLOWCUBE_WG_SERVER_IP/32"
else
  sudo wg set "$interface" private-key "$key_file" peer "$FLOWCUBE_WG_SERVER_PUBLIC_KEY" \
    endpoint "$wg_endpoint" allowed-ips "$FLOWCUBE_WG_SERVER_IP/32"
fi
sudo ip -4 address add "$FLOWCUBE_WG_CLIENT_IP/32" dev "$interface"
sudo ip link set dev "$interface" mtu "$wg_mtu" up
sudo ip -4 route add "$FLOWCUBE_WG_SERVER_IP/32" dev "$interface" src "$FLOWCUBE_WG_CLIENT_IP"
