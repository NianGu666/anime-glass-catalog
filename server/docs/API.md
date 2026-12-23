# 念孤工具箱 · 云端 API 接口说明（v1 · 0.1.0 内测版）

基址：`https://api.你的域名`（本地内测 `http://127.0.0.1:8800`）
响应统一 JSON：成功 `{ "ok": true, ... }`；失败 `{ "ok": false, "error": { "code", "message", "fields?" } }`
用户认证：`Authorization: Bearer ngu_...`（登录返回）；管理后台使用独立地址与独立 token `nga_...`（`admin.你的域名` / 8801）。

## 用户 API

| 方法 | 路径 | 说明 | 认证 |
| --- | --- | --- | --- |
| GET | `/api/health` | 服务健康 + 数据库连接 | 无 |
| GET | `/api/v1/meta` | 版本信息 | 无 |
| GET | `/api/v1/operation/status` | 运营/维护状态（管理后台设置） | 无 |
| GET | `/api/v1/announcements` | 已发布公告列表 | 无 |
| GET | `/api/v1/announcements/:id` | 公告详情 | 无 |
| GET | `/api/v1/auth/check?username=&email=` | 用户名/邮箱占用检查 | 无 |
| POST | `/api/v1/auth/register` | 注册 `{username,email,password,passwordConfirm}` | 无 |
| POST | `/api/v1/auth/login` | 登录 `{account,password,deviceId?,deviceName?,platform?}` → `{token,user}` | 无 |
| GET | `/api/v1/me` | 个人资料 + 当前会话 | 用户 |
| PATCH | `/api/v1/me` | 修改资料 `{nickname?,avatar?,bio?}` | 用户 |
| POST | `/api/v1/me/password` | 修改密码 `{oldPassword,newPassword,newPasswordConfirm}`（撤销其它会话） | 用户 |
| GET | `/api/v1/me/sessions` | 登录设备/会话列表 | 用户 |
| DELETE | `/api/v1/me/sessions/:id` | 退出指定设备会话 | 用户 |
| POST | `/api/v1/me/logout` | 退出当前设备（撤销当前会话） | 用户 |
| POST | `/api/v1/me/logout-all` | 退出全部设备 | 用户 |
| DELETE | `/api/v1/me` | 注销账号（需 `{confirm:"DELETE"}`），删除全部个人数据 | 用户 |
| POST | `/api/v1/auth/email/send-code` | 生成邮箱验证码（SMTP 未配置时 `delivered:false`，不假装发送） | 用户 |
| POST | `/api/v1/auth/email/verify` | 校验邮箱验证码 | 用户 |
| GET | `/api/v1/sync/favorites?since=` | 拉取云端收藏 | 用户 |
| POST | `/api/v1/sync/favorites` | 推送收藏变更 `{items:[{itemId,kind,payload,deleted,clientUpdatedAt}]}`（旧时间不覆盖新数据） | 用户 |
| GET | `/api/v1/sync/history?since=` | 拉取云端播放历史 | 用户 |
| POST | `/api/v1/sync/history` | 推送播放历史 `{items:[{contentId,kind,payload,deleted,clientUpdatedAt}]}` kind=drama/shortplay/music | 用户 |
| GET | `/api/v1/auth/qq/start` | QQ 授权登录入口 → `{url}`（`?redirect=1` 直接 302 跳转）；未配置三项任一 → 503 `qq_not_configured` | 无 |
| GET | `/api/v1/auth/qq/callback` | QQ OAuth 回调（服务器换 token/openid、建号或匹配用户、发与普通登录一致的会话 token）；未配置 → 503 | 无 |
| POST | `/api/v1/auth/qq/unbind` | 解绑 QQ（若为唯一登录方式则拒绝） | 用户 |

### QQ 授权登录启用方式

