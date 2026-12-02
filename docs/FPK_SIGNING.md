# fnOS 打包与签名

fnpack 固定使用 **1.3.3**；应用版本仍由 package.json 管理，本次调整不升版本。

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

## 本次本地验证（2026-12-02）

- 保持应用版本 1.2.0；免签 FPK 为 283,126 字节（约 0.28 MB），SHA-256 与包结构检查通过。
- fnpack 1.3.3 实际免签打包、缺少签名凭据时阻断、工作流 YAML 和 Bash 语法检查通过。回归测试 20 项通过、1 项 Linux 专用测试在 macOS 跳过；28 项 Python 唤醒测试和唤醒 API 测试通过。远程签名结果以对应 Actions 记录为准。
- 消融检查移除重复下载步骤、重复上传的内部 app.tgz，不增加跨仓库管理框架或运行依赖。
