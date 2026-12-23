-- 第二十四轮块级合并补表（幂等）：线上此前无第二期调度表（030 未应用、且不拷贝 030）。
-- 只补 dispatch / health / events.anon_id / recommendations 审计列；不建 server_metrics / monitor_settings（不引入 monitor）。
-- 025 已建 dispatch_runs 并兜底 events/recommendations；本文件在其后执行，重复执行幂等。

-- 1) 数据源健康（智能调度）
create table if not exists source_health (
  source_id bigint primary key references source_configs(id) on delete cascade,
  last_ok_at timestamptz,
  last_fail_at timestamptz,
  last_latency_ms integer,
  consecutive_failures integer not null default 0,
  consecutive_successes integer not null default 0,
  health text not null default 'unknown' check (health in ('unknown', 'healthy', 'degraded', 'unhealthy', 'disabled_auto')),
  auto_disabled boolean not null default false,
  auto_disabled_at timestamptz,
  auto_reason text not null default '',
  -- 管理员手动禁用优先级最高，自动恢复不得覆盖
  manual_disabled boolean not null default false,
  manual_disabled_at timestamptz,
  manual_disabled_by bigint,
  last_checked_at timestamptz,
  updated_at timestamptz not null default now()
);

-- 2) 调度操作日志
create table if not exists source_dispatch_logs (
  id bigserial primary key,
  source_id bigint,
  source_name text not null default '',
  action text not null,           -- check_ok / check_fail / auto_disable / auto_enable / manual_disable / manual_enable
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_source_dispatch_logs_time on source_dispatch_logs (created_at desc);

-- 3) 调度配置（单行，默认间隔 1800 秒 = 30 分钟）
create table if not exists dispatch_settings (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default true,
  interval_seconds integer not null default 1800,
  timeout_ms integer not null default 8000,
  fail_threshold integer not null default 3,
  recover_threshold integer not null default 2,
  max_concurrency integer not null default 2,
  updated_at timestamptz not null default now()
);
insert into dispatch_settings (id) values (1) on conflict (id) do nothing;
-- 若表此前以旧默认 300 建过，幂等纠正为 1800（与 025 口径一致）
do $$ begin
  alter table dispatch_settings alter column interval_seconds set default 1800;
  update dispatch_settings set interval_seconds = 1800 where interval_seconds = 300;
end $$;

-- 4) 调度运行记录（025 已建，这里幂等兜底）
create table if not exists dispatch_runs (
  id bigserial primary key,
  trigger text not null default 'manual',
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

-- 5) events 补 anon_id（023 建表时无此列；看板活跃统计按 anon_id 去重）
alter table events add column if not exists anon_id text not null default '';
create index if not exists idx_events_anon_time on events (anon_id, created_at desc);
create index if not exists idx_events_time on events (created_at desc);
create index if not exists idx_events_user_time on events (user_id, created_at desc);

-- 6) recommendations 补审计列（023 建表时无；不加外键，避免历史管理员 id 约束问题）
alter table recommendations add column if not exists created_by bigint;
alter table recommendations add column if not exists updated_by bigint;
create index if not exists idx_recommendations_slot on recommendations (slot, enabled, sort_order);
