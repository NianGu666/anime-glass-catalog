/**
 * 第二十三轮 · 数据源管理升级（v3）· 自动化接口测试
 * 覆盖：migration 024（source_configs 新字段 + 种子源 api_url）
 *       · 后台 sources 列表/新增/编辑/删除（api_url、source_type、category、sort_order、response_ms、last_error）
 *       · 一键测速 POST /api/admin/sources/check-all（VOD ?ac=list、5s 超时、request_status/response_ms/last_checked_at）
 *       · TVBox 导入 POST /api/admin/sources/import-tvbox（容错 JSON、type0/1 enabled、type3 仅TVBox客户端 enabled=false、lives→live、幂等）
 *       · GET /api/v1/sources 未登录 401、登录后只下发 enabled=true 且带 api_url/type/category/sortOrder，不暴露后台字段
 *       · 操作日志 operation_logs：source_create/source_update/source_delete/sources_check_all/sources_import_tvbox
 *       · db.mjs exec 修复（pg Pool 有 exec）
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r23-src-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8890', ADMIN = 'http://127.0.0.1:8891'
const PROBE_PORT = 8895

// ---- mock 源：/vod (VOD ac=list 200 JSON)、/slow (永不响应 → 5s timeout 超时不真的等 5 秒？这里等真实 5 秒一次)、/bad (500)
const hits = {}
const probe = http.createServer((req, res) => {
  const u = req.url || '/'
  hits[u] = (hits[u] || 0) + 1
  if (u.startsWith('/vod')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 1, list: [] })); return }
  if (u.startsWith('/slow')) { /* never answer */ return }
  if (u.startsWith('/bad')) { res.writeHead(500); res.end('err'); return }
  res.writeHead(404); res.end('nf')
})
await new Promise((r) => probe.listen(PROBE_PORT, '127.0.0.1', r))

// ---- mock TVBox 配置：33 type3 + 1 type1 + 3 lives，带注释 / 尾逗号（非标准 JSON）
const tvboxObj = {
  sites: [
    { key: 'feifan', name: '非凡资源', type: 1, api: 'http://127.0.0.1:8895/vod', searchable: 1, quickSearch: 1, filterable: 1 },
    ...Array.from({ length: 33 }, (_, i) => ({ key: 'spider' + (i + 1), name: '爬虫源' + (i + 1), type: 3, api: 'csp_Spider' + (i + 1), searchable: 1, filterable: 1, ext: '/json/spider' + (i + 1) + '.json' })),
  ],
  lives: [
    { name: 'live group A', type: 0, url: 'http://127.0.0.1:8895/liveA.m3u', playerType: 1, ua: '', epg: '' },
    { name: 'live group B', type: 0, url: 'http://127.0.0.1:8895/liveB.m3u', playerType: 1, ua: '', epg: '' },
    { name: 'live group C', type: 0, url: 'http://127.0.0.1:8895/liveC.m3u', playerType: 1, ua: '', epg: '' },
  ],
}
let tvboxText = JSON.stringify(tvboxObj, null, 2)
// 加注释 + 尾逗号（容错 JSON）
tvboxText = '// TVBox config (mock, comments allowed)\n' + tvboxText.replace('"sites": [', '"sites": [ /* comment */ ').replace(/\n  \]\n\}/, ',\n  ]\n}')
tvboxText = tvboxText.replace('"lives": [', '"lives": [\n    // lives comment\n').replace(/\]\s*\}?$/, '] }')
const tvboxServer = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(tvboxText) })
const TVBOX_PORT = 8896
await new Promise((r) => tvboxServer.listen(TVBOX_PORT, '127.0.0.1', r))

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8890', ADMIN_PORT: '8891', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''
proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 80; i++) { try { const r = await fetch(API + '/api/health'); if (r.ok) break } catch {} await wait(300) }

async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null; try { data = await r.json() } catch {}
  return { status: r.status, data }
}

