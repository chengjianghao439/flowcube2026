# v0.16.0 发布结果

2026 年 12 月 6 日（北京时间），极序 Flow v0.16.0 经**失败后恢复完成**三端（网页与后端、Android PDA、Windows 桌面端）正式上线。全程走**纯云端直传（未启动本机中转 `local-release-relay.py`、不经操作端代理传输任何产物）**，最终通过公网三端 **13/13 项**核对（含 Ed25519 验签、实际 EXE / APK 下载与 SHA-256 校验）。上一版为 v0.15.4。[新版说明](release-notes/0.16.0.md)

## 提交拆分与正式发布身份

- **业务功能与版本发布提交**：
  - `85f64ee38c6adacfdccfb0d834ab587312362a6a`（[PR #163](https://github.com/chengjianghao439/flowcube2026/pull/163)，采销协同全链路闭环、不含税移动加权成本、轻量指定账户开票/收票工作台、专业会计/固定资产/跨期补录下线、迁移 `315`–`319`、三端版本同步至 `0.16.0` / PDA `versionCode 175` 及更新说明）
  - `75896ddc945cbdd24f7bffd6492efcb60f659ee8`（[PR #164](https://github.com/chengjianghao439/flowcube2026/pull/164)，从尚未在生产执行的 `317_sale_loop_closure.sql` 移除 `CREATE TRIGGER`，改为在 `payments.service.js:create` 同事务回填 `party_ledger_events.party_id`，满足生产 MySQL `log_bin=ON` + `log_bin_trust_function_creators=0` 只读预检）
- **发布工具修复提交**：
  - `fde473c7b8748417c105981562ac15fe8aa180f4`（[PR #165](https://github.com/chengjianghao439/flowcube2026/pull/165)，将 `scripts/transfer-release-asset.sh` 分片 SCP 回退参数改为 `-o ControlMaster=no -o ControlPath=none`，避免 GitHub runner 上 `ControlPath` 超过 Linux 108 字节 `SUN_LEN` 限制）
- **最终正式应用发布提交（`v0.16.0` / 服务器 `/opt/flowcube` HEAD）**：`75896ddc945cbdd24f7bffd6492efcb60f659ee8`
- **远端 Tag**：`v0.16.0` → `75896ddc945cbdd24f7bffd6492efcb60f659ee8`
- **GitHub Release**：[v0.16.0](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.16.0)（`isDraft=false`，`isPrerelease=false`，2026-12-06 20:06:38 北京时间转正，附件 `FlowCube-Setup-0.16.0.exe` `117,711,307` 字节）

## 验收与工作流运行记录

| 检查项 | 状态与运行记录（北京时间 `+08:00`） |
|---|---|
| 同提交门禁（`75896dd`） | [Tests #47644732916](https://github.com/chengjianghao439/flowcube2026/actions/runs/47644732916)（成功，19:36:38 → 19:41:55）、[Security Scan #47644732956](https://github.com/chengjianghao439/flowcube2026/actions/runs/47644732956)（成功，19:36:38 → 19:37:15）、[Build Desktop Installer（main 验证）#47644732902](https://github.com/chengjianghao439/flowcube2026/actions/runs/47644732902)（成功，19:36:38 → 19:39:10） |
| 网页与后端 | [Deploy Browser App #47644738551](https://github.com/chengjianghao439/flowcube2026/actions/runs/47644738551)（成功，19:36:42 → 19:45:45；完成只读预检、备份、迁移 `315`–`319`、镜像加载切换与全量页面/受限账号烟雾门禁） |
| Android PDA | [Build PDA APK #47644740815](https://github.com/chengjianghao439/flowcube2026/actions/runs/47644740815)（成功，19:36:43 → 19:48:02，版本 `0.16.0`，`versionCode 175`，公网实下 APK `14,561,494` 字节，SHA-256 核验通过） |
| Windows 桌面正式发布（恢复复用原包，Tag `v0.16.0`） | [Build Desktop Installer #47647163338](https://github.com/chengjianghao439/flowcube2026/actions/runs/47647163338)（成功，20:04:00 → 20:06:48；复用原 tag 构建 run `#47645759066` 的原始 artifact `15985928325`，公网实下 EXE `117,711,307` 字节，SHA-256 `e1ed1dca0665c4d39ab30a7ac3e74be23c740db058b0fb72fefcb7e7581a86a3`，Ed25519 验签通过并转正 GitHub Release） |

### 前序失败运行保留记录（原记录完整保留未删除）

1. **首次部署尝试（SHA `85f64ee38c6adacfdccfb0d834ab587312362a6a`）**：
   - [Deploy Browser App #47642712533](https://github.com/chengjianghao439/flowcube2026/actions/runs/47642712533)（失败于前置检查）：只读预检发现未执行迁移 `317_sale_loop_closure.sql` 含 `CREATE TRIGGER`，因生产开启 binlog 且 `log_bin_trust_function_creators=0` 拒绝停写与迁移；原应用保持运行、未创建备份、未改数据库参数。
   - [Build PDA APK #47642715533](https://github.com/chengjianghao439/flowcube2026/actions/runs/47642715533)（失败于 `wait-browser`，未进入 `publish-pda`）。
   - 通过 PR #164 移除 317 触发器改为同事务回填后恢复通过。
2. **首次桌面 Tag 发布尝试（Tag `v0.16.0` / SHA `75896dd`）**：
   - [Build Desktop Installer #47645759066](https://github.com/chengjianghao439/flowcube2026/actions/runs/47645759066)（`build` 成功产出 artifact `15985928325`，`publish` 失败）：HTTPS 直拉超时（`curl_exit=28`，`45.4s`）回退 4 流分片 SCP 时，因 `ControlPath` 达 109 字节超过 Linux `SUN_LEN`（108 字节）上限立即退出 124。
   - 通过工具修复 PR #165 后，使用 `build-desktop.yml` 官方恢复入口（run `#47647163338`）直接复用原 artifact `15985928325` 一次发布成功。

## 耗时与传输路径记录

- **首次启动到最终验收总耗时**：`2026-12-06 19:14:06 +0800` 首次启动 `release:prod`，至 `2026-12-06 20:08:00 +0800` 完成 13/13 公网核验，总计 **53 分 54 秒**（含 2 次排查、PR #164/#165 修复及完整 CI）。
- **最终应用提交 `75896dd` 到最终验收耗时**：`2026-12-06 19:36:38 +0800 → 20:08:00 +0800`，总计 **31 分 22 秒**（含桌面工具修复 PR #165 与恢复复用原包发布）。
- **实际传输路径与操作端依赖**：全程**未启用操作端代理、未启动 `scripts/local-release-relay.py` 本机中转**，三端产物均由 GitHub Actions 纯云端直传 / 经 WireGuard 分片 SCP 交付至生产机。
- **线上验收**：`npm run release:verify -- --origin https://jixuflow.com` 通过 **13/13**（`latest.json=0.16.0`、Ed25519 双验签通过、`/api/app-update/latest=0.16.0`、`/api/pda/version=0.16.0 / versionCode=175`、`/api/health=ok`、EXE `117,711,307` 字节与 APK `14,561,494` 字节 SHA-256 一致）。

## 生产运行、镜像与磁盘盘点

- 服务器 `/opt/flowcube` HEAD 为 `75896ddc945cbdd24f7bffd6492efcb60f659ee8`；本机 `http://127.0.0.1:8080/api/ready` 返回 HTTP `200`，公网 `https://jixuflow.com/api/health` 与 `/api/ready` 均正常；三容器均 healthy 且 `restarts=0`。

| 容器 | 容器 ID | 镜像 ID | 说明 |
|---|---|---|---|
| `flowcube-backend` | `27d2c80ea99a` | `sha256:9f4fbb3c12de` | `flowcube-backend:75896ddc...`（447 MB，较上版 666 MB 瘦身 219 MB） |
| `flowcube-frontend` | `b9f97ad7bec0` | `sha256:e42e9b6640d5` | `flowcube-frontend:75896ddc...`（72.6 MB） |
| `flowcube-mysql` | `0851f73a4cb6` | `sha256:6cd09145362d` | `mysql:8.0.46`（799 MB，运行 3 天零重启） |

- **磁盘与 IO（清理前后实测对比）**：
  - 清理前（20:21:02）：根盘 `/dev/vda3`（49 GB）已用 `20,038 MB`、可用 `27,728 MB`、使用率 `42%`；`vmstat wa=0%`、`iostat %util=0.00%`、`aqu-sz=0.00`。
  - 清理后（20:21:26）：根盘 `/dev/vda3`（49 GB）已用 **`19,193 MB`**、可用 **`28,573 MB`**、使用率 **`41%`**，**实测净释放 `845 MB`**。全程单连接复用、`ionice -c3 nice -n19 docker rmi` 逐项间隔 4 秒执行，过程中 `vmstat wa` 最高 1%，完成后 `iostat %util=0.00%`、`aqu-sz=0.00`；三个核心容器 ID、启动时间与 `restarts=0` 完全未变，本机 `/api/ready` 与公网 `/api/health`、`/api/ready` 复核全绿。
- **镜像留存与清理执行结论（`11 → 7` 个唯一镜像）**：
  - **保留集合（7 个唯一镜像）**：
    - 当前运行：`flowcube-backend:75896ddc...`（`sha256:9f4fbb3c12de`，447 MB）、`flowcube-frontend:75896ddc...`（`sha256:e42e9b6640d5`，72.6 MB）
    - 紧邻上一正式版 `v0.15.4`：`flowcube-backend:56473ad...`（`sha256:5f8c19209453`，666 MB）、`flowcube-frontend:56473ad...`（`sha256:5477790f8184`，72.6 MB；注：本版已执行迁移 `315`–`319`，仅作历史镜像留存，不可不经核验直接回退）
    - 基础设施依赖 3 个：`mysql:8.0.46`（`sha256:6cd09145362d`，799 MB）、`mysql:8.0` / `flowcube-mysql-current:8.0.45`（`sha256:a123df39bc7c`，786 MB）、`mcr.microsoft.com/playwright:v1.55.0-noble`（`sha256:8a461db088d3`，2.65 GB）
  - **经用户确认已清理的无引用镜像（4 个唯一镜像，均成功移除）**：
    1. `sha256:b76178a99157`（`flowcube-frontend:85f64ee3...`，本次前置失败尝试镜像，72.6 MB）— 已删除
    2. `sha256:f8abc5e888c7`（`flowcube-backend:85f64ee3...`，本次前置失败尝试镜像，447 MB）— 已删除
    3. `sha256:edee1cc57e82`（`flowcube-frontend:82af1ad6...`，两代前 v0.15.3 镜像，72.8 MB）— 已删除
    4. `sha256:65673a902df6`（`flowcube-backend:82af1ad6...`，两代前 v0.15.3 镜像，666 MB）— 已删除

## 未验边界

- Windows 真机从旧版（`<=0.15.4`）自动检测 `0.16.0` 更新弹窗、后台下载、Ed25519 验签、UAC 安装重启，以及新功能（轻量指定账户开票/收票工作台、采销协同与财务全闭环页面交互）待现场设备验收。
- Android PDA 真机下载安装 `0.16.0`（`versionCode 175`）及现场扫码收货/上架/退货/盘点链路待真机验收。
