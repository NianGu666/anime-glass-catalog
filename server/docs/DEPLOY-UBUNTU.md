# 念孤工具箱 · 云端服务 Ubuntu 部署说明

> 版本：v0.1.0 内测版 · 配套第十九轮「正式账号系统与独立网址运营管理后台」
> 规划地址：API `https://api.你的域名` · 管理后台 `https://admin.你的域名`
> **注意：本说明是部署文档，本轮开发环境（本机 Android）没有实际连接/操作过你的 Ubuntu 云服务器；服务器上的部署步骤需要管理员在自己的服务器上执行。**

## 0. 部署前先检查（不要覆盖服务器现有服务）

```bash
node -v && npm -v          # 需要 Node.js >= 20（建议 22 LTS）
psql --version             # PostgreSQL 14+
sudo ss -ltnp | grep -E ':(80|443|8800|8801|5432)\b'   # 查看端口占用，不要占用已有服务
pm2 -v || true             # 是否已装 PM2
nginx -v || true
```

如果 80/443 已被其他站点占用：用 Nginx 新增 `server` 块（按域名区分），**不要修改或删除现有站点配置**；
如果已有 PostgreSQL：新建独立数据库 `niangu` 与独立用户 `niangu_app`，不要动现有库。

## 1. 安装依赖

```bash
sudo apt-get update
sudo apt-get install -y nodejs npm postgresql nginx certbot python3-certbot-nginx
sudo npm i -g pm2
```

## 2. 数据库

```bash
sudo -u postgres psql <<'SQL'
CREATE USER niangu_app WITH PASSWORD '改成强密码';
CREATE DATABASE niangu OWNER niangu_app;
SQL
# 限制数据库只允许本机访问：postgresql.conf 中 listen_addresses = 'localhost'
# pg_hba.conf 中只保留 host all all 127.0.0.1/32 scram-sha-256
sudo systemctl restart postgresql
```

## 3. 部署代码

```bash
sudo mkdir -p /srv/niangu-cloud && sudo chown $USER /srv/niangu-cloud
# 把交付包里的 server/ 目录拷到 /srv/niangu-cloud/server
cd /srv/niangu-cloud/server
npm install --omit=dev
cp .env.example .env && nano .env     # 填 DATABASE_URL / ADMIN_INITIAL_PASSWORD 等
node src/migrate.mjs                  # 建表（幂等）
node src/seed.mjs                     # 初始管理员 + 数据源记录（幂等）
```

## 4. 进程管理（API 与管理后台分开）

```bash
pm2 start src/index-api.mjs   --name niangu-api   -e /srv/niangu-cloud/server/.env 2>/dev/null || \
  pm2 start "node -r dotenv/config src/index-api.mjs" --name niangu-api
# 更简单：在 server 目录用 systemd
```

推荐 systemd（两个独立服务，共享同一 `.env` / 数据库）：

```ini
# /etc/systemd/system/niangu-api.service
[Unit]
Description=Niangu Cloud API
After=network.target postgresql.service
[Service]
WorkingDirectory=/srv/niangu-cloud/server
EnvironmentFile=/srv/niangu-cloud/server/.env
ExecStart=/usr/bin/node src/index-api.mjs
Restart=always
RestartSec=3
User=www-data
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/niangu-admin.service
[Unit]
Description=Niangu Cloud Admin
After=network.target postgresql.service
[Service]
WorkingDirectory=/srv/niangu-cloud/server
EnvironmentFile=/srv/niangu-cloud/server/.env
ExecStart=/usr/bin/node src/index-admin.mjs
Restart=always
RestartSec=3
User=www-data
[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now niangu-api niangu-admin
curl -s http://127.0.0.1:8800/api/health
```

## 5. Nginx + HTTPS

```nginx
# /etc/nginx/sites-available/niangu-api.conf
server {
  listen 80;
  server_name api.你的域名;
  location / {
    proxy_pass http://127.0.0.1:8800;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

```nginx
# /etc/nginx/sites-available/niangu-admin.conf
server {
  listen 80;
  server_name admin.你的域名;
  location / {
    proxy_pass http://127.0.0.1:8801;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
  # 管理后台额外访问保护：只允许指定 IP（可选）
  # allow 你的办公IP; deny all;
}
```

```bash
sudo ln -s /etc/nginx/sites-available/niangu-api.conf /etc/nginx/sites-enabled/
sudo ln -s /etc/nginx/sites-available/niangu-admin.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d api.你的域名 -d admin.你的域名
```

## 6. 防火墙

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw deny 5432/tcp
sudo ufw deny 8800/tcp
sudo ufw deny 8801/tcp
sudo ufw enable
```

## 7. 自动备份 / 日志轮转 / 异常自动恢复

```bash
# PostgreSQL 每日备份（保留 14 天）
sudo tee /etc/cron.daily/niangu-backup >/dev/null <<'SH'
#!/bin/sh
set -e
mkdir -p /var/backups/niangu
sudo -u postgres pg_dump niangu | gzip > /var/backups/niangu/niangu-$(date +%F).sql.gz
find /var/backups/niangu -name '*.sql.gz' -mtime +14 -delete
SH
sudo chmod +x /etc/cron.daily/niangu-backup

# 恢复：
# gunzip < /var/backups/niangu/niangu-2026-12-22.sql.gz | sudo -u postgres psql niangu

# 日志轮转（journald 已自带；如用 PM2：pm2 install pm2-logrotate）
# 异常自动恢复：systemd Restart=always（见上）
```

## 8. 域名规划

| 地址 | 指向 | 说明 |
| --- | --- | --- |
| `api.你的域名` | 127.0.0.1:8800 | App 用户 API（注册 / 登录 / 同步 / 公告 / 运营状态） |
| `admin.你的域名` | 127.0.0.1:8801 | 独立运营管理后台（仅管理员登录，用户 token 不可用） |

- 只有服务器 IP 时可先做受限内测：App 的云端地址可改（「设置」内保留的 `niangu.cloud.apiBase.v1`），临时用 `http://服务器IP:8800`，但**正式开放前必须配置域名 + HTTPS**。
- QQ 授权登录：需在 QQ 互联（<https://connect.qq.com>）申请应用、审核通过后把 `QQ_APP_ID / QQ_APP_KEY / QQ_REDIRECT_URI` 写入 `.env`；未配置时回调接口返回 503「QQ 授权登录尚未开通」，不会冒充可用。
- 手机号注册/登录：需要短信服务商支持，本轮未实现（作为后续可配置功能）。

## 9. 升级与回滚

- 升级：`git pull / 覆盖 server 代码 → npm install --omit=dev → node src/migrate.mjs → sudo systemctl restart niangu-api niangu-admin`
- 回滚：恢复上一版代码目录 → 必要时用备份 SQL 恢复数据库 → `systemctl restart`
- 版本保持 v0.1.0 内测版，不自动升级。
