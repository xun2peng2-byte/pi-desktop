# Pi Desktop 下载与更新站

该目录提供一个独立的 Nginx 静态服务，包含：

- 产品介绍与 Windows 下载页面
- `GET /api/v1/release` 官网版本信息
- `GET /update/latest.json` Pi Desktop 现有自动更新清单
- `/downloads/*` 完整安装包与绿色包
- `/update/*` 增量更新包
- `GET /healthz` 容器健康检查

## 生成发布目录

先用面向实际站点的地址构建应用，确保 `resources/app/update.json` 随完整包写入：

```powershell
node tools/pack.js --update --update-url=http://154.217.241.240/update/latest.json --zip
```

生成 Inno Setup 安装程序后，整理下载文件并计算 SHA-256：

```powershell
node deploy/pi-desktop-site/prepare-release.js `
  --base-url=http://154.217.241.240 `
  --notes="首个公开下载版本，包含完整离线运行时与自动更新能力。"
```

默认输出到 `release/site/`。准备脚本要求以下三个构建产物存在：

- `release/pi-desktop-win32-x64.zip`
- `release/installer/pi-desktop-setup-<version>.exe`
- `release/update/app-<version>.zip`

## 服务器目录

```text
/opt/pi-desktop-site/
  compose.yaml
  nginx.conf
  site/
  releases/
    release.json
    SHA256SUMS.txt
    downloads/
    update/
```

启动或更新站点：

```bash
cd /opt/pi-desktop-site
docker compose up -d
docker compose ps
curl -fsS http://127.0.0.1/healthz
```

发布新版本时先升级 `package.json` 版本号并重新构建，然后把新的 `releases/` 目录完整替换到服务器。`latest.json` 应最后切换，避免客户端先看到尚未上传完成的更新包。

当前服务器使用已存在的 `xiaoixaoword-nginx:latest` 镜像作为 Nginx 1.27.5 运行时；站点容器、配置、端口和数据目录均与现有业务隔离。