try {
  const h = await j('GET', API + '/api/health')
  rec('0. 服务启动 + 024 migration 已应用（health db ok）', h.status === 200 && h.data.db === 'ok', bootLog.slice(0, 120))
  const al = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })
  const aTok = al.data?.token
  rec('0. 管理员登录', al.status === 200 && !!aTok)

  // ===== 1. migration 024 字段 + 种子源 api_url =====
  const list = await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)
  const items = list.data.items
  const seed = { guangsu: 'https://api.guangsuapi.com/api.php/provide/vod/', hhzy: 'https://hhzyapi.com/api.php/provide/vod/', huya: 'https://www.huyaapi.com/api.php/provide/vod/', dd: 'https://dd.jzcbed.xyz/api.php/provide/vod/', 'ouge-lives': 'https://play.iptv365.org/欧歌/lives/an装🅱na.txt', audius: 'https://api.audius.co/v1' }
  const seedsOk = Object.entries(seed).every(([k, v]) => items.find((x) => x.internal_key === k)?.api_url === v)
  rec('1. 024 新字段存在（api_url/source_type/category/sort_order/response_ms/last_error）', ['api_url', 'source_type', 'category', 'sort_order', 'response_ms', 'last_error'].every((k) => k in (items[0] || {})))
  rec('1. 6 个种子源已补真实 api_url（来自前端代码，不编造）', seedsOk, items.filter((x) => ['guangsu', 'hhzy', 'huya', 'dd', 'ouge-lives', 'audius'].includes(x.internal_key)).map((x) => `${x.internal_key}:${x.source_type}:${String(x.api_url).slice(0, 40)}`).join(' | '))
  rec('1. 种子源类型正确（4 VOD + 1 live + 1 music）', ['guangsu', 'hhzy', 'huya', 'dd'].every((k) => items.find((x) => x.internal_key === k).source_type === 'vod') && items.find((x) => x.internal_key === 'ouge-lives').source_type === 'live' && items.find((x) => x.internal_key === 'audius').source_type === 'music')
  rec('1. sort_order 种子按 10/20/30/40/50/60 设置（列表按 sort_order 排）', items.find((x) => x.internal_key === 'guangsu').sort_order === 10 && items.find((x) => x.internal_key === 'audius').sort_order === 60)

  // ===== 2. 后台 CRUD：新增（带 api_url/type/category/sort）→ 编辑 → 删除二次确认（后端 delete）=====
  const c1 = await j('POST', ADMIN + '/api/admin/sources', { name: 'R23测试VOD', internalKey: 'r23-vod', apiUrl: `http://127.0.0.1:${PROBE_PORT}/vod`, sourceType: 'vod', category: '电影', sortOrder: 5, enabled: true }, aTok)
  rec('2. 新增数据源（api_url/source_type/category/sort_order）→ 201', c1.status === 201 && c1.data.item.api_url === `http://127.0.0.1:${PROBE_PORT}/vod` && c1.data.item.source_type === 'vod' && c1.data.item.category === '电影' && c1.data.item.sort_order === 5)
  const badUrl = await j('POST', ADMIN + '/api/admin/sources', { name: '坏地址', apiUrl: 'ftp://x', sourceType: 'vod' }, aTok)
  const badType = await j('POST', ADMIN + '/api/admin/sources', { name: '坏类型', apiUrl: 'https://x.com/a', sourceType: 'hack' }, aTok)
  rec('2. 非法 api_url / source_type → 400', badUrl.status === 400 && badType.status === 400)
  const e1 = await j('PATCH', ADMIN + '/api/admin/sources/' + c1.data.item.id, { name: 'R23测试VOD-改', apiUrl: `http://127.0.0.1:${PROBE_PORT}/vod2`, category: '剧集', sortOrder: 6 }, aTok)
  rec('2. 编辑数据源（名称/api_url/分类/排序）生效', e1.status === 200 && e1.data.item.name === 'R23测试VOD-改' && e1.data.item.api_url.includes('/vod2') && e1.data.item.category === '剧集' && e1.data.item.sort_order === 6, 'status=' + e1.status + ' item=' + JSON.stringify(e1.data && e1.data.item).slice(0, 200))
  // 排序：列表按 sort_order 升序
  const list2 = await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)
  rec('2. 列表按 sort_order 排序（sort_order=5 的 R23 测试源在 sort_order=10 的光速之前）', list2.data.items.findIndex((x) => x.internal_key === 'r23-vod') < list2.data.items.findIndex((x) => x.internal_key === 'guangsu'))

  // ===== 3. 一键测速 check-all =====
  const slowSrc = await j('POST', ADMIN + '/api/admin/sources', { name: 'R23超时源', internalKey: 'r23-slow', apiUrl: `http://127.0.0.1:${PROBE_PORT}/slow`, sourceType: 'vod', sortOrder: 7, enabled: true }, aTok)
  const badSrc = await j('POST', ADMIN + '/api/admin/sources', { name: 'R23错误源', internalKey: 'r23-bad', apiUrl: `http://127.0.0.1:${PROBE_PORT}/bad`, sourceType: 'vod', sortOrder: 8, enabled: true }, aTok)
  const t0 = Date.now()
  const ca = await j('POST', ADMIN + '/api/admin/sources/check-all', {}, aTok)
  const elapsed = Date.now() - t0
  rec('3. 一键测速接口 200 + 返回每个源结果（total/okCount/results）', ca.status === 200 && Array.isArray(ca.data.results) && ca.data.total === ca.data.results.length && ca.data.total >= 9, JSON.stringify({ total: ca.data.total, okCount: ca.data.okCount }).slice(0, 100))
  const rVod = ca.data.results.find((x) => x.name === 'R23测试VOD-改')
  rec('3. VOD 源用 ?ac=list 请求且 200 → ok=true + responseMs', rVod && rVod.ok === true && rVod.responseMs >= 0 && hits['/vod2?ac=list'] >= 1, JSON.stringify(rVod))
  const rSlow = ca.data.results.find((x) => x.name === 'R23超时源')
  rec('3. 超时源 5 秒上限 → 超时失败（responseMs ≈5000）', rSlow && rSlow.ok === false && rSlow.status === 'timeout' && rSlow.responseMs >= 4900 && rSlow.responseMs < 6500, JSON.stringify(rSlow))
  const slowRows = ca.data.results.filter((x) => x.responseMs !== null && x.responseMs !== undefined)
  rec('3. 每个源的响应时间都不超过 5 秒超时上限（含种子源真实地址）；总耗时=' + elapsed + 'ms', slowRows.every((x) => x.responseMs < 6500), 'max=' + Math.max(...slowRows.map((x) => x.responseMs)))
  const rBad = ca.data.results.find((x) => x.name === 'R23错误源')
  rec('3. HTTP 500 源 → ok=false（status=500）', rBad && rBad.ok === false && rBad.status === '500')
  const listAfter = await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)
  const rowVod = listAfter.data.items.find((x) => x.name === 'R23测试VOD-改')
  rec('3. 测速后写回：request_status=200 + response_ms + last_checked_at', rowVod.request_status === '200' && typeof rowVod.response_ms === 'number' && !!rowVod.last_checked_at, JSON.stringify({ rs: rowVod.request_status, ms: rowVod.response_ms }))
  const rowSlow = listAfter.data.items.find((x) => x.name === 'R23超时源')
  rec('3. 超时源写回 request_status=timeout + last_error（不装成功）', rowSlow.request_status === 'timeout' && !!rowSlow.last_error, rowSlow.last_error)
  rec('3. 测速写 operation_logs（sources_check_all）', (await j('GET', ADMIN + '/api/admin/logs?limit=50', undefined, aTok)).data.items.some((l) => l.action === 'sources_check_all'))

  // ===== 4. TVBox 导入：mock 33 type3 + 1 type1 + 3 lives =====
  const imp = await j('POST', ADMIN + '/api/admin/sources/import-tvbox', { url: `http://127.0.0.1:${TVBOX_PORT}/tv.json` }, aTok)
  rec('4. TVBox 导入返回统计：33 type3 / 1 type1 / 3 lives', imp.status === 200 && imp.data.sites === 34 && imp.data.type3 === 33 && imp.data.type1 === 1 && imp.data.lives === 3, JSON.stringify(imp.data).slice(0, 200))
  rec('4. 导入统计：不兼容=33（type3）、新增=type1 + lives = 4 条 enabled 入库', imp.data.incompatible === 33 && imp.data.added === 4, `added=${imp.data.added} incompatible=${imp.data.incompatible}`)
  const listImp = (await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)).data.items
  const ff = listImp.find((x) => x.internal_key === 'tvbox:feifan')
  rec('4. type1 导入 enabled=true + api_url 正确（TVBox type1 进可用源）', !!ff && ff.enabled === true && ff.api_url.includes('/vod') && ff.source_type === 'tvbox', JSON.stringify(ff && { e: ff.enabled, a: ff.api_url, t: ff.source_type }))
  const sp = listImp.find((x) => x.internal_key === 'tvbox:spider1')
  rec('4. type3 导入 enabled=false + 标记「仅TVBox客户端」+ 不假装可用', !!sp && sp.enabled === false && /仅TVBox客户端/.test(sp.compat) && sp.config_status === 'unsupported', JSON.stringify(sp && { e: sp.enabled, c: sp.compat, s: sp.config_status }))
  const liveA = listImp.find((x) => x.internal_key && x.internal_key.startsWith('tvbox-live:'))
  rec('4. lives 导入 source_type=live + enabled=true', !!liveA && liveA.source_type === 'live' && liveA.enabled === true && listImp.filter((x) => x.source_type === 'live' && x.internal_key.startsWith('tvbox-live:')).length === 3)
  // 幂等：再导一次
  const imp2 = await j('POST', ADMIN + '/api/admin/sources/import-tvbox', { url: `http://127.0.0.1:${TVBOX_PORT}/tv.json` }, aTok)
  const listImp2 = (await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)).data.items
  rec('4. 重复导入幂等：不新增重复行（added=0 / updated=37 / 行数不变）', imp2.status === 200 && imp2.data.added === 0 && imp2.data.updated === 37 && imp2.data.incompatibleUpdated === 33 && listImp2.length === listImp.length, JSON.stringify({ a: imp2.data.added, u: imp2.data.updated }))
  rec('4. 导入写 operation_logs（sources_import_tvbox）', (await j('GET', ADMIN + '/api/admin/logs?limit=80', undefined, aTok)).data.items.some((l) => l.action === 'sources_import_tvbox'))
  const badImp = await j('POST', ADMIN + '/api/admin/sources/import-tvbox', { url: 'not-url' }, aTok)
  rec('4. 非法 TVBox 地址 → 400', badImp.status === 400)

  // ===== 5. GET /api/v1/sources：未登录 401；登录后只出 enabled=true 且带 api_url =====
  const anon = await j('GET', API + '/api/v1/sources')
  rec('5. /api/v1/sources 未登录 → 401（p22 登录限制保持）', anon.status === 401)
  const U = 'r23u' + Date.now().toString(36).slice(-5)
  await j('POST', API + '/api/v1/auth/register', { username: U, email: U + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const login = await j('POST', API + '/api/v1/auth/login', { account: U, password: 'Test12345' })
  const uTok = login.data.token
  const pub = await j('GET', API + '/api/v1/sources', undefined, uTok)
  const pItems = pub.data.items || []
  rec('5. 登录后 /api/v1/sources 200 + 只出 enabled=true 的源（type3 的 disabled 源不出现）', pub.status === 200 && pItems.length > 0 && !pItems.some((x) => /爬虫源/.test(x.name)), 'n=' + pItems.length)
  const hasApiUrl = pItems.some((x) => x.apiUrl === 'https://api.guangsuapi.com/api.php/provide/vod/')
  rec('5. 下发字段含 name/type/api_url/category/sort_order（apiUrl 为真实源地址）', hasApiUrl && pItems.every((x) => 'name' in x && 'type' in x && 'apiUrl' in x && 'category' in x && 'sortOrder' in x), JSON.stringify(pItems[0]).slice(0, 200))
  rec('5. 不暴露后台字段（internal_key / config_status / error / compat / enabled / response_ms / last_error 都不在）', pItems.every((x) => !('internal_key' in x) && !('config_status' in x) && !('error' in x) && !('compat' in x) && !('enabled' in x) && !('response_ms' in x) && !('last_error' in x)))
  rec('5. type3 源（仅TVBox客户端）enabled=false 不下发', !pItems.some((x) => x.type === 'tvbox' && /仅TVBox客户端/.test(String(x.compat || ''))))
  // 禁用源不下发
  await j('PATCH', ADMIN + '/api/admin/sources/' + c1.data.item.id, { enabled: false }, aTok)
  const pub2 = await j('GET', API + '/api/v1/sources', undefined, uTok)
  rec('5. 后台停用某源 → /api/v1/sources 不再下发该源（只出 enabled=true）', !pub2.data.items.some((x) => x.name === 'R23测试VOD-改'))
  await j('PATCH', ADMIN + '/api/admin/sources/' + c1.data.item.id, { enabled: true }, aTok)

  // ===== 6. 删除 + 日志 + 权限 =====
  const del = await j('DELETE', ADMIN + '/api/admin/sources/' + badSrc.data.item.id, undefined, aTok)
  const listEnd = (await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)).data.items
  rec('6. 删除数据源生效（列表不再有）', del.status === 200 && !listEnd.some((x) => x.id === badSrc.data.item.id))
  const logs = (await j('GET', ADMIN + '/api/admin/logs?limit=200', undefined, aTok)).data.items.map((l) => l.action)
  rec('6. 数据源增删改 / 导入 / 测速 都写 operation_logs', ['source_create', 'source_update', 'source_delete', 'sources_check_all', 'sources_import_tvbox'].every((a) => logs.includes(a)), [...new Set(logs)].filter((x) => /source/i.test(x)).join(','))
  rec('6. 普通用户 token 调 check-all / import-tvbox → 401（requireAdmin）', (await j('POST', ADMIN + '/api/admin/sources/check-all', {}, uTok)).status === 401 && (await j('POST', ADMIN + '/api/admin/sources/import-tvbox', { url: 'https://x.com/a' }, uTok)).status === 401)

  // ===== 7. db.mjs exec 修复（PgPool 无 exec 时补转发）=====
  const dbSrc = fs.readFileSync(path.join(SERVER, 'src/db.mjs'), 'utf8')
  rec('7. db.mjs 给 pg Pool 补 exec 转发（typeof impl.exec !== function → impl.exec = query）', dbSrc.includes("typeof impl.exec !== 'function'") && dbSrc.includes('impl.exec = async (sql)'))

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) {
  console.log('TEST ERROR', (e && e.stack) || e)
  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)')
} finally {
  proc.kill('SIGTERM'); await wait(500)
  try { probe.close() } catch {}
  try { tvboxServer.close() } catch {}
  try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