1. 在 QQ 互联（connect.qq.com）申请网站应用并审核通过（通常需企业/个体工商户资质 + 域名 ICP 备案）。
2. QQ 互联后台回调地址填：`https://你的域名/api/v1/auth/qq/callback`（必须与 `.env` 的 `QQ_REDIRECT_URI` 逐字一致）。
3. 服务器 `.env` 填三项后重启 API 即启用：`QQ_APP_ID`、`QQ_APP_KEY`（只放服务器，勿入代码/前端）、`QQ_REDIRECT_URI`。
4. 流程：App 调 `qq/start` 拿 `url` 并在 WebView/浏览器打开 → 用户 QQ 授权 → 腾讯回调 `qq/callback` → 服务器校验 state（落库一次性 + HttpOnly cookie，10 分钟）、用 code 换 access_token → openid/unionid → 昵称头像 → 按 `qq_openid`（或 unionid）匹配已有用户，未存在则自动建号（用户名 `qq_<随机>`、占位邮箱、随机密码），禁用用户拒绝登录。
5. token 交付：回调默认返回 HTML 成功页，把会话写入 App 约定的 `localStorage` key `niangu.cloud.session.v1`（`{token,user,at}`，与前端一致）并 `postMessage({type:'niangu-qq-login',session})` 给打开它的窗口；加 `?format=json`（或 `Accept: application/json`）则返回与普通登录一致的 JSON `{ok,token,expiresAt,isNew,user}`。注意回调页与 App 不同源时 localStorage 不互通，App 需监听 postMessage 或在同一 WebView 内打开授权页。

### 同步规则

1. 每条记录唯一键：收藏 `itemId`；历史 `contentId + kind`。
2. 客户端携带 `clientUpdatedAt`（毫秒）；服务端仅当 `clientUpdatedAt >= 已存值` 才应用，否则 `applied:false` 保留较新数据。
3. 删除通过 `deleted:true` 标记同步到其他设备。
4. 离线操作进 `niangu.cloud.syncQueue.v1` 本地队列，网络恢复（online 事件 / 下次启动）自动 flush。
5. 不同用户数据按 `user_id` 严格隔离。

## 管理后台 API（只有 `admin.你的域名` / 8801 提供；用户 token 一律 401）

| 方法 | 路径 | 权限 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/admin/login` | — | `{username,password}` → 管理员 token（5 次失败锁 15 分钟） |
| POST | `/api/admin/logout` | 管理员 | 退出 |
| GET | `/api/admin/me` | 管理员 | 当前管理员 + 角色权限 |
| GET | `/api/admin/overview` | 管理员 | 服务器/API/数据库状态 + 用户数 + 当前运营状态 |
| GET | `/api/admin/users?q=&limit=&offset=` | users.read | 用户列表 |
| GET | `/api/admin/users/:id` | users.read | 用户详情 + 会话（不返回密码/令牌） |
| POST | `/api/admin/users/:id/disable` | users.manage | 禁用账号并撤销会话 |
| POST | `/api/admin/users/:id/restore` | users.manage | 恢复账号 |
| POST | `/api/admin/users/:id/sessions/revoke` | users.manage | 撤销该用户全部会话 |
| GET/POST | `/api/admin/announcements` | announcements.read / manage | 公告列表 / 发布 |
| PATCH/DELETE | `/api/admin/announcements/:id` | announcements.manage | 编辑 / 删除 |
| GET/PUT | `/api/admin/maintenance` | maintenance.read / manage | 维护状态（normal / maintenance / ending / stopped + scope full/partial） |
| GET/POST | `/api/admin/sources` | sources.read / manage | 数据源配置（仅后台可见） |
| PATCH/DELETE | `/api/admin/sources/:id` | sources.manage | 编辑 / 删除 |
| GET | `/api/admin/server` | server.read | CPU / 内存 / 磁盘 / DB 延迟 / 服务日志列表 / 最近异常 |
| GET | `/api/admin/logs` | logs.read | 运营操作日志 |
| GET | `/api/admin/stats` | stats.read | 用户/收藏/历史/API 请求汇总与趋势 |

### RBAC 角色（`admin_roles`）

- `super_admin`：`["*"]`（全部权限）
- `operator`：users.read、announcements.read/manage、maintenance.read/manage、stats.read、server.read
- `viewer`：users.read、announcements.read、maintenance.read、stats.read、server.read

权限每次请求由服务器从数据库读取校验；修改本地角色字段或伪造 token 不会获得管理员权限。

## 数据表（PostgreSQL，见 `migrations/001_init.sql`、`002_email_verifications.sql`）

users · user_profiles · user_sessions · user_devices · user_favorites · user_play_history · sync_records · admin_users · admin_roles · admin_sessions · announcements · maintenance_status · source_configs · operation_logs · api_metrics · email_verifications · schema_migrations
