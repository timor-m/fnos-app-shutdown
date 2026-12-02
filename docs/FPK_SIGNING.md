# fnOS 打包与签名

fnpack 固定使用 **1.3.3**；应用版本由 package.json 管理，当前正式发布版本为 **1.2.1**。

## 本地测试

```bash
npm run pack:fpk:dev
```

生成 `dist/<appName>-<version>-dev.fpk` 和 SHA-256 校验文件，显式使用 `--nosign`，不需要飞牛开发者私钥或证书。两台电脑均可独立测试。内部 `app.tgz` 继续用于打包和校验，不重复上传为发布附件。

## 正式发布

GitHub Actions 的 Release 工作流使用平台签发证书签名。在本仓库 Settings → Secrets and variables → Actions 配置：

| Secret | 内容 |
| --- | --- |
| `FNPACK_PRIVATE_KEY` | 生成 CSR 对应的私钥 PEM 全文，包含 BEGIN/END 行与真实换行 |
| `FNPACK_CERTIFICATE` | 飞牛平台签发的证书 PEM 全文，包含 BEGIN/END 行与真实换行 |

不要填写 CSR、路径或 Base64；私钥必须与证书匹配。凭据仅在签名步骤以受限权限写入 runner 临时目录，退出时删除。Actions 先验证证书有效期和密钥匹配，缺少凭据或签名失败直接终止，不回退免签。

确需本地正式签名时，将文件保存在仓库外：

```bash
FNPACK_KEY_PATH=/安全路径/developer.key \
FNPACK_CERT_PATH=/安全路径/developer.crt \
  npm run pack:fpk
```

正式产物为 `dist/<appName>-<version>.fpk` 与 `.fpk.sha256`。普通 CI 使用免签测试包，不读取以上两个 FPK 签名 Secrets。本地验证与工作流静态检查不等于已在远程使用正式证书签名，也不等于飞牛真机安装验收。

## Actions 签名验证

在 GitHub Actions 手动运行 `Release`，选择需要验证的分支。手动运行只生成 `fnos-app-shutdown-signed` 附件，包含签名 FPK 和 SHA-256，并执行回归及唤醒计划测试；不会创建或覆盖 GitHub Release。只有推送版本标签才发布正式 Release，版本号必须与 package.json 一致。

## 执行器签名

原有执行器签名独立于 FPK 签名，继续使用本地原私钥或 `EXECUTOR_SIGNING_KEY` Secret，并校验脚本内嵌公钥。本地免签只免除 FPK 证书签名，不取消执行器的签名和自验。

## 1.2.0 本地签名验证（2026-12-02）

- 保持应用版本 1.2.0；免签 FPK 为 283,126 字节（约 0.28 MB），SHA-256 与包结构检查通过。
- fnpack 1.3.3 实际免签打包、缺少签名凭据时阻断、工作流 YAML 和 Bash 语法检查通过。回归测试 20 项通过、1 项需要隔离 root 环境的测试按条件跳过；28 项 Python 唤醒测试和唤醒 API 测试通过。远程签名结果以对应 Actions 记录为准。
- 消融检查移除重复下载步骤、重复上传的内部 app.tgz，不增加跨仓库管理框架或运行依赖。

## 1.2.0 远程签名验证（2026-12-02）

- 验证分支 `codex/shutdown-signing-verification`，提交 `4403cfe`；应用版本保持 1.2.0。
- [签名工作流](https://github.com/timor-m/fnos-app-shutdown/actions/runs/46899390218)与 [CI](https://github.com/timor-m/fnos-app-shutdown/actions/runs/46899390711) 均成功。远程回归测试 20 项通过、1 项隔离 root 环境测试按条件跳过；28 项唤醒测试和唤醒 API 测试通过。证书有效期、私钥与证书公钥匹配检查通过，执行器使用原 Secret 签名并通过内嵌公钥自验。
- 本次 Actions 签名包为 282,291 字节，SHA-256、19 个包内文件摘要、证书指纹及执行器签名检查通过；含 51 个业务文件，未包含私钥和整树 node_modules。
- 相比现有正式 1.2.0 包 279,647 字节增加 2,644 字节。不同平台的本地构建存在压缩差异，应以 Actions 签名产物为准。
- 验证包保存于 `dist/verification-actions-46899390218/`，不要将旧目录中同名遗留免签包作为本次签名结果。
- 手动验证中的正式发布步骤已跳过；未创建新版本标签、覆盖现有 Release 或提交商店审核。未进行 NAS 真机安装或关机唤醒验证。
- 消融后保留同一条签名构建路径，以 tag 条件控制发布；没有增加验证专用工作流或运行依赖。Web 与飞牛桌面分别引用的图标保留。
