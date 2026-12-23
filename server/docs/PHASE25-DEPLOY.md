# 第二十五轮 · 源能力加强 · 服务端部署与回滚说明

> 目标 `/srv/niangu-cloud/server`，线上 `https://ilsmom-jcvc.go.altare.global`。本环境无 SSH，由管理员执行。
> **新 migration = 027**（线上 021/022/023/024/025 已占用，026 也已占用 → 从 027 起，幂等）。
> ⚠️ 你的线上基线有本地包没有的改动（QQ 完整回调、临时密码弹窗、改邮箱/用户名/软删硬删、APK 上传、监控配额、p22 登录限制、p23/p24 数据源与调度、黑白 Liquid Glass、新 Logo、数据源筛选+点名字展开+不兼容标签+清理、2423 解密导入、db exec）。
> 本期交付的 `src/app-admin.mjs` / `src/app-api.mjs` / `admin/dashboard.html` 是**本地基线完整文件**，**绝不能整文件覆盖**。
> 必须按下面「2. 合并方式」做**块级 diff 合并**。

## 0. 备份（必须先做）
```bash
TS=$(date +%Y%m%d-%H%M%S); sudo mkdir -p /var/backups/niangu/$TS
sudo tar czf /var/backups/niangu/$TS/server-code.tar.gz -C /srv/niangu-cloud server --exclude=server/node_modules --exclude=server/data
sudo -u postgres pg_dump niangu | gzip > /var/backups/niangu/$TS/niangu.sql.gz
```

## 1. 本期文件清单

| 文件 | 处理方式 |
| --- | --- |
| `migrations/027_round25_source_power.sql` | **新增，直接拷贝**（幂等） |
| `src/proxy.mjs` | **新增**（源代理模块：白名单 / 防 SSRF / 5 分钟缓存 / 超时重试） |
| `src/app-api.mjs` | **3 处**：import `proxyFetch`；新增 `GET /api/v1/proxy` 路由（requireUser）；新增 `POST /api/v1/me/avatar`（multipart 图片 ≤2MB → 存 data/avatars → /avatars/<hash>.jpg）；`publicUser` 加 avatarUrl |
| `src/app-admin.mjs` | **块级合**：① import `getProxyStats`；② `upsertTvbox` 加 `incompat_reason` 列；③ type3 分支传 `INCOMPAT_TYPE3_REASON`；④ 新增 `parseConfigText`（2423/Base64 自动识别）+ `tryDecode2423Config` + `INCOMPAT_TYPE3_REASON` 常量；⑤ URL 导入和文件导入改用 `parseConfigText`（带 `encoding`）；⑥ 新增 `GET /api/admin/sources/proxy/stats` |
| `admin/dashboard.html` | **块级合**：① `srcStatusFilter`/`srcExpanded` 两个变量 + 状态筛选条（全部/可用/不兼容）;② 数据源名字变可点按钮 `sr-name` + 展开详情行 `sr-detail-<id>`（含 incompat_reason 一句话）;③ 导入结果大字（20px、新增可用 / 不兼容）;④ 两个导入按钮变大（18px / 12px 20px） |
| `server/test/round25-test.mjs` | 新增（21 项断言） |

**不改**：登录/QQ/用户核心、p22 登录限制、p23/p24 数据源与调度、db.mjs、dispatch.mjs。

## 2. 合并方式（先 diff，再按 hunk 手工合）

```bash
diff -u src/app-api.mjs /tmp/niangu-p25/src/app-api.mjs | less
diff -u src/app-admin.mjs /tmp/niangu-p25/src/app-admin.mjs | less
diff -u admin/dashboard.html /tmp/niangu-p25/admin/dashboard.html | less
```

### app-api.mjs（2 处）
1. import 行：`import { proxyFetch } from './proxy.mjs'`
2. 在 `GET /api/v1/sources` 路由之后、`// ---------- QQ 授权登录` 之前，加整块 `app.get('/api/v1/proxy', requireUser, ...)`（原样照抄本地文件；带 source_proxy_log 插入）。

