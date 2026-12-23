-- 用户软删除 + 改用户名配套：deleted_at 标记，唯一约束改为仅对未删除用户生效
-- 策略：软删后用户名/邮箱/QQ 可被新账号重新注册；恢复已删用户时若已被占用，接口返回 409 拦截
alter table users add column if not exists deleted_at timestamptz;
alter table users drop constraint if exists users_username_lower_key;
alter table users drop constraint if exists users_email_lower_key;
alter table users drop constraint if exists users_qq_openid_key;
drop index if exists idx_users_qq_unionid;
create unique index if not exists idx_users_username_lower_active on users (username_lower) where deleted_at is null;
create unique index if not exists idx_users_email_lower_active on users (email_lower) where deleted_at is null;
create unique index if not exists idx_users_qq_openid_active on users (qq_openid) where deleted_at is null and qq_openid is not null;
create unique index if not exists idx_users_qq_unionid_active on users (qq_unionid) where deleted_at is null and qq_unionid is not null and qq_unionid <> '';
create index if not exists idx_users_deleted_at on users (deleted_at);
