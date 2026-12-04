# v0.15.4 发布结果

2026 年 12 月 4 日（北京时间），极序 Flow v0.15.4 经**失败后恢复完成**三端（网页与后端、Android PDA、Windows 桌面端）正式上线。最终发布提交 `56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23` 通过**纯云端直传（未启动本机中转 `local-release-relay.py`、不经操作端代理传输任何产物）一次成功**完成部署，并通过公网三端 12/12 项核对（含实际 EXE / APK 下载与 SHA-256 校验）。上一版为 v0.15.3。[新版说明](release-notes/0.15.4.md)

## 提交拆分与正式发布身份

- **业务功能与版本发布提交**：
  - 前序已合入 `main` 的 7 个 PR：`#152`（`0a86ead` Wave 1–4 体检与迁移 `311`）、`#153`（`a2edc5b` 去超收与逐箱核对发货等 P0 修复）、`#154`（`2024b1b` Stage 2 PR-A）、`#155`（`ca5031a` Stage 2 PR-B PDA 现场作业闭环升级）、`#156`（`5583063` Round-2 PR-1 Excel 安全与小满 2.0 修复）、`#157`（`145ab6a` Round-2 PR-2 供应链与权限矩阵闭环）、`#158`（`e7a06e2` Round-2 PR-3 财务口径、迁移 `312` 与原生闭环）
  - 本次整合发布 PR：`6f7a0dae8eb7e3f366f8be060223b00d6383051d`（[PR #159](https://github.com/chengjianghao439/flowcube2026/pull/159)，合入全端浅/暗双主题、发货装箱单、系统设置与公司信息拆分、个人资料与头像上传、桌面窗口记忆与防任务栏遮挡、迁移 `313`/`314`、三端版本同步至 `0.15.4` / PDA `versionCode 174` 及更新说明）
- **发布门禁脚本修复提交**：`56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23`（[PR #160](https://github.com/chengjianghao439/flowcube2026/pull/160)，对齐 `scripts/smoke-pages.node.js` 受限账号授权对照页至 `/inbound-tasks` 并新增断言 `/inbound-tasks/new` 对仅持查看权的受限账号返回 403，同步更新 `tests/browser-smoke-live.test.js` 与 `tests/smoke-credentials.test.js`）
- **最终正式发布提交（`main` / `v0.15.4`）**：`56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23`
- **远端 Tag**：`v0.15.4` → `56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23`
- **GitHub Release**：[v0.15.4](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.15.4)（`isDraft=false`，`isPrerelease=false`，2026-12-04 10:49:24 北京时间转正）

## 验收与工作流运行记录

| 检查项 | 状态与运行记录（北京时间 `+08:00`） |
|---|---|
| 同提交门禁（`56473ad`） | [Tests #47251694145](https://github.com/chengjianghao439/flowcube2026/actions/runs/47251694145)（成功，10:27:19 → 10:33:24）、[Security Scan #47251694138](https://github.com/chengjianghao439/flowcube2026/actions/runs/47251694138)（成功，10:27:19 → 10:28:13）、[Build Desktop Installer（main 验证）#47251694166](https://github.com/chengjianghao439/flowcube2026/actions/runs/47251694166)（成功，10:27:19 → 10:31:03） |
| 网页与后端 | [Deploy Browser App #47251702078](https://github.com/chengjianghao439/flowcube2026/actions/runs/47251702078)（成功，10:27:23 → 10:41:44；完成镜像核验加载、备份、全量页面与受限账号权限烟雾门禁并恢复上线；迁移 311–314 已在首次部署窗口执行完成） |
| Android PDA | [Build PDA APK #47251705669](https://github.com/chengjianghao439/flowcube2026/actions/runs/47251705669)（成功，10:27:24 → 10:42:54，版本 `0.15.4`，`versionCode 174`，公网实下 APK `14,557,295` 字节，SHA-256 `4ff3c2e409d82ebb9a71c29f2ff2d97e6564b3a7a35c0f9f524b50ab4977a2f`） |
| Windows 桌面正式发布（Tag `v0.15.4`） | [Build Desktop Installer #47253747618](https://github.com/chengjianghao439/flowcube2026/actions/runs/47253747618)（成功，10:43:06 → 10:49:27，公网实下 EXE `117,715,647` 字节，SHA-256 `41e2c0db1990b1db2f8bf9a980693902ac625a791dd7cb9dd0d502206c015cf3`） |

### 前序失败运行保留记录（原记录完整保留未删除）

- **首次部署尝试（SHA `6f7a0dae8eb7e3f366f8be060223b00d6383051d`）**：
  - [Deploy Browser App #47247870423](https://github.com/chengjianghao439/flowcube2026/actions/runs/47247870423)（失败）：已完成迁移前备份 create/verify（`pre-migrate-6f7a0dae8eb7e3f366f8be060223b00d6383051d-RxnOAAJz`）、成功执行迁移 `311`–`314`、容器健康启动及主账号全部 27 个页面烟雾；在最后一条受限账号权限对照检查失败（`PR #157` 已将 `/inbound-tasks/new` 收紧为 `inbound.order.create`，旧门禁脚本仍用 `/inbound-tasks/new` 作为仅持查看权的受限账号授权对照页），按发布约束立即停止 `backend` / `frontend` 保持停写、未自动回滚旧镜像与数据。
  - [Build PDA APK #47247874362](https://github.com/chengjianghao439/flowcube2026/actions/runs/47247874362)（失败于 `wait-browser`，未进入 `publish-pda`）。
  - 通过 PR #160 向前修复后，由上述 `56473ad` 运行全绿恢复完成。

## 耗时与传输路径记录

- **首次启动到最终验收总耗时**：`2026-12-04 09:57:50 +0800` 首次在 `6f7a0dae` 启动发布编排，至 `2026-12-04 10:50:09 +0800` 完成全部三端上线与 12/12 校验，总计 **52 分 19 秒**（含失败排查、PR #160 修复与全量 42 项 CI）。
- **最终提交 `56473ad` 纯云端发布耗时**：`2026-12-04 10:27:19 +0800 → 10:50:09 +0800`，总计 **1,364 秒（22 分 44 秒）**，一次全绿通过。
- **实际传输路径与操作端依赖**：全程**未启用操作端代理、未启动 `scripts/local-release-relay.py` 本机中转**，三端产物均由 GitHub Actions 纯云端直传/经 WireGuard 分片 SCP 交付至生产机。
- **线上验收**：`npm run release:prod` 内置核验通过 **12/12**（`latest.json=0.15.4`、`/api/app-update/latest=0.15.4`、`/api/pda/version=0.15.4 / versionCode=174`、`/api/health=ok`、`/api/ready=ready`，公网实下 EXE 与 APK 字节数及 SHA-256 完全一致）。

## 生产运行、镜像与磁盘盘点

- 服务器 `/opt/flowcube` HEAD 为 `56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23`；本机 `http://127.0.0.1:8080/api/ready` 与公网 `https://jixuflow.com/api/ready` 均返回 `ready`；三个核心容器均健康运行（`restarts=0`），无残留停止容器。

| 容器 | 容器 ID | 镜像 ID | OCI Revision / 说明 |
|---|---|---|---|
| `flowcube-backend` | `cc9f9eb0079a0d9c8c19469cd49d71d7b7b9c06290db475ccb11896cf5df136a` | `sha256:5f8c1920945349b9a9c145c0037321946f65c2c87a3fb4ba63c22bf2c9250c08` | `56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23` |
| `flowcube-frontend` | `81804382a1654c777a586c17d19794e4f792d61d3c8d477ee40826ce23cc41b8` | `sha256:5477790f8184df51c0fd0519400680c4f37233cbf7b8333b614a9a0a49c4a931` | `56473adcf7e9ae1a8aee9b22b9ee6e965cfdaf23` |
| `flowcube-mysql` | `0851f73a4cb6b5ac3d8e7bcd96568c2b8b3362ab1738a7b2cdc0f18fd2612308` | `sha256:6cd09145362dfe6831b14545de3d5fd6cc75c37cfd6ef8561429c1fc73518b39` | —（`mysql:8.0.46`） |

- **磁盘与 IO（清理前后实测对比）**：
  - 清理前：根盘 `/dev/vda3`（49G）已用 `20,469 MB`（20G）、可用 `27,297 MB`（27G）、使用率 `43%`；`vmstat wa=0%`、`iostat %util=0.00%`、`aqu-sz=0.00`。
  - 清理后：根盘 `/dev/vda3`（49G）已用 **`19,394 MB`（19G）**、可用 **`28,372 MB`（28G）**、使用率 **`41%`**，**实测净释放 `1,075 MB`（约 1.05 GiB）**。全程单连接复用、`ionice -c3 nice -n19 docker rmi` 逐项间隔 4 秒执行，每步后 `vmstat wa=0%`，完成后 `iostat %util=0.50%`、`w_await=0.20ms`、`aqu-sz=0.00`；三个核心容器 ID、启动时间与 `restarts=0` 完全未变，本机 `/api/ready` 与公网 `/api/health`、`/api/ready` 复核全绿。
- **镜像留存与清理执行结论（`11 → 7` 个唯一镜像）**：
  - **保留集合（7 个唯一镜像）**：
    - 当前运行：`flowcube-backend:56473ad...`（`sha256:5f8c1920...`）、`flowcube-frontend:56473ad...`（`sha256:5477790f...`）
    - 紧邻上一正式版 `v0.15.3`：`flowcube-backend:82af1ad...`（`sha256:65673a90...`）、`flowcube-frontend:82af1ad...`（`sha256:edee1cc5...`；注：本版已执行迁移 `311`–`314`，保留镜像不代表可不经核验直接回退旧代码）
    - 基础设施依赖 3 个：`mysql:8.0.46`（`sha256:6cd09145...`）、`mysql:8.0` / `flowcube-mysql-current:8.0.45`（`sha256:a123df39...`，供备份恢复演练）、`mcr.microsoft.com/playwright:v1.55.0-noble`（`sha256:8a461db0...`，发布页面门禁）
  - **经用户确认已清理的无引用镜像（4 个唯一镜像，均成功移除）**：
    1. `sha256:ea7b850e6f8d04a10dc9db8d09556cf3271197e398e4243dae00ceecc7b7cb29`（`flowcube-backend:6f7a0dae...`，本次失败尝试镜像，名义 666MB）— 已删除
    2. `sha256:4211ae8f3cbb97d995999be35ebfb4dfe20c2fea136b551bdc23124016ddc8d4`（`flowcube-frontend:6f7a0dae...`，本次失败尝试镜像，名义 72.6MB）— 已删除
    3. `sha256:6c7072b359c639324a33c2844166bf5ae22f880de38c24ec5269e0cd9e4b7bd0`（`flowcube-backend:51559bdd...`，两代前历史镜像，名义 666MB）— 已删除
    4. `sha256:47aa65ffd0f6af857efdc487cd706a205f79073401875124bb49a53a83aa41af`（`flowcube-frontend:51559bdd...`，两代前历史镜像，名义 72.2MB）— 已删除

## 未验边界

- Windows 真机从旧版（`<=0.15.3`）自动检测 `0.15.4` 更新弹窗、后台下载、Ed25519 验签、UAC 安装重启、窗口最大化防任务栏遮挡与实体标签机 ZPL 走纸待现场设备验证。
- Android PDA 真机下载安装 `0.15.4`（`versionCode 174`，瘦身至 14.55MB）、浅暗主题状态栏同步、盲扫上架、库内移库、按商品查库位、逐箱核对发货与弱网重连待真机验证。
