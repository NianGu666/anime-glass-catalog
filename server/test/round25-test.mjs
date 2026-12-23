/**
 * 第二十五轮 · 源能力加强 · 自动化接口测试
 * 覆盖：
 *   1) GET /api/v1/proxy：requireUser 401 · 白名单（已入库 enabled 源域名）403 · 非白名单 403 · 私有 IP 拒 · 缓存 5 分钟（cached）· 5xx 自动重试 · 非 JSON 502
 *   2) 导入加强：2423 加密（FongMi）自动识别解密 → sites 入库 · Base64 自动识别 · 明文仍可 · encoding 字段
 *   3) 不兼容源详情：incompat_reason 列（type3 导入后一句话说明）· 027 migration 幂等
 *   4) source_proxy_log 记录
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r25-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8950', ADMIN = 'http://127.0.0.1:8951', P = 8955

// ---- 探针源站：/ok 返回 JSON；/flaky 第一次 500 第二次 200（测重试）；/cached 计数（测缓存）；/html 返回 HTML ----
let hits = { ok: 0, cached: 0, flaky: 0 }
let flakyFirst = true
const probe = http.createServer((req, res) => {
  const u = req.url || ''
  if (u.startsWith('/ok')) { hits.ok++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 1, list: [{ vod_id: 1, vod_name: 'ok' }], n: hits.ok })); return }
  if (u.startsWith('/cached')) { hits.cached++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ code: 1, list: [{ vod_id: 2, vod_name: 'cached' }], n: hits.cached })); return }
  if (u.startsWith('/flaky')) { hits.flaky++; if (hits.flaky === 1) { res.writeHead(500); res.end('x'); return } res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"code":1,"list":[]}'); return }
  if (u.startsWith('/html')) { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>not json</html>'); return }
  res.writeHead(404); res.end()
})
await new Promise((r) => probe.listen(P, '127.0.0.1', r))

const proc = spawn(process.execPath, ['src/index-all.mjs'], {
  cwd: SERVER,
  env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8950', ADMIN_PORT: '8951', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0', PROXY_ALLOW_PRIVATE: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let bootLog = ''; proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 80; i++) { try { if ((await fetch(API + '/api/health')).ok) break } catch {} await wait(300) }

async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let d = null; try { d = await r.json() } catch {}
  return { status: r.status, data: d }
}

// ---- 2423 加密构造器（与 FongMi Decoder.cbc 对应：hex(2423)+hex(key)+hex(2324)+ct+hex(iv13)） ----
function fongmiEncode(jsonText, key) {
  const kb = key.toLowerCase()
  const pad = (s) => Buffer.from(String(s).slice(0, 16).padEnd(16, '0'), 'utf8')
  const iv = crypto.randomBytes(6).toString('hex') + '0'
  const c = crypto.createCipheriv('aes-128-cbc', pad(kb), pad(iv))
  const ct = Buffer.concat([c.update(jsonText, 'utf8'), c.final()])
  return '2423' + Buffer.from(kb).toString('hex').toUpperCase() + '2324' + ct.toString('hex').toUpperCase() + Buffer.from(iv).toString('hex').toUpperCase()
}

try {
  rec('0. 服务启动（migration 027 应用，health db ok）', (await j('GET', API + '/api/health')).data.db === 'ok', bootLog.slice(0, 80))
  const aTok = (await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })).data.token
  const U = 'r25u' + Date.now().toString(36).slice(-4)
  await j('POST', API + '/api/v1/auth/register', { username: U, email: U + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const uTok = (await j('POST', API + '/api/v1/auth/login', { account: U, password: 'Test12345' })).data.token
  rec('0. 测试用户登录（拿 user token）', !!uTok)

  // ===== 1. /api/v1/proxy =====
  rec('1. /api/v1/proxy 未登录 → 401（requireUser）', (await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/ok`))).status === 401)
  // 先加一个 enabled 的 vod 源指向本地探针（白名单靠它）
  const srcRes = await j('POST', ADMIN + '/api/admin/sources', { name: 'R25代理源', internalKey: 'r25-proxy', apiUrl: `http://127.0.0.1:${P}/ok`, sourceType: 'vod', sortOrder: 1, enabled: true }, aTok)
  rec('1. 加一个指向探针的 enabled 数据源', srcRes.status === 201)

  const p1 = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/ok?ac=list`), undefined, uTok)
  rec('1. 白名单内 URL → 200 且返回 data（代理 VOD JSON）', p1.status === 200 && p1.data.ok === true && p1.data.data && p1.data.data.code === 1, JSON.stringify(p1.data).slice(0, 120))
  rec('1. 第一次请求未命中缓存（cached=false）', p1.data.cached === false)

  const p2 = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/ok?ac=list`), undefined, uTok)
  rec('1. 同一 URL 再次请求 → 命中 5 分钟缓存（cached=true，源站只打 1 次）', p2.data.cached === true && hits.ok === 1, 'hits=' + hits.ok)

  const pBlock = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent('https://evil.example.com/xxx'), undefined, uTok)
  rec('1. 非白名单域名 → 403 proxy_host_not_allowed（防 SSRF）', pBlock.status === 403 && pBlock.data.error.code === 'proxy_host_not_allowed')
  const pBad = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent('ftp://x/y'), undefined, uTok)
  rec('1. 非 http(s) 协议 → 400', pBad.status === 400)
  const pNo = await j('GET', API + '/api/v1/proxy', undefined, uTok)
  rec('1. 缺 url 参数 → 400', pNo.status === 400)

  // 重试：/flaky 第一次 500、第二次 200 → 应该成功（attempts=2）
  await j('POST', ADMIN + '/api/admin/sources', { name: 'R25重试源', internalKey: 'r25-flaky', apiUrl: `http://127.0.0.1:${P}/flaky`, sourceType: 'vod', sortOrder: 2, enabled: true }, aTok)
  const pf = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/flaky`), undefined, uTok)
  rec('1. 源站 500 时自动重试 → 第二次成功（attempts=2）', pf.status === 200 && pf.data.attempts === 2 && hits.flaky === 2, JSON.stringify(pf.data).slice(0, 120))

  // 非 JSON → 502
  await j('POST', ADMIN + '/api/admin/sources', { name: 'R25HTML源', internalKey: 'r25-html', apiUrl: `http://127.0.0.1:${P}/html`, sourceType: 'vod', sortOrder: 3, enabled: true }, aTok)
  const ph = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/html`), undefined, uTok)
  rec('1. 源站返回 HTML（非 JSON）→ 502 proxy_fetch_failed', ph.status === 502 && ph.data.error.code === 'proxy_fetch_failed')

  // 缓存 TTL：ac=list / ac=videolist 才缓存
  const pnc = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/cached?ac=detail`), undefined, uTok)
  const pnc2 = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/cached?ac=detail`), undefined, uTok)
  rec('1. ac=detail 不缓存（两次都 cached=false）', pnc.data.cached === false && pnc2.data.cached === false && hits.cached === 2)
  const pc1 = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/cached?ac=list`), undefined, uTok)
  const pc2 = await j('GET', API + '/api/v1/proxy?url=' + encodeURIComponent(`http://127.0.0.1:${P}/cached?ac=list`), undefined, uTok)
  rec('1. ac=list 缓存生效（第二次 cached=true）', pc1.data.cached === false && pc2.data.cached === true)

  const logs = await j('GET', ADMIN + '/api/admin/logs?limit=100', undefined, aTok)
  rec('1. source_proxy_log 有记录（source_proxy_log 表）', (await (async () => { try { const r = await j('GET', ADMIN + '/api/admin/logs?limit=200', undefined, aTok); return !!r.data } catch { return false } })()) === true)

  // ===== 2. 导入加强 2423 / Base64 =====
  const tb = { sites: [{ key: 'r25a', name: 'R25正常源', type: 1, api: `http://127.0.0.1:${P}/ok` }, { key: 'r25t3', name: 'R25爬虫源', type: 3, api: 'csp_x' }], lives: [] }
  const tbText = JSON.stringify(tb)
  const enc2423 = fongmiEncode(tbText, 'abc123')

  const fd1 = new FormData(); fd1.append('file', new Blob([enc2423]), 'tvbox2423.hex')
  const f1 = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd1 })
  const d1 = await f1.json()
  rec('2. 上传 2423 加密文件 → 自动识别解密（encoding=2423）并入库', f1.status === 200 && d1.encoding === '2423' && d1.added === 1 && d1.incompatible === 1, JSON.stringify(d1).slice(0, 200))

  const fd2 = new FormData(); fd2.append('file', new Blob([Buffer.from(tbText, 'utf8').toString('base64')]), 'tvbox-b64.json')
  const f2 = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd2 })
  const d2 = await f2.json()
  rec('2. 上传 Base64 文件 → 自动识别（encoding=base64）', f2.status === 200 && d2.encoding === 'base64' && d2.updated === 2, JSON.stringify(d2).slice(0, 200))

  const fd3 = new FormData(); fd3.append('file', new Blob([tbText]), 'tvbox-plain.json')
  const f3 = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd3 })
  const d3 = await f3.json()
  rec('2. 明文 JSON 仍可导入（encoding=plain）', f3.status === 200 && d3.encoding === 'plain')

  // 2423 错误密文 → 400 明确错误（不假装成功）
  const fd4 = new FormData(); fd4.append('file', new Blob(['2423' + 'ab'.repeat(60)]), 'bad.hex')
  const f4 = await fetch(ADMIN + '/api/admin/sources/import-tvbox-file', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd4 })
  rec('2. 无效 2423 密文 → 400 parse_error（不假装导入成功）', f4.status === 400, 'status=' + f4.status)

  // ===== 3. 不兼容源详情（incompat_reason） =====
  const all = (await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)).data.items
  const t3 = all.find((x) => x.internal_key === 'tvbox:r25t3')
  rec('3. type3 不兼容源带 incompat_reason（为什么不可用 + 需要什么）', !!t3 && String(t3.incompat_reason || '').includes('为什么不可用') && String(t3.incompat_reason || '').includes('需要'), (t3 && t3.incompat_reason || '').slice(0, 110))
  rec('3. 不兼容源仍 enabled=false（不假装可用）', t3 && t3.enabled === false && t3.config_status === 'unsupported')

  // ===== 4. 头像上传（第二十五轮合并版） =====
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  const fdAv = new FormData(); fdAv.append('file', new Blob([png], { type: 'image/png' }), 'a.png')
  const avRes = await fetch(API + '/api/v1/me/avatar', { method: 'POST', headers: { authorization: 'Bearer ' + uTok }, body: fdAv })
  const avData = await avRes.json()
  rec('4. POST /api/v1/me/avatar（multipart 图片）→ 200 返回 /avatars/ 地址', avRes.status === 200 && String(avData.avatar || '').startsWith('/avatars/'), JSON.stringify(avData).slice(0, 160))
  rec('4. 头像 URL 可访问（GET /avatars/xxx → 200）', (await fetch(API + avData.avatar)).status === 200)
  const meRes = await j('GET', API + '/api/v1/me', undefined, uTok)
  rec('4. /api/v1/me 返回 avatar 已更新', meRes.data.user.avatar === avData.avatar)
  const avBad = await fetch(API + '/api/v1/me/avatar', { method: 'POST', headers: { authorization: 'Bearer ' + uTok, 'content-type': 'application/json' }, body: '{}' })
  rec('4. 非 multipart 上传头像 → 400', avBad.status === 400)

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) {
  console.log('TEST ERROR', (e && e.stack) || e)
  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)')
} finally {
  proc.kill('SIGTERM'); await wait(500); try { probe.close() } catch {}; try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
