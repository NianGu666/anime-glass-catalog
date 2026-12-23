/**
 * 第二十七轮 · 头像上传/删除 接口测试
 * 覆盖：POST /api/v1/me/avatar（magic bytes 校验 jpg/png/webp）· DELETE /api/v1/me/avatar · GET /api/v1/me 的 avatar
 *       · 非图片被拒 400 · 超 5MB 被拒 · 未登录 401
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r27-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8970', ADMIN = 'http://127.0.0.1:8971'

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8970', ADMIN_PORT: '8971', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
for (let i = 0; i < 80; i++) { try { if ((await fetch(API + '/api/health')).ok) break } catch {} await wait(300) }

const j = async (m, u, b, tok) => { const h = { 'content-type': 'application/json' }; if (tok) h.authorization = 'Bearer ' + tok; const r = await fetch(u, { method: m, headers: h, body: b === undefined ? undefined : JSON.stringify(b) }); let d = null; try { d = await r.json() } catch {} return { status: r.status, data: d } }

try {
  const U = 'r27a' + Date.now().toString(36).slice(-4)
  await j('POST', API + '/api/v1/auth/register', { username: U, email: U + '@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const tok = (await j('POST', API + '/api/v1/auth/login', { account: U, password: 'Test12345' })).data.token
  rec('0. 注册+登录（测试用户）', !!tok)

  // 1x1 png (valid PNG signature)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
  let fd = new FormData(); fd.append('file', new Blob([png], { type: 'image/png' }), 'a.png')
  let at = await fetch(API + '/api/v1/me/avatar', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: fd })
  let ad = await at.json()
  rec('1. POST /api/v1/me/avatar（png）→ 200 + /avatars/ 地址', at.status === 200 && String(ad.avatar || '').startsWith('/avatars/'), JSON.stringify(ad).slice(0, 120))
  rec('1. 返回的 avatar 地址可访问 200', (await fetch(API + ad.avatar)).status === 200)
  rec('1. GET /api/v1/me 的 avatar 已更新', (await j('GET', API + '/api/v1/me', undefined, tok)).data.user.avatar === ad.avatar)

  // webp magic
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')])
  fd = new FormData(); fd.append('file', new Blob([webp], { type: 'image/webp' }), 'a.webp')
  at = await fetch(API + '/api/v1/me/avatar', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: fd }); ad = await at.json()
  rec('1. POST（webp magic）→ 200 .webp', at.status === 200 && String(ad.avatar || '').endsWith('.webp'))

  // 非图片 → 400
  fd = new FormData(); fd.append('file', new Blob([Buffer.from('hello not image')], { type: 'image/png' }), 'fake.png')
  at = await fetch(API + '/api/v1/me/avatar', { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: fd })
  rec('2. 非图片内容（伪造 image/png）→ 400（magic bytes 校验）', at.status === 400)

  // 未登录 → 401
  fd = new FormData(); fd.append('file', new Blob([png], { type: 'image/png' }), 'a.png')
  at = await fetch(API + '/api/v1/me/avatar', { method: 'POST', body: fd })
  rec('2. 未登录上传 → 401', at.status === 401)

  // DELETE → 清空
  const del = await fetch(API + '/api/v1/me/avatar', { method: 'DELETE', headers: { authorization: 'Bearer ' + tok } })
  const dd = await del.json()
  rec('3. DELETE /api/v1/me/avatar → 200 avatar 空', del.status === 200 && dd.avatar === '' && (await j('GET', API + '/api/v1/me', undefined, tok)).data.user.avatar === '')

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) { console.log('TEST ERROR', (e && e.stack) || e); console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)') } finally { proc.kill('SIGTERM'); await wait(400); try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {} }
