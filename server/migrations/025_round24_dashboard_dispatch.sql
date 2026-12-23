-- 第二十四轮 · 数据看板 + 源智能调度 + 推荐位 + 导入修复 · 幂等迁移
-- 线上已用 021 / 022 / 023 / 024，本期新 migration 编号 025。

-- 1) 调度默认间隔改为 30 分钟（原 300 秒是二期默认）
-- 注意：本文件按文件名排序在 030_phase2_data_dispatch.sql（建 dispatch_settings）之前执行 → 新库时表还不存在，
-- 所以用 DO 块判断存在才改（线上表早已存在，照常生效；重复执行幂等）。
do $$ begin
  if to_regclass('public.dispatch_settings') is not null then
    alter table dispatch_settings alter column interval_seconds set default 1800;
    update dispatch_settings set interval_seconds = 1800 where interval_seconds = 300;
  end if;
end $$;

-- 2) 调度运行记录（每次 runDispatchOnce 的运行审计，重启后靠最新一条恢复调度节奏）
create table if not exists dispatch_runs (
  id bigserial primary key,
  trigger text not null default 'manual',          -- scheduler / manual / api
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer,
  checked integer not null default 0,
  ok_count integer not null default 0,
  fail_count integer not null default 0,
  skipped boolean not null default false,
  note text not null default ''
);
create index if not exists idx_dispatch_runs_started on dispatch_runs (started_at desc);

-- 3) 事件表 events / 推荐位 recommendations 由线上 023 建立（本地 030_phase2_data_dispatch.sql 已建）。
--    这里只做幂等兜底（若表不存在则补建，结构与本轮读数一致；存在则 no-op）。
create table if not exists events (
  id bigserial primary key,
  user_id bigint,
  event_type text not null,
  module text not null default '',
  device_type text not null default '',
  anon_id text not null default '',
  props jsonb not null default '{}'::jsonb,
  dedupe_key text,
  created_at timestamptz not null default now()
);
create index if not exists idx_events_type_time on events (event_type, created_at desc);
create table if not exists recommendations (
  id bigserial primary key,
  slot text not null default 'banner' check (slot in ('banner', 'hot')),
  title text not null,
  subtitle text not null default '',
  cover text not null default '',
  target_type text not null default '' check (target_type in ('', 'route', 'drama', 'shortplay', 'music', 'tv', 'live')),
  target_id text not null default '',
  target_url text not null default '',
  category text not null default '',
  sort_order integer not null default 0,
  enabled boolean not null default true,
  start_at timestamptz,
  end_at timestamptz,
  created_by bigint,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by bigint
);
create index if not exists idx_recommendations_slot on recommendations (slot, enabled, sort_order);
