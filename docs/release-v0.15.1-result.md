# v0.15.1 发布结果

2026 年 11 月 30 日（北京时间），网页与后端、Android PDA 及 Windows 桌面端通过**纯云端直传（未启动本机中转 `local-release-relay.py`、不经操作端代理传输任何产物）正常一次成功**完成正式发布，并通过公网三端 12/12 项核对（含实际安装包下载与 SHA-256 校验）。上一版为 v0.15.0。[新版说明](release-notes/0.15.1.md)

## 发布版本与验收

- **合入提交（`main` / `v0.15.1`）**：`9190ba1277f1a42c402e427238b93180b4e833ef`（[PR #134](https://github.com/chengjianghao439/flowcube2026/pull/134)，PR 门禁 38/38 全绿）
- **远端 Tag**：`v0.15.1` → `9190ba1277f1a42c402e427238b93180b4e833ef`
- **GitHub Release**：[v0.15.1](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.15.1)（`isDraft=false`，2026-11-30 03:53:39 北京时间转正）

| 检查项 | 状态与运行记录 |
|---|---|
| 同提交门禁 | [Tests #46301090941](https://github.com/chengjianghao439/flowcube2026/actions/runs/46301090941)（成功，03:28:30 → 03:38:59）、[Security Scan #46301090974](https://github.com/chengjianghao439/flowcube2026/actions/runs/46301090974)（成功，03:28:30 → 03:29:23）、[Build Desktop Installer（main 验证）#46301090945](https://github.com/chengjianghao439/flowcube2026/actions/runs/46301090945)（成功，03:28:30 → 03:32:25） |
| 网页与后端 | [Deploy Browser App #46301425290](https://github.com/chengjianghao439/flowcube2026/actions/runs/46301425290)（一次成功，03:32:03 → 03:45:34，执行迁移 `309_add_perf_indexes.sql` 及页面门禁） |
| PDA | [Build PDA APK #46301428020](https://github.com/chengjianghao439/flowcube2026/actions/runs/46301428020)（一次成功，03:32:05 → 03:46:37，版本 `0.15.1`，`versionCode 171`，公网实下 APK `20,032,737` 字节，SHA-256 与清单一致） |
| Windows 桌面正式发布（Tag `v0.15.1`） | [Build Desktop Installer #46302793538](https://github.com/chengjianghao439/flowcube2026/actions/runs/46302793538)（一次成功，03:46:51 → 03:53:42，公网实下 EXE `117,608,042` 字节，SHA-256 `4bd415aae1808e8fa32ea3cbea6bab160cd11029af32fa2f7a7e0b39926c804e`） |

## 耗时与传输路径记录

- **首次启动到最终核验总耗时**：`2026-11-30 03:31:53` 启动纯云端编排；三端完整发布（含等待 `main` 检查、网页/PDA/桌面部署及内置 12/12 线上核对）总计 **1,371 秒（22 分 51 秒）**。本轮无失败重跑。
- **实际传输路径与操作端依赖**：`{"image": "direct", "pda": "direct", "desktop": "direct"}`。全程未启动 `scripts/local-release-relay.py`，网页镜像、Android APK 与 Windows 桌面安装包均由 GitHub Actions 与生产服务器经直连/WireGuard 独立完成交付并通过服务端 SHA-256 校验（操作端仅做 API 触发、状态等待与打 tag，不再承担本机代理中转）。据此已将 `scripts/release-prod.sh` 默认切换为纯云端直传模式，本机中转收口为 `FLOWCUBE_USE_LOCAL_RELAY=1` 应急选项。
- **线上验收**：发布入口内验收与独立执行 `npm run release:verify -- --origin https://jixuflow.com` 均通过 **12/12**（`latest.json=0.15.1`、`/api/app-update/latest=0.15.1`、`/api/pda/version=0.15.1 / versionCode=171`、`/api/health=ok`，及 EXE / APK 实际下载 SHA-256 一致）。

## 生产运行、镜像与磁盘盘点

- 本机 `http://127.0.0.1:8080/api/ready` 返回 `ready`，公网 `https://jixuflow.com/api/health` 返回 `ok`；三个核心容器均正常运行且无重启（`restarts=0`），MySQL 容器未重启（`Up 10 days (healthy)`），无残留停止容器。

| 容器 | 容器 ID | 镜像 ID | OCI Revision |
|---|---|---|---|
| `flowcube-backend` | `302aeaef3d53de73a8e1d4bbc82588818f6817d112072c8f99e277491f121a37` | `sha256:9a3e6d8e79a6079e5762ae22d0fe945310cca9043d290389b0b41adebbe31b28` | `9190ba1277f1a42c402e427238b93180b4e833ef` |
| `flowcube-frontend` | `fef4cc409f59b23439f174bffeb3f8d76a3ee7015b7c74a773031cc7823680e3` | `sha256:8186d36ca32bcf7742defe929537db79b997b6e48d58a2421ee392c967835553` | `9190ba1277f1a42c402e427238b93180b4e833ef` |
| `flowcube-mysql` | `0851f73a4cb6b5ac3d8e7bcd96568c2b8b3362ab1738a7b2cdc0f18fd2612308` | `sha256:6cd09145362dfe6831b14545de3d5fd6cc75c37cfd6ef8561429c1fc73518b39` | —（MySQL 8.0.46） |

- **磁盘与 IO**：根盘 `/dev/vda3`（49G）已用 **20G**、可用 **28G**、使用率 **42%**；`vmstat` 观测 `wa=0%`，云盘 IO 处于空闲健康状态。
- **镜像留存结论**：服务器当前仅 **13** 个唯一镜像 ID，空间余量充足。本轮未执行任何删除，全部保留（当前版本、上一代回退镜像、MySQL 及门禁/留存镜像保持原状；后续如需清理历史无引用镜像，须先逐项核实恢复证据与兼容性并取得明确确认后，再按低 IO 分批约束执行）。

## 未验边界

- Windows 实机从旧版自动弹出更新提示、后台下载与安装、窗口尺寸/位置记忆及多份 ZPL 实际出纸待现场验证。
- Android PDA 真机升级（`0.15.1 / versionCode 171`）、息屏/亮屏省电与打包页刷新待现场验证。
- 生产宿主机 `/etc/caddy/Caddyfile` 需按需与仓库内最新配置同步，以使 IP 直连 gzip 与小满 SSE 无缓冲在宿主机侧生效。
