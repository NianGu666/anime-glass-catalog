/**
 * 第三十一轮 · 云端来源管理（三阶段检测 / 配置版本 / 批量操作 / 恢复记录）· 自动化接口测试
 * 覆盖：
 *   1) migration 029 幂等（source_configs 三阶段列 / source_config_meta / source_check_history / source_recovery_events）
 *   2) 配置版本号：新增 / 改地址 / 停用 / 启用 → config_version+1；/api/v1/sources?configVersion 相同 → notModified
 *   3) 真实三阶段检测：连接 ok / 内容 ok / 播放 ok 全通过（mock VOD 站：class + list + m3u8）
 *      · 连接成功但内容空 → content=fail、play=unknown（不得把连接成功当播放成功）
 *      · 内容 ok 但播放地址 404 → play=fail
 *      · HTTP 500 → conn=fail
 *   4) 批量检测 / 批量启用停用（手动停用 → manual_disabled=true，永不被自动恢复）
 *   5) 恢复记录：fail → recover 写 source_recovery_events；source_check_history 有记录
 *   6) 权限：未登录 401；普通用户不能访问 admin 来源接口；/api/v1/sources requireUser
 *   7) anime 类型被接受；note 字段保存；/api/v1/sources 带 contentStatus/playStatus/successRate
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r31-src-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8970', ADMIN = 'http://127.0.0.1:8971', P = 8975

// ---------- mock 站点 ----------
// /vodok : 完整三阶段通过 —— ac=list → class；ac=videolist → list + 播放地址 → /media.m3u8 → #EXTM3U
// /vodempty: ac=list → class；ac=videolist → list: []（内容为空）
// /vodbadplay: 内容 ok，播放地址 404
// /vod500: 一律 500
const hits = {}
const probe = http.createServer((req, res) => {
  const u = req.url || '/'
  hits[u] = (hits[u] || 0) + 1
  const j = (obj) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.startsWith('/vodok')) {
    if (u.includes('ac=list')) return j({ class: [{ type_id: 1, type_name: '电影', type_pid: 0 }, { type_id: 2, type_name: '动漫', type_pid: 0 }] })
    if (u.includes('ac=videolist')) return j({ total: 2, pagecount: 1, list: [{ vod_id: 11, vod_name: '测试片', type_name: '电影', vod_play_url: '第1集$http://127.0.0.1:' + P + '/media.m3u8#第2集$http://127.0.0.1:' + P + '/media2.m3u8' }] })
    return j({})
  }
  if (u.startsWith('/vodempty')) {
    if (u.includes('ac=list')) return j({ class: [{ type_id: 1, type_name: '电影', type_pid: 0 }] })
    if (u.includes('ac=videolist')) return j({ total: 0, pagecount: 0, list: [] })
    return j({})
  }
  if (u.startsWith('/vodbadplay')) {
    if (u.includes('ac=list')) return j({ class: [{ type_id: 1, type_name: '电影', type_pid: 0 }] })
    if (u.includes('ac=videolist')) return j({ total: 1, pagecount: 1, list: [{ vod_id: 1, vod_name: '坏播放', vod_play_url: '第1集$http://127.0.0.1:' + P + '/dead.m3u8' }] })
    return j({})
  }
  if (u.startsWith('/vod500')) { res.writeHead(500); res.end('err'); return }
  if (u.startsWith('/media.m3u8') || u.startsWith('/media2.m3u8')) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); res.end('#EXTM3U\n#EXT-X-VERSION:3\n'); return }
  if (u.startsWith('/dead.m3u8')) { res.writeHead(404); res.end('nf'); return }
  res.writeHead(404); res.end('nf')
})
await new Promise((r) => probe.listen(P, '127.0.0.1', r))

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8970', ADMIN_PORT: '8971', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''; proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 80; i++) { try { if ((await fetch(API + '/api/health')).ok) break } catch {} await wait(300) }

async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null; try { data = await r.json() } catch {}
  return { status: r.status, data }
}

try {
  const h = await j('GET', API + '/api/health')
  rec('0. 服务启动 + 029 migration 已应用（health db ok）', h.status === 200 && h.data.db === 'ok', bootLog.slice(0, 120))
  rec('0. /api/health version = 0.1.2-beta', h.data.version === '0.1.2-beta', h.data.version)
  const al = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })
  const aTok = al.data?.token
  rec('0. 管理员登录', al.status === 200 && !!aTok)

  // 普通用户（验证权限边界）
  const U = 'r31u' + Date.now().toString(36).slice(-4)
  await j('POST', API + '/api/v1/auth/register', { username: U, email: U + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const uTok = (await j('POST', API + '/api/v1/auth/login', { account: U, password: 'Test12345' })).data?.token
  rec('0. 普通用户注册+登录', !!uTok)

  // ===== 1. migration 029 字段 + config_version =====
  const cv0 = await j('GET', ADMIN + '/api/admin/sources/config-version', undefined, aTok)
  rec('1. GET /api/admin/sources/config-version 200 且为数字', cv0.status === 200 && typeof cv0.data.configVersion === 'number', JSON.stringify(cv0.data))
  const list0 = await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)
  const f0 = list0.data.items[0] || {}
  rec('1. source_configs 有三阶段字段（conn_status/content_status/play_status）', 'conn_status' in f0 && 'content_status' in f0 && 'play_status' in f0 && 'note' in f0)
  rec('1. 初始三阶段均为 unknown', f0.conn_status === 'unknown' && f0.content_status === 'unknown' && f0.play_status === 'unknown')

  // ===== 2. 新增来源（含 note / anime）→ config_version 增加 =====
  const c1 = await j('POST', ADMIN + '/api/admin/sources', { name: 'R31完整源', sourceType: 'vod', apiUrl: `http://127.0.0.1:${P}/vodok`, sortOrder: 1, enabled: true, note: '第三十一轮测试用完整源' }, aTok)
  rec('2. 新增来源 201（带 note 字段）', c1.status === 201 && c1.data.item.note === '第三十一轮测试用完整源', JSON.stringify(c1.data?.item?.note))
  const cv1 = await j('GET', ADMIN + '/api/admin/sources/config-version', undefined, aTok)
  rec('2. 新增来源后 configVersion 增加', cv1.data.configVersion > cv0.data.configVersion, `${cv0.data.configVersion} -> ${cv1.data.configVersion}`)
  const anime = await j('POST', ADMIN + '/api/admin/sources', { name: 'R31动漫源', sourceType: 'anime', apiUrl: `http://127.0.0.1:${P}/vodok`, sortOrder: 2, enabled: false }, aTok)
  rec('2. anime（动漫）类型被接受（来源类型不混用）', anime.status === 201 && anime.data.item.source_type === 'anime', JSON.stringify(anime.data?.item?.source_type))
  const badType = await j('POST', ADMIN + '/api/admin/sources', { name: 'x', sourceType: 'bogus', apiUrl: 'http://x' }, aTok)
  rec('2. 非法类型被拒 400', badType.status === 400)

  // ===== 3. 真实三阶段检测 =====
  const idOk = c1.data.item.id
  const ck = await j('POST', ADMIN + '/api/admin/sources/' + idOk + '/check', {}, aTok)
  rec('3. 三阶段检测返回 three 字段', ck.status === 200 && !!ck.data.result.three, JSON.stringify(ck.data.result.three))
  rec('3. 完整源：conn ok / content ok / play ok 全通过', ck.data.result.three.conn === true && ck.data.result.three.content === true && ck.data.result.three.play === true, JSON.stringify(ck.data.result.three))
  const h1 = await j('GET', ADMIN + '/api/admin/sources/health', undefined, aTok)
  const rowOk = h1.data.items.find((x) => x.id === idOk)
  rec('3. 落库：conn_status=ok、content_status=ok、play_status=ok、content_count>0', rowOk.conn_status === 'ok' && rowOk.content_status === 'ok' && rowOk.play_status === 'ok' && Number(rowOk.content_count) > 0, JSON.stringify({ c: rowOk.conn_status, ct: rowOk.content_status, p: rowOk.play_status, n: rowOk.content_count }))
  rec('3. 落库：conn_ms 是真实响应时间（>=0）', typeof rowOk.conn_ms === 'number' && rowOk.conn_ms >= 0)
  rec('3. 落库：三阶段检测时间都有值', !!rowOk.conn_checked_at && !!rowOk.content_checked_at && !!rowOk.play_checked_at)

  // 连接成功但内容为空 → content=fail 且 play 不得为 ok
  const c2 = await j('POST', ADMIN + '/api/admin/sources', { name: 'R31空内容源', sourceType: 'vod', apiUrl: `http://127.0.0.1:${P}/vodempty`, sortOrder: 3, enabled: true }, aTok)
  const ck2 = await j('POST', ADMIN + '/api/admin/sources/' + c2.data.item.id + '/check', {}, aTok)
  rec('3. 连接成功但内容为空 → conn=true content=false play 不为 true（禁止连接成功=播放成功）', ck2.data.result.three.conn === true && ck2.data.result.three.content === false && ck2.data.result.three.play === false, JSON.stringify(ck2.data.result.three))

  // 内容 ok 但播放地址 404 → play=fail
  const c3 = await j('POST', ADMIN + '/api/admin/sources', { name: 'R31坏播放源', sourceType: 'vod', apiUrl: `http://127.0.0.1:${P}/vodbadplay`, sortOrder: 4, enabled: true }, aTok)
  const ck3 = await j('POST', ADMIN + '/api/admin/sources/' + c3.data.item.id + '/check', {}, aTok)
  rec('3. 内容 ok 但播放地址 404 → play=fail（播放地址无效不得显示播放正常）', ck3.data.result.three.content === true && ck3.data.result.three.play === false, JSON.stringify(ck3.data.result.three))
  const h3 = await j('GET', ADMIN + '/api/admin/sources/health', undefined, aTok)
  rec('3. 坏播放源 play_status=fail 且 play_error 非空', h3.data.items.find((x) => x.id === c3.data.item.id).play_status === 'fail' && !!h3.data.items.find((x) => x.id === c3.data.item.id).play_error)

  // HTTP 500 → conn fail
  const c4 = await j('POST', ADMIN + '/api/admin/sources', { name: 'R31全挂源', sourceType: 'vod', apiUrl: `http://127.0.0.1:${P}/vod500`, sortOrder: 5, enabled: true }, aTok)
  const ck4 = await j('POST', ADMIN + '/api/admin/sources/' + c4.data.item.id + '/check', {}, aTok)
  rec('3. HTTP 500 → conn=false 且 content/play 不为 true', ck4.data.result.three.conn === false && ck4.data.result.three.content === false && ck4.data.result.three.play === false)

  // ===== 4. 批量检测 / 批量启停 =====
  const bc = await j('POST', ADMIN + '/api/admin/sources/batch-check', { ids: [idOk, c2.data.item.id] }, aTok)
  rec('4. batch-check 批量检测 200（返回 checked 数）', bc.status === 200 && typeof bc.data.checked === 'number' && bc.data.checked === 2, JSON.stringify({ checked: bc.data.checked }))
  const bid = await j('POST', ADMIN + '/api/admin/sources/batch', { action: 'disable', ids: [idOk] }, aTok)
  rec('4. 批量停用 200', bid.status === 200 && bid.data.updated === 1)
  const hb = await j('GET', ADMIN + '/api/admin/sources/health', undefined, aTok)
  const rowB = hb.data.items.find((x) => x.id === idOk)
  rec('4. 批量停用后：enabled=false 且 manual_disabled=true', rowB.enabled === false && rowB.manual_disabled === true)
  const bchk = await j('POST', ADMIN + '/api/admin/sources/' + idOk + '/check', {}, aTok)
  rec('4. 手动停用的源 check 被跳过（manual_disabled）', bchk.data.result.skipped === true && bchk.data.result.reason === 'manual_disabled')
  const ben = await j('POST', ADMIN + '/api/admin/sources/batch', { action: 'enable', ids: [idOk] }, aTok)
  rec('4. 批量启用 200', ben.status === 200 && ben.data.updated === 1)
  const hE = await j('GET', ADMIN + '/api/admin/sources/health', undefined, aTok)
  rec('4. 批量启用后 manual_disabled=false', hE.data.items.find((x) => x.id === idOk).manual_disabled === false)
  const badAct = await j('POST', ADMIN + '/api/admin/sources/batch', { action: 'xxx', ids: [1] }, aTok)
  rec('4. 非法批量 action → 400', badAct.status === 400)

  // ===== 5. 恢复记录 / 检测历史 =====
  // 让 R31空内容源从 fail → 变成 ok：临时改它的 apiUrl 到完整源 → check → 应写 recover
  await j('PATCH', ADMIN + '/api/admin/sources/' + c2.data.item.id, { apiUrl: `http://127.0.0.1:${P}/vodok` }, aTok)
  await j('POST', ADMIN + '/api/admin/sources/' + c2.data.item.id + '/check', {}, aTok)
  const ev = await j('GET', ADMIN + '/api/admin/sources/recovery-events?limit=100', undefined, aTok)
  rec('5. recovery-events 200 且有记录', ev.status === 200 && Array.isArray(ev.data.items) && ev.data.items.length >= 1)
  rec('5. 有 fail 记录（内容/播放阶段）', ev.data.items.some((x) => x.kind === 'fail' && (x.stage === 'content' || x.stage === 'play')), JSON.stringify(ev.data.items.slice(0, 3)))
  rec('5. 有 recover 记录（fail → ok）', ev.data.items.some((x) => x.kind === 'recover'), JSON.stringify(ev.data.items.slice(0, 5).map((x) => x.kind + ':' + x.stage)))
  const hist = await j('GET', ADMIN + '/api/admin/sources/' + c2.data.item.id + '/check-history', undefined, aTok)
  rec('5. 检测历史 check-history 200 且有 ≥2 条', hist.status === 200 && hist.data.items.length >= 2)

  // ===== 6. 权限 =====
  const noAuth = await j('GET', ADMIN + '/api/admin/sources', undefined)
  rec('6. 未登录访问 admin 来源接口 → 401', noAuth.status === 401)
  const userAdmin = await j('GET', ADMIN + '/api/admin/sources', undefined, uTok)
  rec('6. 普通用户 token 访问 admin 来源接口 → 401/403', userAdmin.status === 401 || userAdmin.status === 403, String(userAdmin.status))
  const userBatch = await j('POST', ADMIN + '/api/admin/sources/batch', { action: 'disable', ids: [idOk] }, uTok)
  rec('6. 普通用户不能批量停用来源 → 401/403', userBatch.status === 401 || userBatch.status === 403)
  const userCv = await j('GET', ADMIN + '/api/admin/sources/config-version', undefined, uTok)
  rec('6. 普通用户不能读 config-version 管理接口 → 401/403', userCv.status === 401 || userCv.status === 403)
  const v1NoAuth = await j('GET', API + '/api/v1/sources')
  rec('6. /api/v1/sources 未登录 → 401（保持用户鉴权）', v1NoAuth.status === 401)
  const v1 = await j('GET', API + '/api/v1/sources?type=vod', undefined, uTok)
  rec('6. /api/v1/sources 登录后 200 带 configVersion', v1.status === 200 && typeof v1.data.configVersion === 'number')

  // ===== 7. /api/v1/sources 新字段 + 版本号 304 =====
  rec('7. /api/v1/sources 项带 contentStatus/playStatus/successRate', v1.data.items.length > 0 && 'contentStatus' in v1.data.items[0] && 'playStatus' in v1.data.items[0] && 'successRate' in v1.data.items[0])
  const curCv = v1.data.configVersion
  const vSame = await j('GET', API + '/api/v1/sources?configVersion=' + curCv, undefined, uTok)
  rec('7. configVersion 相同 → notModified（304 语义, items 空）', vSame.status === 200 && vSame.data.notModified === true && vSame.data.items.length === 0)
  // 改地址 → configVersion 变 → 再次带旧版本应返回新增量
  await j('PATCH', ADMIN + '/api/admin/sources/' + c1.data.item.id, { apiUrl: `http://127.0.0.1:${P}/vodok?x=1` }, aTok)
  const vNew = await j('GET', API + '/api/v1/sources?configVersion=' + curCv, undefined, uTok)
  rec('7. 改地址后 configVersion 变 → notModified 消失', vNew.data.notModified !== true && vNew.data.configVersion > curCv, String(vNew.data.configVersion) + ' vs ' + curCv)
  const v2 = await j('GET', API + '/api/v1/sources?type=vod', undefined, uTok)
  rec('7. 改地址后 App 拿到新 apiUrl', v2.data.items.some((x) => x.name === 'R31完整源' && String(x.apiUrl).includes('x=1')), JSON.stringify(v2.data.items.find((x) => x.name === 'R31完整源')?.apiUrl))

  // ===== 8. 停用来源不再下发 =====
  await j('POST', ADMIN + '/api/admin/sources/' + c3.data.item.id + '/disable', { reason: 'r31 测试停用' }, aTok)
  const v3 = await j('GET', API + '/api/v1/sources?type=vod', undefined, uTok)
  rec('8. 停用来源不再下发 App', !v3.data.items.some((x) => x.name === 'R31坏播放源'))
  rec('8. 停用后 configVersion 再次增加', v3.data.configVersion > v2.data.configVersion)

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) { console.log('TEST ERROR', (e && e.stack) || e); console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)') } finally { proc.kill('SIGTERM'); await wait(500); try { probe.close() } catch {}; try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {} }
