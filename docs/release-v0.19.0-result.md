# 极序 Flow v0.19.0 发布记录

[正式版本](https://github.com/chengjianghao439/flowcube2026/releases/tag/v0.19.0) · [客户更新说明](release-notes/0.19.0.md)

发布提交为 `2056a6374b5dac1c82dd2871d4f2c3e9a7a103bd`。以下为当次发布的历史验收记录。

2026 年 12 月 14 日（北京时间）完成三端发布，PDA 版本序号由 179 升至 180。变更见 [#185](https://github.com/chengjianghao439/flowcube2026/pull/185)。首轮合并检查暴露浏览器安装命令路径问题，修正后测试和安全检查通过。生产发布首次执行成功。

| 核对项 | 结果 |
| --- | --- |
| 主线 | [测试](https://github.com/chengjianghao439/flowcube2026/actions/runs/49155008442)、[安全检查](https://github.com/chengjianghao439/flowcube2026/actions/runs/49155008550)、[Windows 验证构建](https://github.com/chengjianghao439/flowcube2026/actions/runs/49155008553) 通过 |
| 正式发布 | [网页与后端](https://github.com/chengjianghao439/flowcube2026/actions/runs/49155045675)、[PDA](https://github.com/chengjianghao439/flowcube2026/actions/runs/49155048140)、[Windows 正式包](https://github.com/chengjianghao439/flowcube2026/actions/runs/49158673694) 通过 |
| 备份与升级 | 迁移前备份创建和校验通过，343 至 355 共 13 项升级完成 |
| 安装包 | 首验及复验各通过 19 项，包含清单验签与两个安装包的实际下载和摘要校验 |
| 运维收尾 | 以独立脚本清理 v0.17.1 两个无引用应用镜像，保留当前版、v0.18.0 和必要镜像，三个服务均健康 |

首次线上验收于 04:27 完成，04:29 复验完成。应用镜像和 Windows 安装包改用 WireGuard 分片 SCP 传输，PDA 使用 HTTPS。原始结果 `cb8bb11a` 和运维证据已私下归档。真机安装、扫码、实际打印及本版备份恢复演练尚未验证。
