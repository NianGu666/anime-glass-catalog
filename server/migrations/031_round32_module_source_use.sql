-- 第三十二轮 · 全模块来源（壁纸 + 实际使用检测）· 幂等迁移
-- 依赖 029（source_configs 三阶段字段）已执行

-- 1) 实际使用检测字段（不同模块不同：影视/音乐/直播/短剧/动漫 = 实际播放；小说 = 实际阅读；漫画 = 章节+图片；壁纸 = 图片加载下载）
alter table source_configs add column if not exists use_status text not null default 'unknown';
alter table source_configs add column if not exists use_checked_at timestamptz;
alter table source_configs add column if not exists use_error text not null default '';
alter table source_configs add column if not exists use_sample text not null default '';

-- 2) 壁纸类型：source_type 值加 'wallpaper'（无 DB 约束，业务层白名单已加）
-- 3) 已有三阶段检测结果回填：use_status = play_status（同一语义，旧数据）
update source_configs set use_status = play_status where use_status = 'unknown' and play_status <> 'unknown';
