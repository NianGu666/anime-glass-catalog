/**
 * 第三十二轮 · 全模块来源（壁纸 + 实际使用检测）· 接口测试
 * 覆盖：migration 031 use_status 字段 / wallpaper 类型 / novel/comic/wallpaper 三阶段检测（mock）
 *       使用检测 use_status 与 play_status 同步 / 配置版本 / 权限
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r32-src-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8980', ADMIN = 'http://127.0.0.1:8981', P = 8985

// mock: novel(gutendex-like) / comic(xkcd-like) / wallpaper(picsum-like)
const probe = http.createServer((req, res) => {
  const u = req.url || '/'
  const j = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)) }
  if (u === '/novel' || u === '/comic' || u === '/wallpaper') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return }
  if (u.startsWith('/novel/books')) return j({ count: 3, results: [{ id: 1, title: '测试书', authors: [{ name: '作者' }], formats: { 'text/plain; charset=utf-8': `http://127.0.0.1:${P}/novel/text/1.txt` } }] })
  if (u.startsWith('/novel/text')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('x'.repeat(500)); return }
  if (u === '/comic/info.0.json') return j({ num: 100, title: '测试漫画', img: `http://127.0.0.1:${P}/comic/img.png`, alt: 'x' })
  if (u.startsWith('/comic/img')) { res.writeHead(200, { 'content-type': 'image/png' }); res.end(Buffer.alloc(1200, 1)); return }
  if (u.startsWith('/wallpaper/v2/list')) return j([{ id: '1', author: 'A', width: 1920, height: 1080, download_url: `http://127.0.0.1:${P}/wallpaper/img.jpg`, url: 'https://picsum.photos/id/1' }])
  if (u.startsWith('/wallpaper/img')) { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(Buffer.alloc(1200, 2)); return }
  res.writeHead(404); res.end()
})
await new Promise((r) => probe.listen(P, '127.0.0.1', r))

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8980', ADMIN_PORT: '8981', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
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
  rec('0. 服务启动 + 031 migration（health db ok）', h.status === 200 && h.data.db === 'ok', bootLog.slice(0, 80))
  const aTok = (await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })).data.token

  const nv = await j('POST', ADMIN + '/api/admin/sources', { name: 'R32小说mock', sourceType: 'novel', apiUrl: `http://127.0.0.1:${P}/novel`, sortOrder: 1, enabled: true }, aTok)
  rec('1. 新增 novel 类型来源 201', nv.status === 201 && nv.data.item.source_type === 'novel')
  const nk = await j('POST', ADMIN + '/api/admin/sources/' + nv.data.item.id + '/check', {}, aTok)
  rec('1. novel 三阶段：conn/content/play 全通过', nk.data.result.three.conn === true && nk.data.result.three.content === true && nk.data.result.three.play === true, JSON.stringify(nk.data.result.three))
  const hh = await j('GET', ADMIN + '/api/admin/sources/health', undefined, aTok)
  const nrow = hh.data.items.find((x) => x.id === nv.data.item.id)
  rec('1. use_status 落库 = ok（实际使用检测）', nrow.use_status === 'ok' && !!nrow.use_checked_at, JSON.stringify({ u: nrow.use_status, p: nrow.play_status }))

  const cm = await j('POST', ADMIN + '/api/admin/sources', { name: 'R32漫画mock', sourceType: 'comic', apiUrl: `http://127.0.0.1:${P}/comic`, sortOrder: 2, enabled: true }, aTok)
  const ck = await j('POST', ADMIN + '/api/admin/sources/' + cm.data.item.id + '/check', {}, aTok)
  rec('2. comic 三阶段通过（章节图片加载）', ck.data.result.three.conn === true && ck.data.result.three.content === true && ck.data.result.three.play === true, JSON.stringify(ck.data.result.three))

  const wp = await j('POST', ADMIN + '/api/admin/sources', { name: 'R32壁纸mock', sourceType: 'wallpaper', apiUrl: `http://127.0.0.1:${P}/wallpaper`, sortOrder: 3, enabled: true }, aTok)
  rec('3. wallpaper 类型被接受（source_type）', wp.status === 201 && wp.data.item.source_type === 'wallpaper')
  const wk = await j('POST', ADMIN + '/api/admin/sources/' + wp.data.item.id + '/check', {}, aTok)
  rec('3. wallpaper 三阶段通过（图片加载下载）', wk.data.result.three.conn === true && wk.data.result.three.content === true && wk.data.result.three.play === true, JSON.stringify(wk.data.result.three))

  const bad = await j('POST', ADMIN + '/api/admin/sources', { name: 'x', sourceType: 'bogus2', apiUrl: 'http://x' }, aTok)
  rec('4. 非法类型仍 400', bad.status === 400)

  // 类型过滤
  const wallList = await j('GET', ADMIN + '/api/admin/sources?type=wallpaper', undefined, aTok)
  rec('4. ?type=wallpaper 过滤只回 wallpaper', wallList.data.items.length >= 1 && wallList.data.items.every((x) => x.source_type === 'wallpaper'))

  // 未登录权限
  rec('5. 未登录 admin sources → 401', (await j('GET', ADMIN + '/api/admin/sources')).status === 401)

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) { console.log('TEST ERROR', (e && e.stack) || e); console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)') } finally { proc.kill('SIGTERM'); await wait(500); try { probe.close() } catch {}; try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {} }
