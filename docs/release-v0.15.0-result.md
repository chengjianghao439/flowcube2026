# v0.15.0 发布结果

2026 年 11 月 29 日（北京时间），网页与后端、Android PDA 及 Windows 桌面端**正常一次成功**完成正式发布，并通过公网三端 12/12 项核对（含实际安装包下载与 SHA-256 校验）。上一版为 v0.14.9。[新版说明](release-notes/0.15.0.md)

## 发布版本与验收

- **合入提交（`main` / `v0.15.0`）**：`bcca7ab09d0123344ceda09f29f31732914c139f`（[PR #132](https://github.com/chengjianghao439/flowcube2026/pull/132)，PR 门禁 38/38 全绿）
- **远端 Tag**：`v0.15.0` → `bcca7ab09d0123344ceda09f29f31732914c139f`
- **GitHub Release**：[v0.15.0](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.15.0)（`isDraft=false`，2026-11-29 06:34:42 北京时间转正）

| 检查项 | 状态与运行记录 |
|---|---|
| 同提交门禁 | [Tests #46193303374](https://github.com/chengjianghao439/flowcube2026/actions/runs/46193303374)（成功，05:46:43 → 06:01:50）、[Security Scan #46193303393](https://github.com/chengjianghao439/flowcube2026/actions/runs/46193303393)（成功，05:46:43 → 05:47:53）、[Build Desktop Installer（main 验证）#46193303412](https://github.com/chengjianghao439/flowcube2026/actions/runs/46193303412)（成功，05:46:43 → 05:49:33） |
| 网页与后端 | [Deploy Browser App #46193343482](https://github.com/chengjianghao439/flowcube2026/actions/runs/46193343482)（一次成功，05:47:11 → 06:06:44，执行迁移 305/306/307/308 及页面门禁） |
| PDA | [Build PDA APK #46193345721](https://github.com/chengjianghao439/flowcube2026/actions/runs/46193345721)（一次成功，05:47:12 → 06:13:50，版本 `0.15.0`，`versionCode 170`，公网实下 APK `20,165,191` 字节，SHA-256 `dcc80913e533e74aa531b684bd2f56c9e6f692718f53f125a75c079f4a4759c0`） |
| Windows 桌面正式发布（Tag `v0.15.0`） | [Build Desktop Installer #46195608724](https://github.com/chengjianghao439/flowcube2026/actions/runs/46195608724)（一次成功，06:14:00 → 06:34:46，公网实下 EXE `117,728,701` 字节，SHA-256 `57914dfc0c85f9d442f8c73e0c36aa3d7b6e0b6bed131f453918d74ceacddf8b`） |

## 耗时与传输路径记录

- **首次启动到最终核验总耗时**：`2026-11-29 05:47:03` 启动 `npm run release:prod`；三端核心发布及内置 12/12 线上核对用时 **2,926 秒（48 分 46 秒）**，含中转进程收尾全命令结束于 `07:05:10`（端到端 78 分 07 秒）。本轮无失败重跑。
- **实际传输路径与操作端依赖**：`{"pda": "relay", "image": "direct", "desktop": "direct"}`。本机代理（`HTTPS_PROXY=http://127.0.0.1:7897`）在线自动中转了 PDA 原包；网页镜像与 Windows 桌面安装包均通过 CI 直传通道送达并通过服务端 SHA-256 校验。因 PDA 交付依赖本机在线代理中转，本次发布属于操作端在线自动中转，不构成脱离个人电脑的托管链路验收。
- **线上验收**：发布入口内验收与独立执行 `npm run release:verify -- --origin https://jixuflow.com` 均通过 **12/12**（`latest.json=0.15.0`、`/api/app-update/latest=0.15.0`、`/api/pda/version=0.15.0 / versionCode=170`、`/api/health=ok`，及 EXE / APK 实际下载 SHA-256 一致）。

## 生产运行、镜像与磁盘盘点

- 本机 `http://127.0.0.1:8080/api/ready` 返回 `ready`，公网 `https://jixuflow.com/api/health` 返回 `ok`；三个核心容器均正常运行且无重启（`restarts=0`），无残留停止容器。

| 容器 | 容器 ID | 镜像 ID | OCI Revision |
|---|---|---|---|
| `flowcube-backend` | `dfbade224a047782e87799fdc5ec5861f3b8fb7fcfecfe2e1265be30af41e133` | `sha256:a353cf3836df86c105b96a7c44520eec821f83e8cde5342af4e3b996a15d09c7` | `bcca7ab09d0123344ceda09f29f31732914c139f` |
| `flowcube-frontend` | `cba666931b55e6cb18d6934b5391af17efbd64d749461d9bdff965a735a7ce67` | `sha256:df700ad50e998ceeb837931f47cebdd61302673b739dbcfde58c7de82eea25c5` | `bcca7ab09d0123344ceda09f29f31732914c139f` |
| `flowcube-mysql` | `0851f73a4cb6b5ac3d8e7bcd96568c2b8b3362ab1738a7b2cdc0f18fd2612308` | `sha256:6cd09145362dfe6831b14545de3d5fd6cc75c37cfd6ef8561429c1fc73518b39` | —（MySQL 8.0.46） |

- **磁盘与 IO**：根盘 `/dev/vda3`（49G）已用 **19G**、可用 **28G**、使用率 **41%**；`vmstat` 观测 `wa=0%`，系统负载 `0.00`，云盘 IO 处于空闲健康状态。
- **镜像留存结论**：服务器当前仅 **11** 个唯一镜像 ID，空间余量充足。本轮未执行任何删除，全部保留（当前版本、MySQL 及门禁/留存镜像保持原状；后续如需清理历史无引用镜像，须先逐项核实恢复证据与兼容性并取得明确确认后，再按低 IO 分批约束执行）。

## 未验边界

- Windows 实机从旧版自动弹出更新提示、后台下载与 UAC 确认安装、重启后版本核对及新版深蓝图标展示待现场验证。
- Android PDA 真机安装升级（`0.15.0 / versionCode 170`）、桌面图标与硬件扫码广播待现场验证。
- 实体打印机走纸及数据库备份恢复演练待现场验证。
