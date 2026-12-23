-- QQ 授权登录：unionid 字段 + OAuth state 一次性记录（只存 sha256，不存明文 state）
alter table users add column if not exists qq_unionid text;
create unique index if not exists idx_users_qq_unionid on users (qq_unionid) where qq_unionid is not null and qq_unionid <> '';

create table if not exists qq_oauth_states (
  id bigserial primary key,
  state_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists idx_qq_oauth_states_expires on qq_oauth_states (expires_at);
