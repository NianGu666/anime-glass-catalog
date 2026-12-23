-- APK 上传：版本记录保存文件大小 / sha256 / 文件名
alter table app_versions add column if not exists file_size bigint;
alter table app_versions add column if not exists file_sha256 text not null default '';
alter table app_versions add column if not exists file_name text not null default '';
