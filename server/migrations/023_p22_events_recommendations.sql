-- p22 合并补表：开发包依赖 events/recommendations 表但未附 migration
create table if not exists events (
  id bigserial primary key,
  user_id bigint references users(id) on delete set null,
  event_type text not null,
  module text not null default '',
  device_type text not null default '',
  props jsonb not null default '{}'::jsonb,
  dedupe_key text,
  created_at timestamptz not null default now()
);
create unique index if not exists idx_events_dedupe on events (dedupe_key) where dedupe_key is not null;
create index if not exists idx_events_type_time on events (event_type, created_at);
create table if not exists recommendations (
  id bigserial primary key,
  slot text not null default 'banner',
  title text not null,
  subtitle text not null default '',
  cover text not null default '',
  target_type text not null default '',
  target_id text not null default '',
  target_url text not null default '',
  category text not null default '',
  sort_order integer not null default 0,
  enabled boolean not null default true,
  start_at timestamptz,
  end_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
