# 智能关机（fnos-app-shutdown）

飞牛 fnOS Native 应用：在设定的夜间工作阶段内（默认 23:00–08:00），经 CPU、负载、在线用户、SSH、磁盘 IO、网络等空闲检查全部通过后自动关机。采用官方统一网关访问模型，通过 Unix Socket 接入 NAS 登录态，不直接暴露应用端口。

应用（Web 配置/状态/日志）与 root 执行器（cron 触发、真正执行关机判定）完全经文件系统原子通信，协作契约见 [docs/CONTRACT.md](docs/CONTRACT.md)——所有跨端行为以契约为准，改动先改契约再实现。

> [!IMPORTANT]
> **升级提示：**已完成旧版部署的设备，升级到 `v1.2.0` 及以上版本后由执行器自动验签更新并补齐日志清理权限，无需为日志清理重复部署。首次安装、尚未完成部署或首次启用 RTC 计划开机时，请按「部署」页引导执行「一键部署 / 升级」。

## 功能

- 开机计划页：RTC 支持检测、多设备选择、每天/工作日/周末/指定星期计划、备注、启停、重复检测和未来 7 天预览
- RTC 闹钟独占锁、读回校验、失败恢复、外部闹钟保留/明确接管、正常关机前同步；闹钟准备失败时暂停智能关机
- 定时重启：多计划、每天/工作日/周末/指定星期、独立启停、备注和未来 7 天预览；默认关闭，到点直接重启，不继承智能关机空闲检查

- 工作阶段 + 15 项空闲检查项（CPU、负载、在线用户、SSH 会话、磁盘 IO、网络收发、最小运行时长、SMB 会话、TCP 会话、下载连接、虚拟机、进程、磁盘擦洗、主机在线、日历规则），逐项开关/阈值可配
- 部署向导：执行器一键部署命令、四态健康检测（正常/未部署/版本过旧/运行异常）
- 运行日志按月滚动、按「次」分组展示，支持日期、运行结果筛选、关键字高亮、滚动加载；正常时段外、停用、跳过及正常轮询不写日志，保留心跳、异常与实际终态摘要
- 日志支持确认后按当前日期、结果与有效关键词清空，包含未加载记录；已完成 v1.0.6 部署的设备随执行器验签更新自动补齐受限清理权限，无需重复部署
- 反馈与进度：提交反馈和附件、查看修复版本与处理时间线、补充说明及确认解决（需先在统一后台登记应用，见 [接入说明](docs/FEEDBACK_SERVICE.md)）
- 「主机在线」可选将明确的路由不可达视为离线，适用于路由器先关机的场景；默认关闭
- 今晚跳过（skip.json fail-safe）、手动检测当前是否满足关机条件
- 明亮/暗黑双主题

## 交流反馈

QQ 群：`657153308`。欢迎扫码加入，交流使用经验、反馈问题和建议。

<img src="snapshots/qq.jpg" alt="FN 智能关机 QQ 群二维码，群号 657153308" width="360" />

## 应用海报

电脑、手机、平板各 5 张海报，统一存放在 `snapshots` 目录；[查看完整海报文档](docs/SCREENSHOTS.md)。

### 电脑

![电脑运行状态海报](snapshots/pc/01-status.png)

| 关机策略 | 开机计划 |
| --- | --- |
| ![电脑关机策略海报](snapshots/pc/02-settings.png) | ![电脑开机计划海报](snapshots/pc/03-wake.png) |

| 运行日志 | 逐项检测 |
| --- | --- |
| ![电脑运行日志海报](snapshots/pc/04-logs.png) | ![电脑逐项检测海报](snapshots/pc/05-checks.png) |

### 手机

![手机运行状态海报](snapshots/mobile/01-status.png)

| 关机策略 | 开机计划 |
| --- | --- |
| ![手机关机策略海报](snapshots/mobile/02-settings.png) | ![手机开机计划海报](snapshots/mobile/03-wake.png) |

