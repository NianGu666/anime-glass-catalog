-- 第三十轮 · 云端自动更新系统 · 幂等迁移
-- 在 027 之后（027 已用于第二十五轮 源能力加强）；030 建 events 等，本文件不依赖 030。

-- 1) app_versions 扩展：SHA-256 / 文件大小 / 渠道 / 下载次数 / 发布时间
alter table app_versions add column if not exists sha256 text not null default '';
alter table app_versions add column if not exists file_size bigint not null default 0;
alter table app_versions add column if not exists channel text not null default 'test';
alter table app_versions add column if not exists download_count integer not null default 0;
alter table app_versions add column if not exists published_at timestamptz;
alter table app_versions add column if not exists apk_filename text not null default '';

-- 2) 下载记录（下载统计）
create table if not exists app_version_downloads (
  id bigserial primary key,
  version_id bigint references app_versions(id) on delete set null,
  version text not null default '',
  user_id bigint,
  device_id text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_app_version_downloads_version on app_version_downloads (version_id, created_at desc);

-- 3) 自动更新设置（检查间隔 / 重试次数 / 当前签名证书指纹）
create table if not exists app_update_settings (
  id integer primary key,
  check_interval_hours integer not null default 6,
  retry_count integer not null default 2,
  cert_sha256 text not null default '',
  updated_at timestamptz not null default now()
);
insert into app_update_settings (id) values (1) on conflict (id) do nothing;

-- 4) 旧版本记录回填默认渠道
update app_versions set channel = 'test' where coalesce(channel, '') = '';

-- 5) 版本状态增加 «paused（暂停发布）»：先删旧 check 约束再建新约束（幂等）
alter table app_versions drop constraint if exists app_versions_status_check;
alter table app_versions add constraint app_versions_status_check check (status in ('draft', 'published', 'paused', 'withdrawn'));
