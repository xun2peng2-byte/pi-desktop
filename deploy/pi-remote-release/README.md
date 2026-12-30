# PI Remote 安卓发布维护

发版入口见 [Android 使用说明](../../android/README.md#发布)。发布服务只处理 cn.pidesktop.remote，桌面安装包、手机配对、聊天和中继分别管理。

## 运行方式

- 工作流只允许仓库所有者在 main 上手动发起。构建任务执行 Gradle、单测、Lint 和 zipalign。交付任务单独申请 GitHub OIDC 令牌，绑定模式和完整请求的 SHA-256。GitHub 构建产物是未签名包，不能用作安装包。
- 个人服务器的 pi-remote-release.service 使用独立的 pirelease 账号和回环端口 3468。系统依赖为 Python 3.12、python3-jwt、python3-cryptography、aapt、OpenJDK 21 和 Android Build Tools 36.0.0 的 apksigner.jar。应用代码由管理员单独安装到 /opt/pi-remote-release。仓库更新不会自动修改签名主机。
- 服务器比对 GitHub 签名、身份、工作流、main 当前提交、请求摘要、包名、最低系统、递增版本、安卓原证书和 v2/v3 签名。密钥只读，服务不会运行 APK 或上传的脚本。请保护 GitHub 所有者账号，审核工作流与依赖变更，保留原签名材料的独立备份。
- 候选包保存在 /var/lib/pi-remote-release/work/运行编号/，不映射到网站。正式发布时校验同一提交与签名包哈希，在 /srv/pi-remote-delivery 下建立独立目录，保留旧版安装包，然后原子切换 current。Nginx 的 zones.conf 位于 http 上下文，locations.conf 引入现有 HTTPS 站点。旧包、页面静态资源和原下载目录继续可用。

## 检查和恢复

用 systemctl status pi-remote-release 和 journalctl -u pi-remote-release 检查状态。运行 python3 -B test_release.py 会在临时目录测试身份、版本、校验和切换，不读取真实签名库。查看正式版的 android/latest.json，下载 APK 和 .sha256 对照工作流摘要，用 apksigner verify --verbose --print-certs 再次确认。

切换失败时先核对 current 和公开清单。若需撤下新版，把 current 原子切回上一套已核验的 release-运行编号 目录。首次发布可移走 current，Nginx 将回退到原下载目录。已升级的设备需要更高版本修正。切勿把密钥、口令或未签名包放入网站或仓库。