| 运行日志 | 逐项检测 |
| --- | --- |
| ![手机运行日志海报](snapshots/mobile/04-logs.png) | ![手机逐项检测海报](snapshots/mobile/05-checks.png) |

### 平板

![平板运行状态海报](snapshots/tablet/01-status.png)

| 关机策略 | 开机计划 |
| --- | --- |
| ![平板关机策略海报](snapshots/tablet/02-settings.png) | ![平板开机计划海报](snapshots/tablet/03-wake.png) |

| 运行日志 | 逐项检测 |
| --- | --- |
| ![平板运行日志海报](snapshots/tablet/04-logs.png) | ![平板逐项检测海报](snapshots/tablet/05-checks.png) |

## 环境要求

- Node.js 22、npm
- 用于安装测试的 fnOS 设备
- `fnpack 1.3.3`，可通过项目命令下载
- 设备端 `appcenter-cli`，用于脚本化安装测试

## 快速开始

```bash
npm ci
npm run dev
```

本地访问：

```text
http://127.0.0.1:3333/app/fnos-app-shutdown/
```

开发模式同时启动 Nitro 和 Vite，前端与 API 都使用网关前缀，尽早模拟安装后的路径行为。
端口被占用时可使用 `APP_PORT=3350 WEB_PORT=3351 npm run dev`。

## 配置

应用元数据集中在 `template.config.json`：

- `appName`：应用唯一标识（`fnos-app-shutdown`）
- `gatewayPrefix`：必须使用 `/app/{appName}` 或其子路径
- `gatewaySocket`：安装目录下的 Unix Socket 文件名
- `runtimeDependency`：默认 `nodejs_v22`
- `osMinVersion`：统一网关国内版最低要求，默认 `1.1.3100`
- `maintainer`、`distributor`：发布信息
- `uiAllUsers`：桌面入口是否对所有用户可见（默认开启，访问权限可编辑）
- `servicePort`：可选本机服务端口默认值（默认 8366；安装/设置向导可改，0 = 关闭本机直连、仅统一网关）。端口仅绑定 `127.0.0.1`，用于本机部署脚本，不对局域网开放；修改后需重启应用生效

版本号以 `package.json.version` 为准，打包时同步到 `manifest`，并强制与执行器脚本 `SCRIPT_VERSION` 一致（契约 §3.3 部署状态检测依赖这一致性）。

## 构建与打包

```bash
npm run build
npm run pack:app
npm run download:fnpack
npm run pack:fpk:dev
```

`pack:app` 会执行构建、生成 fnOS 包目录、创建 `app.tgz`，并校验：

- manifest 关键字段、网关入口与 Socket 配置
- 权限和资源声明、生命周期脚本及可执行权限
- 64px 包根图标、256px/512px 包图标和多尺寸入口图标；桌面入口固定引用 256px 高清图标
- 执行器 `SCRIPT_VERSION` 与 `package.json.version` 一致
- `app.tgz` checksum

`pack:fpk` 会自动准备当前操作系统和架构对应的 `fnpack`。下载缓存同时校验版本与平台，切换 macOS/Linux 或 ARM64/x86-64 后自动重新下载。

`npm run test:feedback` 构建后执行反馈、日志筛选与清理、执行器心跳及权限升级回归。CI 和 Release 工作流在打包后运行这些测试，失败时不继续发布。真实 root/sudo 权限测试仅在显式启用的隔离容器中运行，不改动开发机的系统授权。

构建产物：

- `dist/app.tgz`、`dist/*.fpk`
- `.fnos-build/package/`，用于排查最终包内容

## 设备测试

手动测试可从应用中心选择 `.fpk` 安装。脚本化测试在 fnOS 设备执行：

```bash
appcenter-cli install-fpk fnos-app-shutdown-<version>.fpk
appcenter-cli start fnos-app-shutdown
appcenter-cli list
```

安装后在「部署」页复制一键命令，SSH 到设备执行即可完成执行器首次部署（幂等）。命令会自动写入应用实际数据目录，支持安装在任意存储卷。
此后应用升级时执行器自动验签同步新版（契约 §3.6），无需再跑命令；验签失败会记日志并继续旧版。

