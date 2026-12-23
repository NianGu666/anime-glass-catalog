-- 念孤工具箱 · 云端账号系统 + 独立运营管理后台 · 初始结构（PostgreSQL）
-- 说明：所有用户数据按 user_id 隔离；管理员权限由 admin_users / admin_roles 决定；敏感凭据只存哈希。

create table if not exists schema_migrations (
  id text primary key,
  applied_at timestamptz not null default now()
);

-- ---------- 用户账号 ----------
create table if not exists users (
  id bigserial primary key,
  username text not null,
  username_lower text not null unique,
  email text not null,
  email_lower text not null unique,
  password_hash text not null,
  password_salt text not null,
  status text not null default 'active' check (status in ('active', 'disabled')),
  status_reason text not null default '',
  email_verified boolean not null default false,
  qq_openid text unique,
  qq_nickname text not null default '',
  created_at timestamptz not null default now(),
  last_login_at timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists idx_users_created_at on users (created_at);

create table if not exists user_profiles (
  user_id bigint primary key references users(id) on delete cascade,
  nickname text not null default '',
  avatar text not null default '',
  bio text not null default '',
  updated_at timestamptz not null default now()
);

-- ---------- 登录会话 ----------
create table if not exists user_sessions (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  token_hash text not null unique,
  device_id text not null default '',
  device_name text not null default '',
  platform text not null default '',
  ip text not null default '',
  user_agent text not null default '',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists idx_user_sessions_user on user_sessions (user_id);
create index if not exists idx_user_sessions_token on user_sessions (token_hash);

-- ---------- 登录设备 ----------
create table if not exists user_devices (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  device_id text not null,
  device_name text not null default '',
  platform text not null default '',
  last_login_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  revoked boolean not null default false,
  unique (user_id, device_id)
);

-- ---------- 云端收藏 ----------
create table if not exists user_favorites (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  item_id text not null,
  kind text not null default 'other',
  payload jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  client_updated_at bigint not null default 0,
  server_updated_at timestamptz not null default now(),
  unique (user_id, item_id)
);
create index if not exists idx_user_favorites_user on user_favorites (user_id);
create index if not exists idx_user_favorites_user_deleted on user_favorites (user_id, deleted);

-- ---------- 云端播放历史 ----------
create table if not exists user_play_history (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  content_id text not null,
  kind text not null default 'drama' check (kind in ('drama', 'shortplay', 'music')),
  payload jsonb not null default '{}'::jsonb,
  deleted boolean not null default false,
  client_updated_at bigint not null default 0,
  server_updated_at timestamptz not null default now(),
  unique (user_id, content_id, kind)
);
create index if not exists idx_user_play_history_user on user_play_history (user_id);
create index if not exists idx_user_play_history_user_time on user_play_history (user_id, server_updated_at);

-- ---------- 同步记录（每一次客户端变更的审计） ----------
create table if not exists sync_records (
  id bigserial primary key,
  user_id bigint references users(id) on delete cascade,
  record_type text not null,
  record_key text not null,
  op text not null,
  client_updated_at bigint not null default 0,
  applied boolean not null default true,
  reason text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_sync_records_user on sync_records (user_id);

-- ---------- 管理员 / 角色（RBAC） ----------
create table if not exists admin_roles (
  id bigserial primary key,
  name text not null unique,
  permissions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists admin_users (
  id bigserial primary key,
  username text not null unique,
  password_hash text not null,
  password_salt text not null,
  role_id bigint references admin_roles(id),
  display_name text not null default '',
  status text not null default 'active' check (status in ('active', 'disabled')),
  totp_enabled boolean not null default false,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  last_login_at timestamptz
);

create table if not exists admin_sessions (
  id bigserial primary key,
  admin_id bigint not null references admin_users(id) on delete cascade,
  token_hash text not null unique,
  ip text not null default '',
  user_agent text not null default '',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
create index if not exists idx_admin_sessions_admin on admin_sessions (admin_id);

-- ---------- 公告 ----------
create table if not exists announcements (
  id bigserial primary key,
  title text not null,
  summary text not null default '',
  body text not null default '',
  type text not null default 'official',
  pinned boolean not null default false,
  status text not null default 'published' check (status in ('draft', 'published', 'withdrawn')),
  published_at timestamptz not null default now(),
  ends_at timestamptz,
  created_by bigint references admin_users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by bigint references admin_users(id)
);
create index if not exists idx_announcements_status on announcements (status, pinned, published_at);

-- ---------- 维护状态（单行） ----------
create table if not exists maintenance_status (
  id integer primary key default 1 check (id = 1),
  status text not null default 'normal' check (status in ('normal', 'maintenance', 'ending', 'stopped')),
  scope text not null default 'full' check (scope in ('full', 'partial')),
  title text not null default '',
  reason text not null default '',
  expected_end_at text not null default '',
  affected jsonb not null default '[]'::jsonb,
  detail text not null default '',
  updated_at timestamptz not null default now(),
  updated_by bigint references admin_users(id)
);
insert into maintenance_status (id, status, scope, title, reason, expected_end_at, affected, detail)
values (1, 'normal', 'full', '', '', '', '[]'::jsonb, '')
on conflict (id) do nothing;

-- ---------- 数据源配置（只在独立运营后台显示） ----------
create table if not exists source_configs (
  id bigserial primary key,
  name text not null,
  internal_key text not null default '',
  config_status text not null default 'ok',
  parse_status text not null default '',
  request_status text not null default '',
  last_checked_at timestamptz,
  error text not null default '',
  compat text not null default '',
  enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by bigint references admin_users(id)
);

-- ---------- 运营操作记录 ----------
create table if not exists operation_logs (
  id bigserial primary key,
  admin_id bigint,
  admin_name text not null default '',
  action text not null,
  target text not null default '',
  detail jsonb not null default '{}'::jsonb,
  ip text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_operation_logs_time on operation_logs (created_at);

-- ---------- API 请求统计（汇总，不含个人隐私） ----------
create table if not exists api_metrics (
  id bigserial primary key,
  day date not null default current_date,
  route text not null default '',
  method text not null default '',
  status integer not null default 200,
  count integer not null default 0,
  unique (day, route, method, status)
);
