/**
 * 第二十四轮 · 数据看板 + 源智能调度 + 推荐位 + TVBox 文件导入 · 自动化接口测试
 * 覆盖：GET /api/admin/dashboard/stats（今日/昨日注册/活跃/播放 + 7/30 天趋势）
 *       · 调度：interval 默认 1800、dispatch_runs 记录、/dispatch/status、/api/v1/sources 按 response_ms 排序
 *       · 推荐位：CRUD + GET /api/v1/recommendations 只下发上线项（保持登录）
 *       · TVBox 文件上传：import-tvbox-file（multipart）统计 33/1/3，与 URL 共用；重复导入 updated=37/incompatibleUpdated=33
 *       · 调度恢复：连续失败 3 次自动停用 → 连续成功自动启用（threshold=1 快测）
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r24-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8940', ADMIN = 'http://127.0.0.1:8941', P = 8945

let flaky = 'fail'
const probe = http.createServer((req, res) => {
  const u = req.url || ''
  if (u.startsWith('/ok')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"list":[]}'); return }
  if (u.startsWith('/flaky')) { if (flaky === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"list":[]}') } else { res.writeHead(500); res.end('x') } return }
  res.writeHead(404); res.end()
})
await new Promise((r) => probe.listen(P, '127.0.0.1', r))

const tvbox = { sites: [{ key: 'ff24', name: '非凡24', type: 1, api: `http://127.0.0.1:${P}/ok` }, ...Array.from({ length: 33 }, (_, i) => ({ key: 'sp24' + i, name: '爬虫24-' + i, type: 3, api: 'csp_x' + i }))], lives: [{ name: 'l24a', url: `http://127.0.0.1:${P}/ok` }, { name: 'l24b', url: `http://127.0.0.1:${P}/ok` }, { name: 'l24c', url: `http://127.0.0.1:${P}/ok` }] }
const tvboxText = '// comment\n' + JSON.stringify(tvbox)
const tbs = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(tvboxText) })
await new Promise((r) => tbs.listen(8946, '127.0.0.1', r))

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8940', ADMIN_PORT: '8941', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''; proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 80; i++) { try { if ((await fetch(API + '/api/health')).ok) break } catch {} await wait(300) }

async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let d = null; try { d = await r.json() } catch {}
  return { status: r.status, data: d }
}

try {
  rec('0. 服务启动（024→025 migration 应用，health db ok）', (await j('GET', API + '/api/health')).data.db === 'ok', bootLog.slice(0, 80))
  const aTok = (await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })).data.token
  rec('0. 管理员登录', !!aTok)

  // ===== 1. 数据看板 stats =====
  // 造数据：2 个注册用户 + 1 个登录 + 事件
  const U1 = 'r24a' + Date.now().toString(36).slice(-4), U2 = 'r24b' + Date.now().toString(36).slice(-4)
  await j('POST', API + '/api/v1/auth/register', { username: U1, email: U1 + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  await j('POST', API + '/api/v1/auth/register', { username: U2, email: U2 + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const L1 = await j('POST', API + '/api/v1/auth/login', { account: U1, password: 'Test12345' })
  const uTok = L1.data.token
  await j('POST', API + '/api/v1/events', { events: [{ eventType: 'music_play', module: 'music' }, { eventType: 'video_play', module: 'drama' }] }, uTok)
  const st = await j('GET', ADMIN + '/api/admin/dashboard/stats', undefined, aTok)
  rec('1. GET /api/admin/dashboard/stats 200：today/yesterday/totals/trends', st.status === 200 && 'today' in st.data && 'yesterday' in st.data && !!st.data.trends, JSON.stringify(st.data && st.data.today))
  rec('1. 今日注册=2 / 今日活跃≥1 / 今日播放=2（真实 events）', st.data.today.register === 2 && st.data.today.active >= 1 && st.data.today.play === 2, JSON.stringify(st.data.today))
  rec('1. 昨日注册/活跃/播放 字段存在（数值）', typeof st.data.yesterday.register === 'number' && typeof st.data.yesterday.active === 'number' && typeof st.data.yesterday.play === 'number')
  rec('1. 7/30 天趋势：register7/30, active7/30, play7/30 均 7 / 30 点', st.data.trends.register7.length === 7 && st.data.trends.register30.length === 30 && st.data.trends.active7.length === 7 && st.data.trends.play30.length === 30)
  rec('1. 今日注册趋势点与 KPI 一致（最后一点=2）', st.data.trends.register7[6].count === 2 && st.data.trends.register30[29].count === 2)
  rec('1. 看板 stats 需管理员（未登录 401）', (await j('GET', ADMIN + '/api/admin/dashboard/stats')).status === 401)

  // ===== 2. 调度：interval 默认 1800 / dispatch_runs / status / sources 按 response_ms 排 =====
  const ds = await j('GET', ADMIN + '/api/admin/sources/dispatch/settings', undefined, aTok)
  rec('2. 调度间隔默认 1800 秒（30 分钟，025 migration 已改）', ds.data.settings.interval_seconds === 1800, JSON.stringify(ds.data.settings.interval_seconds))
  const srcOk = await j('POST', ADMIN + '/api/admin/sources', { name: 'R24快源', internalKey: 'r24-fast', apiUrl: `http://127.0.0.1:${P}/ok`, sourceType: 'vod', sortOrder: 1, enabled: true }, aTok)
  const srcFast = srcOk.data.item
  // check-all 会更新 response_ms；post 后走 /api/v1/sources 看是否按 response_ms 升序
  await j('POST', ADMIN + '/api/admin/sources/check-all', {}, aTok)
  // 人工把 fast 的 response_ms 设大一点用 check 无法控制（都是 ~1ms），这里直接以 setup 结果校验排序：先按 response_ms 字段存在
  const pubU = 'r24u' + Date.now().toString(36).slice(-4)
  await j('POST', API + '/api/v1/auth/register', { username: pubU, email: pubU + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const pubTok = (await j('POST', API + '/api/v1/auth/login', { account: pubU, password: 'Test12345' })).data.token
  const pubSrc = await j('GET', API + '/api/v1/sources', undefined, pubTok)
  rec('2. /api/v1/sources 登录后 200 且字段仍带 apiUrl/type/category/sortOrder', pubSrc.status === 200 && pubSrc.data.items.length > 0 && 'apiUrl' in pubSrc.data.items[0] && 'type' in pubSrc.data.items[0])
  // 按 response_ms 升序：取带 latencyMs 的序列检查非降序（未测速 null 排最后已由实现处理）
  const lats = pubSrc.data.items.map((x) => x.latencyMs).filter((x) => x !== null && x !== undefined)
  rec('2. /api/v1/sources 按 response_ms 升序（latencyMs 序列非降）', lats.every((v, i, a) => i === 0 || a[i - 1] <= v), JSON.stringify(lats.slice(0, 8)))
  // 强制 scheduler 运行一次 → dispatch_runs
  const run = await j('POST', ADMIN + '/api/admin/sources/dispatch/run', {}, aTok)
  rec('2. 手动调度 run 200（checked 数）', run.status === 200 && typeof run.data.checked === 'number')
  const sch = await j('GET', ADMIN + '/api/admin/sources/dispatch/status', undefined, aTok)
  rec('2. GET /api/admin/sources/dispatch/status：scheduler 状态 + runs 记录', sch.status === 200 && !!sch.data.scheduler && Array.isArray(sch.data.runs) && sch.data.runs.length >= 1, JSON.stringify(sch.data && sch.data.scheduler && { running: sch.data.scheduler.running, interval: sch.data.scheduler.intervalSeconds }))
  rec('2. 调度运行写入 dispatch_runs（trigger=manual）', sch.data.runs.some((x) => x.trigger === 'manual' && x.checked >= 0))

  // ===== 3. 故障自动停用 / 恢复（threshold=2 快测）=====
  const fl = await j('POST', ADMIN + '/api/admin/sources', { name: 'R24波动源', internalKey: 'r24-flaky', apiUrl: `http://127.0.0.1:${P}/flaky`, sourceType: 'vod', sortOrder: 2, enabled: true }, aTok)
  await j('PUT', ADMIN + '/api/admin/sources/dispatch/settings', { failThreshold: 2, recoverThreshold: 2, timeoutMs: 2000, maxConcurrency: 2, intervalSeconds: 1800, enabled: true }, aTok)
  await j('POST', ADMIN + '/api/admin/sources/' + fl.data.item.id + '/check', {}, aTok)
  const f2 = await j('POST', ADMIN + '/api/admin/sources/' + fl.data.item.id + '/check', {}, aTok)
  rec('3. 连续失败达到阈值 → health=disabled_auto（自动停用）', f2.data.result.health === 'disabled_auto', JSON.stringify(f2.data.result))
  flaky = 'ok'
  await j('POST', ADMIN + '/api/admin/sources/' + fl.data.item.id + '/check', {}, aTok)
  const r2 = await j('POST', ADMIN + '/api/admin/sources/' + fl.data.item.id + '/check', {}, aTok)
  rec('3. 连续成功达到恢复阈值 → 自动恢复 healthy', r2.data.result.health === 'healthy')
  const dl = await j('GET', ADMIN + '/api/admin/sources/dispatch/logs?limit=30', undefined, aTok)
  rec('3. 自动停用/恢复写调度日志（auto_disable + auto_enable）', dl.data.items.some((l) => l.action === 'auto_disable') && dl.data.items.some((l) => l.action === 'auto_enable'))

  // ===== 4. 推荐位：CRUD + GET /api/v1/recommendations 只下发上线项 =====
  const rec0 = await j('GET', API + '/api/v1/recommendations')
  rec('4. /api/v1/recommendations 未登录 401（保持 p22 登录限制）', rec0.status === 401)
  const cr = await j('POST', ADMIN + '/api/admin/recommendations', { slot: 'banner', title: 'R24 推荐位', subtitle: 's', targetType: 'route', targetUrl: '/media/music', sortOrder: 1, enabled: true }, aTok)
  rec('4. 推荐位新增 201（slot/title/封面/跳转/排序/上下线）', cr.status === 201 && cr.data.item.title === 'R24 推荐位')
  const rlist = await j('GET', API + '/api/v1/recommendations?slot=banner', undefined, pubTok)
  rec('4. 登录后推荐接口下发该上线项', rlist.status === 200 && rlist.data.items.some((x) => x.title === 'R24 推荐位'))
  await j('POST', ADMIN + '/api/admin/recommendations/' + cr.data.item.id + '/unpublish', {}, aTok)
  const rlist2 = await j('GET', API + '/api/v1/recommendations?slot=banner', undefined, pubTok)
  rec('4. 下线后不再下发', !rlist2.data.items.some((x) => x.title === 'R24 推荐位'))
  await j('DELETE', ADMIN + '/api/admin/recommendations/' + cr.data.item.id, undefined, aTok)

  // ===== 5. TVBox 文件上传（multipart） =====
  const fd = new FormData()
  fd.append('file', new Blob([tvboxText], { type: 'application/json' }), 'tvbox.json')
  const fres = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd })
  const fdata = await fres.json()
  rec('5. import-tvbox-file（multipart）200：sites 34 / type3 33 / type1 1 / lives 3', fres.status === 200 && fdata.sites === 34 && fdata.type3 === 33 && fdata.type1 === 1 && fdata.lives === 3, JSON.stringify(fdata).slice(0, 200))
  rec('5. 文件导入统计 added=4 / incompatible=33（首次）', fdata.added === 4 && fdata.incompatible === 33)
  // 再导一次（同文件）→ updated=37 / incompatibleUpdated=33
  const fd2 = new FormData(); fd2.append('file', new Blob([tvboxText]), 'tvbox.json')
  const fres2 = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd2 })
  const fdata2 = await fres2.json()
  rec('5. 第二次文件导入 updated=37（含 type3 不兼容更新）+ incompatibleUpdated=33 + added=0', fdata2.added === 0 && fdata2.updated === 37 && fdata2.incompatibleUpdated === 33, JSON.stringify(fdata2).slice(0, 200))
  // URL 导入也走同一统计口径
  const ures = await j('POST', ADMIN + '/api/admin/sources/import-tvbox', { url: 'http://127.0.0.1:8946/tv.json' }, aTok)
  rec('5. URL 导入共用统计口径（updated=37 / incompatibleUpdated=33）', ures.status === 200 && ures.data.updated === 37 && ures.data.incompatibleUpdated === 33)
  // 非 multipart → 400
  const bad = await j('POST', ADMIN + '/api/admin/sources/import-tvbox-file', { x: 1 }, aTok)
  rec('5. 非 multipart 调 import-tvbox-file → 400', bad.status === 400)
  rec('5. 文件导入写 operation_logs（source=file）', (await j('GET', ADMIN + '/api/admin/logs?limit=100', undefined, aTok)).data.items.some((l) => l.action === 'sources_import_tvbox'))

  // ===== 6. 全分类源导入（第二十四轮 · novel/comic/shortdrama + 分类筛选 + ?type= 过滤） =====
  const cat = await j('POST', ADMIN + '/api/admin/sources/import-category', { type: 'novel', items: [{ name: 'R24小说接口', apiUrl: `http://127.0.0.1:${P}/ok` }, { name: 'R24小说接口2', apiUrl: `http://127.0.0.1:${P}/ok2` }] }, aTok)
  rec('6. 分类源导入 import-category（type=novel）→ added 2', cat.status === 200 && cat.data.added === 2 && cat.data.type === 'novel', JSON.stringify(cat.data).slice(0, 200))
  const catAgain = await j('POST', ADMIN + '/api/admin/sources/import-category', { type: 'novel', items: [{ name: 'R24小说接口', apiUrl: `http://127.0.0.1:${P}/ok` }] }, aTok)
  rec('6. 分类源重复导入 → updated 1（幂等，同 internal_key）', catAgain.data.added === 0 && catAgain.data.updated === 1)
  const catComic = await j('POST', ADMIN + '/api/admin/sources/import-category', { type: 'comic', items: [{ name: 'R24漫画接口', apiUrl: `http://127.0.0.1:${P}/ok` }] }, aTok)
  const catSd = await j('POST', ADMIN + '/api/admin/sources/import-category', { type: 'shortdrama', items: [{ name: 'R24短剧接口', apiUrl: `http://127.0.0.1:${P}/ok` }] }, aTok)
  rec('6. 分类源导入支持 comic / shortdrama（source_type 扩展）', catComic.data.added === 1 && catSd.data.added === 1)
  const catBad = await j('POST', ADMIN + '/api/admin/sources/import-category', { type: 'bogus', items: [{ name: 'x', apiUrl: 'http://x' }] }, aTok)
  rec('6. 未知分类 → 400 或 skipped（不写入非法类型）', catBad.status === 400 || (catBad.data && catBad.data.skipped >= 1), JSON.stringify(catBad.data).slice(0, 120))
  const byType = await j('GET', ADMIN + '/api/admin/sources?type=novel', undefined, aTok)
  rec('6. 后台数据源页按分类筛选 ?type=novel → 只返回 novel 源', byType.status === 200 && byType.data.items.length >= 2 && byType.data.items.every((x) => x.source_type === 'novel'))
  const pubNovel = await j('GET', API + '/api/v1/sources?type=novel', undefined, pubTok)
  rec('6. App /api/v1/sources?type=novel 只下发 novel 类型', pubNovel.status === 200 && pubNovel.data.items.length >= 2 && pubNovel.data.items.every((x) => x.type === 'novel'), JSON.stringify((pubNovel.data.items || []).map((x) => x.name + ':' + x.type)).slice(0, 200))
  const pubComic = await j('GET', API + '/api/v1/sources?type=comic', undefined, pubTok)
  rec('6. App /api/v1/sources?type=comic 只下发 comic 类型', pubComic.status === 200 && pubComic.data.items.length >= 1 && pubComic.data.items.every((x) => x.type === 'comic'))
  const pubAll = await j('GET', API + '/api/v1/sources', undefined, pubTok)
  rec('6. 不带 type → 全部类型（含 novel/comic/shortdrama）', ['novel', 'comic', 'shortdrama'].every((t) => pubAll.data.items.some((x) => x.type === t)))
  const catFile = new FormData(); catFile.append('file', new Blob([JSON.stringify({ type: 'novel', items: [{ name: 'R24小说文件接口', apiUrl: `http://127.0.0.1:${P}/ok` }] })]), 'novel.json')
  const catFileRes = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: catFile })
  const catFileData = await catFileRes.json()
  rec('6. import-tvbox-file 上传分类 JSON（无 sites/lives）→ 走分类源导入 kind=category-json', catFileRes.status === 200 && catFileData.kind === 'category-json' && catFileData.type === 'novel' && catFileData.added === 1, JSON.stringify(catFileData).slice(0, 200))
  const newByType = await j('POST', ADMIN + '/api/admin/sources', { name: 'R24新增小说', sourceType: 'novel', apiUrl: 'http://127.0.0.1:8945/ok', sortOrder: 5, enabled: true }, aTok)
  rec('6. 后台新增数据源 sourceType 支持 novel（normSourceType 扩展）', newByType.status === 201 && newByType.data.item.source_type === 'novel')

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) {
  console.log('TEST ERROR', (e && e.stack) || e)
  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)')
} finally {
  proc.kill('SIGTERM'); await wait(500); try { probe.close() } catch {}; try { tbs.close() } catch {}; try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
