-- 第二十轮 · 第一期（运营基础）· 幂等迁移
-- 用户登录记录 / 状态变化 / 管理员重置密码 / 版本管理 / 反馈 / 公告发布时间与有效期

-- 1) 用户登录记录（每次登录尝试：成功 / 失败 / 原因 / IP / 设备）
create table if not exists user_login_logs (
  id bigserial primary key,
  user_id bigint references users(id) on delete set null,
  account text not null default '',
  success boolean not null default false,
  reason text not null default '',
  ip text not null default '',
  device_name text not null default '',
  platform text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_user_login_logs_user on user_login_logs (user_id, created_at desc);
create index if not exists idx_user_login_logs_time on user_login_logs (created_at desc);

-- 2) 用户状态变化记录（启用 / 禁用 / 重置密码）
create table if not exists user_status_logs (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  action text not null,            -- disable / restore / reset_password
  reason text not null default '',
  admin_id bigint,
  admin_name text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_user_status_logs_user on user_status_logs (user_id, created_at desc);

-- 3) 用户表：登录次数（累计成功登录次数）与最近登录 IP
alter table users add column if not exists login_count integer not null default 0;
alter table users add column if not exists last_login_ip text not null default '';

-- 4) 公告：发布时间（可设置未来时间）与状态约束保持兼容
alter table announcements add column if not exists publish_at timestamptz;
update announcements set publish_at = published_at where publish_at is null;
create index if not exists idx_announcements_publish_at on announcements (status, publish_at, ends_at);

-- 5) 版本更新管理
create table if not exists app_versions (
  id bigserial primary key,
  version text not null,
  download_url text not null,
  release_notes text not null default '',
  force_update boolean not null default false,
  status text not null default 'published' check (status in ('draft', 'published', 'withdrawn')),
  publish_time timestamptz not null default now(),
  created_by bigint references admin_users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_app_versions_status on app_versions (status, publish_time desc);

-- 6) 用户反馈 + 管理员回复
create table if not exists feedback (
  id bigserial primary key,
  user_id bigint references users(id) on delete set null,
  type text not null default 'other',
  title text not null,
  content text not null,
  app_version text not null default '',
  contact text not null default '',
  status text not null default 'pending' check (status in ('pending', 'processing', 'resolved')),
  reply text not null default '',
  replied_by bigint references admin_users(id),
  replied_at timestamptz,
  ip text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_feedback_status on feedback (status, created_at desc);
create index if not exists idx_feedback_user on feedback (user_id, created_at desc);
create index if not exists idx_feedback_ip_time on feedback (ip, created_at desc);
