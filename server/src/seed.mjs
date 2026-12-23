/**
 * 念孤工具箱 · 云端服务 · 初始数据（管理员账号 + 数据源记录）
 * 用法：node src/seed.mjs
 */
import { runMigrations, query, one, closeDb } from './db.mjs'
import { seedAdmin } from './app-admin.mjs'

const SOURCES = [
  ['光速资源', 'guangsu', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类'],
  ['火狐资源', 'hhzy', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类'],
  ['虎牙采集', 'huya', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类'],
  ['DD资源', 'dd', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类'],
  ['欧歌直播源', 'ouge-lives', 'live', 'ok', 'parsed', '200', '413 频道 · 870 线路 · 34 分类'],
  ['Audius 公开音乐', 'audius', 'music', 'ok', 'parsed', '200', '公开 API · 完整曲目流'],
]

await runMigrations()
await seedAdmin()
const c = await one('select count(*)::int as c from source_configs')
if (c.c === 0) {
  for (const [name, key, kind, cs, ps, rs, compat] of SOURCES) {
    await query(`insert into source_configs (name, internal_key, config_status, parse_status, request_status, last_checked_at, compat, enabled) values ($1,$2,$3,$4,$5,now(),$6,true)`, [name, key, cs, ps, rs, compat])
  }
}
console.log('seed done')
await closeDb()
