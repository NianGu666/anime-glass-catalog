-- 第二十五轮 · 源能力加强 · 幂等迁移
-- 线上已用 021/022/023/024/025（026 已被线上占用，本轮从 027 起）。

-- 1) 不兼容源的一句话说清（为什么不可用 + 需要什么）
alter table source_configs add column if not exists incompat_reason text not null default '';

-- 回填现有 type3 不兼容源（只在为空时填，不覆盖管理员已写的内容）
update source_configs
   set incompat_reason = '为什么不可用：这是 TVBox type3 爬虫源，需要 TVBox 客户端内的 spider 运行时（JAR / JS）执行；本 App 不执行远程 spider 代码。需要：用 TVBox 客户端打开，或改用一个 type1 标准 VOD 源。'
 where config_status = 'unsupported' and coalesce(incompat_reason, '') = '';

-- 2) 源代理请求日志（只记域名/状态/耗时，不记响应内容；用于排障与监控）
create table if not exists source_proxy_log (
  id bigserial primary key,
  host text not null default '',
  path_query text not null default '',
  status integer not null default 0,
  ms integer not null default 0,
  cached boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists idx_source_proxy_log_time on source_proxy_log (created_at desc);

-- 3) drpy 引擎评估结果（静态评估：支持 / 不支持 + 原因；不存任何远程代码）
create table if not exists drpy_eval_results (
  id bigserial primary key,
  rule_name text not null default '',
  rule_url text not null default '',
  verdict text not null default 'unsupported',
  reason text not null default '',
  created_at timestamptz not null default now()
);

-- 4) App「我的」头像上传（第二十五轮合并版）：users.avatar_url（同 user_profiles.avatar 同步）
alter table users add column if not exists avatar_url text not null default '';
