# v0.15.3 发布结果

2026 年 12 月 3 日（北京时间），极序 Flow v0.15.3 经**失败后恢复完成**三端（网页与后端、Android PDA、Windows 桌面端）正式上线，最终发布提交 `82af1ad6504b6702c569dab209ad919f5ed549b2` 通过**纯云端直传（未启动本机中转 `local-release-relay.py`、不经操作端代理传输任何产物，CI 经 Caddy TLS 443 `wss://jixuflow.com/_ops/wg-tunnel` 零知识 X25519 预认证桥接接入内核 `flowcube-wg`）一次成功**完成部署，并通过公网三端 12/12 项核对（含实际 EXE / APK 下载与 SHA-256 校验）。上一版为 v0.15.2。[新版说明](release-notes/0.15.3.md)

## 提交拆分与正式发布身份

- **应用业务与版本发布提交**：`f953ffae3e051e53c53e82f4676aecf7385b2d77`（[PR #149](https://github.com/chengjianghao439/flowcube2026/pull/149)，同步三端版本至 `0.15.3` / PDA `versionCode 173`、更新说明及 CI 门禁修复）
- **发布编排与隧道工具修复提交**：
  1. `52e7f0ecc7461b87d2b5dd2f9f764682f6d35ad7`（[PR #150](https://github.com/chengjianghao439/flowcube2026/pull/150)，`wait-release-checks.js` 在 GitHub `?head_sha=` 索引延迟时回退工作流列表与精确 `runId` 直查）
  2. `82af1ad6504b6702c569dab209ad919f5ed549b2`（[PR #151](https://github.com/chengjianghao439/flowcube2026/pull/151)，新增零依赖 `scripts/wg-ws-relay.js`、`deploy/systemd/flowcube-wg-ws.service` 与 `scripts/setup-release-tunnel.sh` `wss://` 模式，彻底解决海外 GitHub Actions Runner 与北京 ECS 之间跨境 `UDP 51820` WireGuard 握手回包丢弃）
- **最终正式发布提交（`main` / `v0.15.3`）**：`82af1ad6504b6702c569dab209ad919f5ed549b2`
- **远端 Tag**：`v0.15.3` → `82af1ad6504b6702c569dab209ad919f5ed549b2`
- **GitHub Release**：[v0.15.3](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.15.3)（`isDraft=false`，`isPrerelease=false`，2026-12-03 18:03:27 北京时间转正）

## 验收与工作流运行记录

| 检查项 | 状态与运行记录（北京时间 `+08:00`） |
|---|---|
| 发布隧道三端只读探针 | [Probe release SSH #47077882442](https://github.com/chengjianghao439/flowcube2026/actions/runs/47077882442)（`web` / `pda` / `desktop` 一次全绿，17:37:34 → 17:38:52） |
| 同提交门禁（`82af1ad`） | [Tests #47077872622](https://github.com/chengjianghao439/flowcube2026/actions/runs/47077872622)（成功，17:37:31 → 17:43:06）、[Security Scan #47077872618](https://github.com/chengjianghao439/flowcube2026/actions/runs/47077872618)（成功，17:37:31 → 17:38:16）、[Build Desktop Installer（main 验证）#47077872616](https://github.com/chengjianghao439/flowcube2026/actions/runs/47077872616)（成功，17:37:31 → 17:42:27） |
| 网页与后端 | [Deploy Browser App #47078205769](https://github.com/chengjianghao439/flowcube2026/actions/runs/47078205769)（一次成功，17:39:34 → 17:52:19；完成迁移前备份 create/verify `pre-migrate-82af1ad6504b6702c569dab209ad919f5ed549b2-TFNlP6qp`、执行迁移 `310_create_ai_agent_v2_tables.sql` 及受限/管理员页面门禁） |
| Android PDA | [Build PDA APK #47078210656](https://github.com/chengjianghao439/flowcube2026/actions/runs/47078210656)（一次成功，17:39:36 → 17:53:29，版本 `0.15.3`，`versionCode 173`，公网实下 APK `20,205,070` 字节，SHA-256 `39202a7992c074f0dc6804debe14a02414ee4d8d580e472e60f932c80e55a84b`） |
| Windows 桌面正式发布（Tag `v0.15.3`） | [Build Desktop Installer #47080591159](https://github.com/chengjianghao439/flowcube2026/actions/runs/47080591159)（一次成功，17:53:48 → 18:03:32，公网实下 EXE `117,755,920` 字节，SHA-256 `d408dcda502558c1350b139d842c9179b4c386898151524a4d76b2f4d28f54b7`） |

### 前序失败运行保留记录（均在前置门禁/SSH 预检阶段中止，未触碰生产容器与数据库，原记录完整保留未删除）

- **GitHub Webhooks/Actions 平台故障（`?head_sha=` 索引与推送事件延迟）**：`#46928539931`（Deploy Browser App，`f953ffae`）、`#46928548551`（Build PDA APK，`f953ffae`）、`#46942689326`（Deploy Browser App，`52e7f0e`）、`#46942695322`（Build PDA APK，`52e7f0e`）。已由 PR #150 修复查询回退。
- **跨境 `UDP 51820` WireGuard 握手回包丢弃导致 SSH 超时**：`#46947569243`（Deploy Browser App，`52e7f0e`）、`#46947577967`（Build PDA APK，`52e7f0e`），以及只读探针 `#46949705947`、`#47012856541`、`#47061157533`、`#47061840478`、`#47063007945`、`#47064385913`。服务端抓包与 `wg show flowcube-wg transfer` 证实海外 Runner 发出的 `148` 字节请求已验签通过并回发 `92` 字节响应，但在跨境链路上被丢弃；已由 PR #151 升级为 `wss://jixuflow.com/_ops/wg-tunnel` 预认证桥接并彻底消除。

## 耗时与传输路径记录

- **首次启动到最终验收总耗时**：`2026-12-03 00:46:26 +0800` 首次在 `f953ffae` 启动发布编排，至 `2026-12-03 18:04:35 +0800` 完成全部三端上线与下载校验，总跨度 **17 小时 18 分 09 秒**（含夜间 GitHub 平台故障等待、生产隧道恢复与 WSS 桥接改造验证）。
- **最终提交 `82af1ad` 纯云端发布耗时**：`2026-12-03 17:39:29 +0800 → 18:04:35 +0800`，总计 **1,498 秒（24 分 58 秒）**，一次全绿通过，无重跑。
- **实际传输路径与操作端依赖**：全程**未启用操作端代理、未启动 `scripts/local-release-relay.py` 本机中转**。网页镜像归档在服务器直拉 GitHub 签名地址超时后自动回退为经 `wss://jixuflow.com/_ops/wg-tunnel` WireGuard 隧道的 8 路分片 SCP（约 110 秒完成合并与 SHA-256 核验）；PDA APK（`20,205,070` 字节）经同隧道 SCP 交付（约 40 秒）；Windows 桌面安装包（`117,755,920` 字节）在直拉不可用后同样经同隧道 SCP 交付（约 105 秒完成传输并通过服务端与 GitHub Release 双重 SHA-256 校验）。
- **线上验收**：`npm run release:prod` 内置核验与独立执行 `npm run release:verify -- --origin https://jixuflow.com` 均通过 **12/12**（`latest.json=0.15.3`、`/api/app-update/latest=0.15.3`、`/api/pda/version=0.15.3 / versionCode=173`、`/api/health=ok`、`/api/ready=ready`，以及公网实下 EXE / APK 字节数与 SHA-256 完全一致）。

## 生产运行、镜像与磁盘盘点

- 服务器 `/opt/flowcube` HEAD 为 `82af1ad6504b6702c569dab209ad919f5ed549b2`；本机 `http://127.0.0.1:8080/api/ready` 返回 `ready`，公网 `https://jixuflow.com/api/health` 返回 `ok`、`/api/ready` 返回 `ready`；三个核心容器均健康运行且无异常重启（`restarts=0`），无残留停止容器。

| 容器 | 容器 ID | 镜像 ID | OCI Revision / 说明 |
|---|---|---|---|
| `flowcube-backend` | `d41bea27ee5fa1e69c016dbdb37046304d785e45539e8eef31be77de38ee63ef` | `sha256:65673a902df6b0b86cac272ff4ae8c0e95a2ac0407deae92adbe1ee585608fb8` | `82af1ad6504b6702c569dab209ad919f5ed549b2`（`contract=1`） |
| `flowcube-frontend` | `a8e822e64a772fa988482450cbac83a444dbefaef06a254e0599a95e25fee7fe` | `sha256:edee1cc57e823f9f1a3ff6e61ceaee44eb19aa30eb0f22103b9dab540354878e` | `82af1ad6504b6702c569dab209ad919f5ed549b2` |
| `flowcube-mysql` | `0851f73a4cb6b5ac3d8e7bcd96568c2b8b3362ab1738a7b2cdc0f18fd2612308` | `sha256:6cd09145362dfe6831b14545de3d5fd6cc75c37cfd6ef8561429c1fc73518b39` | —（`mysql:8.0.46`） |

- **磁盘与 IO（清理前后实测对比）**：
  - 清理前：根盘 `/dev/vda3`（49G）已用 `21,284 MB`（21G）、可用 `26,482 MB`（26G）、使用率 `45%`；17 个唯一镜像名义总计 `7.243GB`（含共享层）。
  - 清理后：根盘 `/dev/vda3` 已用 **`19,344 MB`（19G）**、可用 **`28,422 MB`（28G）**、使用率 **`41%`**，**实测净释放 `1,940 MB`（约 1.89 GiB）**。全程单连接复用、`ionice -c3 nice -n19 docker rmi` 逐项间隔 4 秒执行，每步前与完成后 `vmstat` `wa=0%`、`iostat` `%util=0.30%`、`aqu-sz=0.02`，三个核心容器 ID、启动时间与 `restarts=0` 完全未变，本机 `/api/ready` 与公网健康/三端版本复核全绿。
- **镜像留存与清理执行结论（`17 → 7` 个唯一镜像）**：
  - **保留集合（7 个唯一镜像）**：当前运行 `flowcube-backend:82af1ad...`（`sha256:65673a902df6b0b86cac272ff4ae8c0e95a2ac0407deae92adbe1ee585608fb8`）、`flowcube-frontend:82af1ad...`（`sha256:edee1cc57e823f9f1a3ff6e61ceaee44eb19aa30eb0f22103b9dab540354878e`）、当前数据库 `mysql:8.0.46`（`sha256:6cd09145362dfe6831b14545de3d5fd6cc75c37cfd6ef8561429c1fc73518b39`）、备份恢复演练 `scripts/restore-check.sh` 默认依赖的 `mysql:8.0` / `flowcube-mysql-current:8.0.45`（`sha256:a123df39bc7c56bb6e40f8e5ef90469cc191dd7afcbf6e0d618c61a12e225dde`）、发布页面门禁镜像 `mcr.microsoft.com/playwright:v1.55.0-noble`（`sha256:8a461db088d3b546203b41ea8496e497597bd0bc9a08a331ae5804c30a2a4c9e`），以及紧邻上一版 `51559bdd...` 前后端镜像（`sha256:6c7072b359c639324a33c2844166bf5ae22f880de38c24ec5269e0cd9e4b7bd0` / `sha256:47aa65ffd0f6af857efdc487cd706a205f79073401875124bb49a53a83aa41af`；注：本版已执行迁移 `310`，保留上一代镜像不代表可不经核验直接回退旧代码）。
  - **经用户确认已清理的无引用历史应用镜像（10 个唯一镜像，均成功移除）**：
    1. `sha256:9a3e6d8e79a6079e5762ae22d0fe945310cca9043d290389b0b41adebbe31b28`（`flowcube-backend:9190ba12...`，名义 666MB）— 已删除
    2. `sha256:8186d36ca32bcf7742defe929537db79b997b6e48d58a2421ee392c967835553`（`flowcube-frontend:9190ba12...`，名义 72.2MB）— 已删除
    3. `sha256:a353cf3836df86c105b96a7c44520eec821f83e8cde5342af4e3b996a15d09c7`（`flowcube-backend:bcca7ab0...`，名义 666MB）— 已删除
    4. `sha256:df700ad50e998ceeb837931f47cebdd61302673b739dbcfde58c7de82eea25c5`（`flowcube-frontend:bcca7ab0...`，名义 72.3MB）— 已删除
    5. `sha256:808f0f426bc90763a7b082056e9e4c4777ecdf89697128b80f249f455159d7d2`（`flowcube-backend:e0006f1f...`，名义 414MB）— 已删除
    6. `sha256:1b20574028317d6a8fc141433874e0212676de50dadfdb4968764686095abac7`（`flowcube-frontend:e0006f1f...`，名义 72.2MB）— 已删除
    7. `sha256:84d6bae8dbae89250bb244a5e30a84f6816f65eb2b87099b5a148fb781c8ed2f`（`flowcube-backend:2083aa74...`，名义 408MB）— 已删除
    8. `sha256:c411ae013d5bb759452f9ac716da62b5bdd601e6f2c1cc8e902c871e336424be`（`flowcube-frontend:2083aa74...`，名义 72.2MB）— 已删除
    9. `sha256:d8480cff66c3d0f6e7fd420d7c8d75338fb0d5352c4eb71a620289fd889e158b`（`flowcube-backend:c7bd25f8...`，名义 408MB）— 已删除
    10. `sha256:e31c7d7e411b8236ac7a31283682b3530d540b40a0ddc5c3680854ecb8786cbe`（`flowcube-frontend:c7bd25f8...`，名义 72.1MB）— 已删除

## 未验边界

- Windows 真机从旧版（`<=0.15.2`）自动检测 `0.15.3` 更新弹窗、后台下载、UAC 安装重启与实体标签机 ZPL 走纸待现场设备验证。
- Android PDA 真机下载安装 `0.15.3`（`versionCode 173`）、断网待核对队列恢复与现场扫码作业待真机验证。
