# v0.16.1 发布结果

2026 年 12 月 7 日（北京时间），极序 Flow v0.16.1 **正常一次成功**完成三端（网页与后端、Android PDA、Windows 桌面端）正式上线。全程走**纯云端直传（未启动本机中转 `local-release-relay.py`、不经操作端代理传输任何产物）**，最终通过公网三端 **13/13 项**核对（含 Ed25519 双端点验签、实际 EXE / APK 下载与 SHA-256 校验），并完成生产离线备份恢复演练实测与镜像/磁盘盘点。上一版为 v0.16.0。[新版说明](release-notes/0.16.1.md)

## 提交拆分与正式发布身份

- **业务与加固提交**：
  - `109ca08a`（[PR #167](https://github.com/chengjianghao439/flowcube2026/pull/167)，一轮全系统审查三批加固：桌面清单离线验签 fail-closed、小满安全与权限收口、HR 工资权限解耦迁移 `320`、`operation_requests` 分批清理、工作区文档瘦身、事务/锁序抽取与 CI tmpfs 提速）
  - `d85b739f`（[PR #168](https://github.com/chengjianghao439/flowcube2026/pull/168)，二轮全系统审查 P0/P1 收口：财务开票/工资/授信幂等防重与锁序加固、容器拆分/改单锁序统一、小满清理下线会计工具与 R2 刷新联动、PDA 登录限流与连点防重、桌面签名环境变量防覆盖、MySQL binlog 过期与日志修剪，以及 `scripts/restore-check.sh` 复用本机 MySQL 镜像离线演练修复）
- **版本发布提交（`v0.16.1` / 服务器 `/opt/flowcube` HEAD）**：`3650d47a44a340303e5b33d650c3096a7d8420ec`（[PR #179](https://github.com/chengjianghao439/flowcube2026/pull/179)，三端版本统一至 `0.16.1`、PDA `versionCode` `175 → 176`、新增 `docs/release-notes/0.16.1.md` 与官网更新列表 `frontend/src/pages/landing/updates.ts`）
- **远端 Tag**：`v0.16.1` → `3650d47a44a340303e5b33d650c3096a7d8420ec`
- **GitHub Release**：[v0.16.1](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.16.1)（`isDraft=false`，`isPrerelease=false`，2026-12-07 16:33:45 北京时间转正，附件 `FlowCube-Setup-0.16.1.exe` `117,713,419` 字节）

## 验收与工作流运行记录

| 检查项 | 状态与运行记录（北京时间 `+08:00`） |
|---|---|
| 同提交门禁（`3650d47a`） | [Tests #47773839525](https://github.com/chengjianghao439/flowcube2026/actions/runs/47773839525)（成功，15:41:11 → 15:47:21）、[Security Scan #47773839608](https://github.com/chengjianghao439/flowcube2026/actions/runs/47773839608)（成功，15:41:11 → 15:42:07）、[Build Desktop Installer（main 验证）#47773839463](https://github.com/chengjianghao439/flowcube2026/actions/runs/47773839463)（成功，15:41:11 → 15:43:43） |
| 网页与后端 | [Deploy Browser App #47775900884](https://github.com/chengjianghao439/flowcube2026/actions/runs/47775900884)（一次成功，15:56:11 → 16:25:19，含约 13 分钟排队；完成只读预检、备份、迁移 `320`、镜像加载切换与全量页面/受限账号烟雾门禁） |
| Android PDA | [Build PDA APK #47775904124](https://github.com/chengjianghao439/flowcube2026/actions/runs/47775904124)（一次成功，15:56:13 → 16:26:29，版本 `0.16.1`，`versionCode 176`，公网实下 APK `14,561,494` 字节，SHA-256 核验通过） |
| Windows 桌面正式发布（Tag `v0.16.1`） | [Build Desktop Installer #47780423820](https://github.com/chengjianghao439/flowcube2026/actions/runs/47780423820)（一次成功，16:26:51 → 16:33:48；公网实下 EXE `117,713,419` 字节，SHA-256 `39b9d050b9cab2b7c3bf2c1593d5292f155b962fb302209b2d0b654faef2f1a7`，Ed25519 双端点验签通过并转正 GitHub Release） |

## 耗时与传输路径记录

- **首次启动到最终验收总耗时**：`2026-12-07 15:56:08 +0800` 启动 `npm run release:prod`，至 `2026-12-07 16:34:07 +0800` 完成 13/13 公网核验，总计 **37 分 59 秒（2279 秒）**。
  - 其中约 **13 分钟**为队列等待（15:44 例行 Dependabot 批量创建依赖升级 PR 占满免费并发槽，16:09 取消排队中的 28 条 Dependabot CI 运行后发布作业立即起跑）；实际三端构建、传输、迁移、门禁与验收合计约 **25 分钟**。
- **实际传输路径与操作端依赖**：全程**未启用操作端代理、未启动 `scripts/local-release-relay.py` 本机中转**，三端产物均由 GitHub Actions 纯云端直传 / 经 WireGuard 分片 SCP 交付至生产机。
- **线上验收**：`npm run release:verify -- --origin https://jixuflow.com` 通过 **13/13**（`latest.json=0.16.1`、Ed25519 双端点验签通过、`/api/app-update/latest=0.16.1`、`/api/pda/version=0.16.1 / versionCode=176`、`/api/health=ok`、EXE `117,713,419` 字节与 APK `14,561,494` 字节 SHA-256 一致）。

## 生产运行、恢复演练与镜像磁盘盘点

- **运行态与恢复演练验收**：
  - 服务器 `/opt/flowcube` HEAD 为 `3650d47a44a340303e5b33d650c3096a7d8420ec`；本机 `http://127.0.0.1:8080/api/ready` 返回 HTTP `200`，公网 `/api/health` 正常；三容器均 healthy 且 `restarts=0`。
  - 发版后于 `2026-12-07 16:35:19` 在生产机实测 `bash /opt/flowcube/scripts/restore-check.sh`：脚本自动复用本机 `flowcube-mysql` 镜像 ID（`sha256:6cd09145362d...`）在关网临时容器完成离线演练，**25 秒一次通过**（完整导入当日备份 `flowcube_20261207_020002.sql.gz`，恢复表数 `186` ≥ 阈值 `183`，5 张关键表抽查均通过，自动回收临时容器与演练卷，并将 `.restore-check.status.json` 更新为 `passed`）。

| 容器 | 容器 ID | 镜像 ID | 说明 |
|---|---|---|---|
| `flowcube-backend` | `d30fa9f99f65` | `sha256:fe9918d3cba3` | `flowcube-backend:3650d47a...`（447 MB） |
| `flowcube-frontend` | `8bf4952e67c8` | `sha256:04a912a3ff66` | `flowcube-frontend:3650d47a...`（72.7 MB） |
| `flowcube-mysql` | `0851f73a4cb6` | `sha256:6cd09145362d` | `mysql:8.0.46`（799 MB，运行 4 天零重启） |

- **磁盘与 IO 基线（2026-12-07 16:34:45 只读盘点）**：
  - 根盘 `/dev/vda3`（50,018 MB）已用 `19,423 MB`、可用 `28,343 MB`、使用率 **`41%`**；主机负载 `0.15, 0.29, 0.35`，`vmstat wa=0%`，`iostat %util=0.10%`、`aqu-sz=0.00`。
- **镜像留存与待确认清理清单（共 9 个唯一镜像：在用 3 / 未被容器引用 6，本次仅只读盘点，未删除任何镜像）**：
  - **建议保留（7 个唯一镜像）**：
    - 当前运行 `v0.16.1`：`flowcube-backend:3650d47a...`（`sha256:fe9918d3cba3`，447 MB）、`flowcube-frontend:3650d47a...`（`sha256:04a912a3ff66`，72.7 MB）
    - 紧邻上一正式版 `v0.16.0`：`flowcube-backend:75896ddc...`（`sha256:9f4fbb3c12de`，447 MB）、`flowcube-frontend:75896ddc...`（`sha256:e42e9b6640d5`，72.6 MB；注：本版已执行迁移 `320`，仅作历史镜像留存，不可不经核验直接回退）
    - 基础设施依赖 3 个：`mysql:8.0.46`（`sha256:6cd09145362d`，799 MB）、`mysql:8.0` / `flowcube-mysql-current:8.0.45`（`sha256:a123df39bc7c`，786 MB）、`mcr.microsoft.com/playwright:v1.55.0-noble`（`sha256:8a461db088d3`，2.65 GB）
  - **待确认可选清理候选（2 个唯一镜像，均为两代前 `v0.15.4` 历史镜像，合计约 739 MB；当前磁盘 41% 充裕，暂未删除）**：
    1. `sha256:5477790f8184`（`flowcube-frontend:56473adc...`，72.6 MB）
    2. `sha256:5f8c19209453`（`flowcube-backend:56473adc...`，666 MB）

## 未验边界

- Windows 真机从旧版（`<=0.16.0`）自动检测 `0.16.1` 更新弹窗、后台下载、Ed25519 验签、UAC 安装重启，以及小满悬浮球上下文隔离与审批后列表自动刷新待现场设备验收。
- Android PDA 真机下载安装 `0.16.1`（`versionCode 176`）及现场扫码登录、库内移库防连点与待处理列表联动刷新待真机验收。
