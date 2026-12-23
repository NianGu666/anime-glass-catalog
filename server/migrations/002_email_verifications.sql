-- 邮箱验证码记录（只存 code 的 sha256，不存明文）
create table if not exists email_verifications (
  id bigserial primary key,
  user_id bigint not null references users(id) on delete cascade,
  code_hash text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index if not exists idx_email_verifications_user on email_verifications (user_id);