执行器签名私钥位于 `keys/executor-private.pem`（gitignore，离线保管）；CI 通过 GitHub Secret `EXECUTOR_SIGNING_KEY`（PEM 全文）注入。
发布前应在干净设备上验证安装、启动、停止、升级、卸载保留/删除数据，以及普通用户和管理员的访问边界。

## 目录

```text
packages/ui/              Vue 前端（状态/设置/日志/部署/关于）
packages/server/          Nitro API、配置/跳过/状态/日志服务与执行器脚本资产
packages/assets/          fnOS 图标资源
scripts/                  开发、构建、打包与校验脚本
docs/CONTRACT.md          执行器 ↔ 应用协作契约（权威文档）
docs/FNOS_DEVELOPMENT.md  官方开发规范摘要与发布清单
.ui-dist/                 前端构建产物
.server-dist/             Nitro 构建产物
.fnos-build/package/      fnOS 包目录
data/                     本机开发运行数据（dev 专用，不入库）
dist/                     发布产物
```

## 官方资料

- [飞牛应用开发者平台](https://developer.fnnas.com/docs/guide/)
- [Native 应用案例](https://developer.fnnas.com/docs/examples/native/)
- [统一网关](https://developer.fnnas.com/docs/core-concepts/gateway-registration/)
- [fnpack](https://developer.fnnas.com/docs/cli/fnpack/)

仓库内的对照结论和维护清单见 [docs/FNOS_DEVELOPMENT.md](docs/FNOS_DEVELOPMENT.md)。

## 定时开机（1.1.0）

首次使用请重新执行「部署」页命令，安装独立的每分钟同步任务和关机前同步服务。系统需提供 `/usr/bin/python3` 3.8+ 和 systemd；功能默认关闭，旧智能关机设置保持不变。配置仅保存到 `wake.json`，不增加定时关机或重启。

在「开机计划」页检测 RTC，选择设备、添加计划后保存。自动选择仅适用于恰有一个可用 RTC 的机器。多个设备时请根据主板信息选择；所有时间按 NAS 系统时区计算。工作日指周一至周五、周末指周六日，不含法定节假日调整。

默认保留外部闹钟，冲突时暂停应用并提示；显式选择接管后会覆盖其他工具的闹钟。关闭总开关或删除全部计划只释放本应用仍持有的闹钟。不要同时运行多个 RTC 定时开机工具。

检测分为接口可读与执行器实际写入校验，不能据此保证固件支持关机后唤醒。请开启 BIOS/UEFI RTC 唤醒，设置至少 5 分钟后的计划，等待写入校验成功后自行正常关机验证。断电及强制关机不保证执行同步钩子。应用不会主动关机测试。智能关机发起前同步失败、或距离开机不足 2 分钟时会暂停本次关机；手动关机不受此保护。

开发验证：`npm run test:wake`，`npm run build && npm run test:wake:api && npm run test:restart:api`。Python 源码在 `scripts/wake-runtime.py`，由 `scripts/embed-wake.mjs` 嵌入现有签名执行器，新增逻辑一起验签。发布仍需原执行器签名私钥：`npm run pack:app`；不能使用旧 `.sig` 发布修改过的执行器。

## 定时重启（1.3.0）

在「电源 → 定时重启」添加计划并保存。重启按 NAS 系统时区到点执行，独立于智能关机和 RTC 开机计划，不继承 15 项空闲检查，请避开下载、备份和业务高峰。配置损坏或数据目录无效时不会重启。

已完成旧版部署的设备，会在执行器下次验签运行时自动补齐每分钟运行的重启 cron，通常不超过 10 分钟，无需再次 SSH。自定义或异常 cron 文件不会被覆盖；首次安装仍需完成初始部署。

本地免签与 GitHub Actions 正式签名的命令、产物命名及 Secrets 配置见 [FPK 签名说明](docs/FPK_SIGNING.md)。