### app-admin.mjs（6 处 hunk）
- import `getProxyStats from './proxy.mjs'`
- `upsertTvbox` 的 update/insert SQL 加 `incompat_reason=$9`（列来自 027）
- type3 分支的 `upsertTvbox({...})` 对象加 `incompat_reason: INCOMPAT_TYPE3_REASON`
- 新增 helper：`INCOMPAT_TYPE3_REASON` 常量、`tryDecode2423Config`、`parseConfigText`
- `import-tvbox`（URL）与 `import-tvbox-file`（文件）：`parseTolerantJson(text)` → `parseConfigText(text)`，并把 `encoding` 一起传给 `applyTvboxImport` / `applyCategoryImport` 的 meta
- 新增 `GET /api/admin/sources/proxy/stats`（requireAdmin + sources.read）

### dashboard.html（4 处 hunk）
- 顶部常量后加 `let srcStatusFilter = ''` / `let srcExpanded = 0`
- 数据源页加状态筛选条 `data-testid="source-status-filter"`（`sr-status-all` / `sr-status-ok` / `sr-status-unsupported`）
- 表格名字列改 `<button class="sr-name" ...>` + 行尾追加 ${srcExpanded === s.id ? 展开详情行 : ''}
- 导入结果条改大字（`style="font-size:20px;font-weight:700..."`，`data-testid="import-big-added"` / `import-big-incompatible`）；两个导入按钮加 inline 大样式
- 绑定 `.sr-statusfilter` click 和 `.sr-name` click（在 `sr-catfilter` 绑定那行后面）

## 3. 迁移（幂等）

```bash
cd /srv/niangu-cloud/server && set -a; . ./.env; set +a
node src/migrate.mjs   # 只跑未应用的：027_round25_source_power.sql
node src/migrate.mjs   # 再跑一次 → applied=none
```
027 内容：`source_configs.incompat_reason` 列（+ type3 回填一句话）、`source_proxy_log` 表、`drpy_eval_results` 表（幂等 create if not exists）。

## 4. 重启 + 验证清单

```bash
sudo systemctl restart niangu-api niangu-admin
```
- [ ] `GET /api/health` → 200 `db:ok`
- [ ] `GET /api/v1/proxy` 未登录 → 401；带 user token + 白名单 URL → 200 `{ok:true,data:...}`
- [ ] `GET /api/v1/proxy?url=https://evil.example.com/...` → 403 `proxy_host_not_allowed`（防 SSRF）
- [ ] 同 URL 第二次 → `cached:true`（5 分钟，ac=list/videolist）
- [ ] 后台数据源页：列表名字可点 → 展开显示「为什么不可用：…需要：…」一句话；状态筛选 全部/可用/不兼容
- [ ] 上传 2423 加密文件 → 导入成功（返回 `encoding:'2423'`）、结果条大字「新增可用 N · 不兼容 M」
- [ ] 上传 Base64 文件 → `encoding:'base64'`；明文仍可
- [ ] `GET /api/admin/sources/proxy/stats` → stats + recent

## 4b. 头像上传（合并版新增）
- 027 同时 `alter table users add column if not exists avatar_url text not null default ''`
- `POST /api/v1/me/avatar`（requireUser，multipart 字段 file，≤2MB，只收 JPG/PNG/WebP）→ 写 `data/avatars/a<hash>.jpg` → `/avatars/...` 静态可读
- `GET /api/v1/me` / `PATCH /api/v1/me` 的 user 带 `avatar`（同 user_profiles.avatar）与 `avatarUrl`
- 验证：`curl -F file=@a.png -H "authorization: Bearer <user token>" .../api/v1/me/avatar` → `{ok:true,avatar:'/avatars/...'}`

## 5. 回滚
```bash
cd /srv/niangu-cloud && sudo tar xzf /var/backups/niangu/$TS/server-code.tar.gz -C /srv/niangu-cloud
# psql "$DATABASE_URL" -c "delete from schema_migrations where id='027_round25_source_power.sql';"
# psql "$DATABASE_URL" -c "drop table if exists source_proxy_log; drop table if exists drpy_eval_results; alter table source_configs drop column if exists incompat_reason;"
sudo systemctl restart niangu-api niangu-admin
```
