-- 第三十一轮 · 云端来源管理（三阶段检测 / 配置版本 / 恢复记录）· 幂等迁移
-- 前序线上 migration：001/002/020/024/025/027/028/030（本轮从 029 起，号码无冲突即可）

-- 1) source_configs：备注 + 三阶段检测结果（连接 / 内容 / 播放） + 三阶段时间/错误
alter table source_configs add column if not exists note text not null default '';

alter table source_configs add column if not exists conn_status text not null default 'unknown';
alter table source_configs add column if not exists conn_ms integer;
alter table source_configs add column if not exists conn_checked_at timestamptz;
alter table source_configs add column if not exists conn_error text not null default '';

alter table source_configs add column if not exists content_status text not null default 'unknown';
alter table source_configs add column if not exists content_count integer;
alter table source_configs add column if not exists content_checked_at timestamptz;
alter table source_configs add column if not exists content_error text not null default '';

alter table source_configs add column if not exists play_status text not null default 'unknown';
alter table source_configs add column if not exists play_checked_at timestamptz;
alter table source_configs add column if not exists play_error text not null default '';
-- 播放验证用的样例（只存域名，不存带 token 的完整地址）
alter table source_configs add column if not exists play_sample text not null default '';

-- 2) 云端来源配置版本号（单行；任何来源增删改启停 / 检测结果变化都 +1）
create table if not exists source_config_meta (
  id integer primary key default 1 check (id = 1),
  config_version bigint not null default 1,
  updated_at timestamptz not null default now()
);
insert into source_config_meta (id) values (1) on conflict (id) do nothing;

-- 3) 三阶段检测历史（最近 50 条/源，供后台查看与排障）
create table if not exists source_check_history (
  id bigserial primary key,
  source_id bigint references source_configs(id) on delete cascade,
  conn_ok boolean not null default false,
  conn_ms integer,
  conn_error text not null default '',
  content_ok boolean not null default false,
  content_count integer,
  content_error text not null default '',
  play_ok boolean not null default false,
  play_error text not null default '',
  play_sample text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_source_check_history_src on source_check_history (source_id, created_at desc);

-- 4) 来源失败 / 恢复记录（只记阶段变化，不重复记每一次巡检）
create table if not exists source_recovery_events (
  id bigserial primary key,
  source_id bigint,
  source_name text not null default '',
  kind text not null default 'fail',      -- fail | recover
  stage text not null default '',          -- conn | content | play
  reason text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_source_recovery_time on source_recovery_events (created_at desc);

-- 5) 类型：动漫（anime）加入来源类型白名单 —— 业务代码里 normSourceType 白名单已同步（无 DB 约束）
-- 6) 旧数据回填：已有人工 admin 维护过的 note 保持为空即可，不做覆盖（幂等）。
