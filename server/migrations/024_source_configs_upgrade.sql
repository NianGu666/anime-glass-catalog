-- 第二十三轮 · 数据源管理升级（v3）· 幂等迁移
-- 只给 source_configs 加字段（不动已有数据），不改登录/QQ 回调/用户系统/一期功能。
-- 注意：migration 编号顺延线上：021 用户软删除（线上）、022 APK 元数据（线上）、023 p22 events/recommendations（线上），本期用 024。

alter table source_configs add column if not exists api_url text not null default '';
alter table source_configs add column if not exists source_type text not null default 'vod';   -- vod / live / music / tvbox
alter table source_configs add column if not exists category text not null default '';
alter table source_configs add column if not exists sort_order integer not null default 0;
alter table source_configs add column if not exists response_ms integer;
alter table source_configs add column if not exists last_error text not null default '';

create index if not exists idx_source_configs_type on source_configs (source_type);
create index if not exists idx_source_configs_enabled on source_configs (enabled, sort_order);

-- 种子源补真实 api_url（取自前端 src/data/vod/sources.ts / tvlive.ts / audius.ts；不编造）。
-- 只在 api_url 为空时补，不覆盖线上管理员已经改过的值（幂等）。
update source_configs set api_url = 'https://api.guangsuapi.com/api.php/provide/vod/', source_type = 'vod', sort_order = 10
  where internal_key = 'guangsu' and coalesce(api_url, '') = '';
update source_configs set api_url = 'https://hhzyapi.com/api.php/provide/vod/', source_type = 'vod', sort_order = 20
  where internal_key = 'hhzy' and coalesce(api_url, '') = '';
update source_configs set api_url = 'https://www.huyaapi.com/api.php/provide/vod/', source_type = 'vod', sort_order = 30
  where internal_key = 'huya' and coalesce(api_url, '') = '';
update source_configs set api_url = 'https://dd.jzcbed.xyz/api.php/provide/vod/', source_type = 'vod', sort_order = 40
  where internal_key = 'dd' and coalesce(api_url, '') = '';
update source_configs set api_url = 'https://play.iptv365.org/欧歌/lives/an装🅱na.txt', source_type = 'live', sort_order = 50
  where internal_key = 'ouge-lives' and coalesce(api_url, '') = '';
update source_configs set api_url = 'https://api.audius.co/v1', source_type = 'music', sort_order = 60
  where internal_key = 'audius' and coalesce(api_url, '') = '';
-- 其余种子源（如有）类型保持默认 vod；找不到地址的留空并在交付说明中列出。
