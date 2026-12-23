/** 改用户名 + 软删除/恢复/硬删除 接口测试（PGlite 本地库） */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-del-pg-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8830', ADMIN = 'http://127.0.0.1:8831'
const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8830', ADMIN_PORT: '8831', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init' }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''
proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 60; i++) { try { const r = await fetch(API + '/api/health'); if (r.ok) break } catch {} await wait(300) }
async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null; try { data = await r.json() } catch {}
  return { status: r.status, data }
}
try {
  const al = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })
  const aTok = al.data.token
  rec('管理员登录', al.status === 200 && !!aTok, bootLog.slice(0, 100))
  await j('POST', API + '/api/v1/auth/register', { username: 'carol01', email: 'carol01@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  await j('POST', API + '/api/v1/auth/register', { username: 'dave_02', email: 'dave02@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  const list = await j('GET', ADMIN + '/api/admin/users?limit=10', undefined, aTok)
  const carol = list.data.items.find((u) => u.username === 'carol01')
  const dave = list.data.items.find((u) => u.username === 'dave_02')
  rec('准备用户', !!carol && !!dave)

  // 未登录 401
  rec('未登录改用户名 401', (await j('PATCH', ADMIN + `/api/admin/users/${carol.id}/username`, { username: 'carol02' })).status === 401)
  rec('未登录删除 401', (await j('DELETE', ADMIN + `/api/admin/users/${carol.id}`, {})).status === 401)
  rec('未登录恢复 401', (await j('POST', ADMIN + `/api/admin/users/${carol.id}/restore-deleted`, {})).status === 401)

  // 改用户名
  const bad = await j('PATCH', ADMIN + `/api/admin/users/${carol.id}/username`, { username: 'ab' }, aTok)
  rec('改用户名格式错误 400', bad.status === 400)
  const dup = await j('PATCH', ADMIN + `/api/admin/users/${carol.id}/username`, { username: 'DAVE_02' }, aTok)
  rec('改用户名重复（大小写不敏感）409', dup.status === 409)
  const ren = await j('PATCH', ADMIN + `/api/admin/users/${carol.id}/username`, { username: 'carol_new' }, aTok)
  rec('改用户名成功', ren.status === 200 && ren.data.user.username === 'carol_new')
  const loginNew = await j('POST', API + '/api/v1/auth/login', { account: 'carol_new', password: 'Test12345' })
  rec('新用户名可登录', loginNew.status === 200 && !!loginNew.data.token)
  const uTok = loginNew.data.token

  // 软删除
  const del = await j('DELETE', ADMIN + `/api/admin/users/${carol.id}`, {}, aTok)
  rec('软删除成功', del.status === 200 && del.data.hard === false && del.data.sessionsRevoked >= 1)
  const loginDel = await j('POST', API + '/api/v1/auth/login', { account: 'carol_new', password: 'Test12345' })
  rec('软删后不能登录 403', loginDel.status === 403 && loginDel.data.error.code === 'account_deleted')
  const meDel = await j('GET', API + '/api/v1/me', undefined, uTok)
  rec('软删后旧 token 失效', meDel.status === 401 || meDel.status === 403, String(meDel.status))
  const listDef = await j('GET', ADMIN + '/api/admin/users?limit=10', undefined, aTok)
  rec('默认列表隐藏已删', !listDef.data.items.some((u) => u.id === carol.id))
  const listDel = await j('GET', ADMIN + '/api/admin/users?deleted=deleted&limit=10', undefined, aTok)
  rec('已删除筛选可见', listDel.data.items.some((u) => u.id === carol.id && !!u.deleted_at))
  const delAgain = await j('DELETE', ADMIN + `/api/admin/users/${carol.id}`, {}, aTok)
  rec('重复软删 400', delAgain.status === 400)

  // 软删后同名可重新注册，恢复冲突拦截
  const reReg = await j('POST', API + '/api/v1/auth/register', { username: 'carol_new', email: 'carol01@example.com', password: 'Test12345', passwordConfirm: 'Test12345' })
  rec('软删后同用户名同邮箱可重新注册', reReg.status === 201, JSON.stringify(reReg.data).slice(0, 120))
  const restoreConflict = await j('POST', ADMIN + `/api/admin/users/${carol.id}/restore-deleted`, {}, aTok)
  rec('恢复冲突 409', restoreConflict.status === 409)
  const loginRe = await j('POST', API + '/api/v1/auth/login', { account: 'carol_new', password: 'Test12345' })
  rec('新注册同名账号可登录（不误伤）', loginRe.status === 200)

  // 硬删除需确认名
  const hardBad = await j('DELETE', ADMIN + `/api/admin/users/${carol.id}?hard=1`, { confirmUsername: 'wrong' }, aTok)
  rec('硬删确认名错误 400', hardBad.status === 400)
  const hard = await j('DELETE', ADMIN + `/api/admin/users/${carol.id}?hard=1`, { confirmUsername: 'carol_new' }, aTok)
  rec('硬删成功', hard.status === 200 && hard.data.hard === true)
  const detailGone = await j('GET', ADMIN + `/api/admin/users/${carol.id}`, undefined, aTok)
  rec('硬删后详情 404', detailGone.status === 404)

  // 软删+恢复正常路径（dave）
  await j('DELETE', ADMIN + `/api/admin/users/${dave.id}`, {}, aTok)
  const loginDaveDel = await j('POST', API + '/api/v1/auth/login', { account: 'dave_02', password: 'Test12345' })
  rec('dave 软删后不能登录', loginDaveDel.status === 403)
  const restore = await j('POST', ADMIN + `/api/admin/users/${dave.id}/restore-deleted`, {}, aTok)
  rec('恢复软删成功', restore.status === 200)
  const loginDave = await j('POST', API + '/api/v1/auth/login', { account: 'dave_02', password: 'Test12345' })
  rec('恢复后可登录', loginDave.status === 200)
  const restoreAgain = await j('POST', ADMIN + `/api/admin/users/${dave.id}/restore-deleted`, {}, aTok)
  rec('重复恢复 400', restoreAgain.status === 400)
} finally {
  proc.kill('SIGTERM')
  await wait(500)
  const pass = out.filter(Boolean).length
  console.log(`\n${pass}/${out.length} passed`)
  process.exit(pass === out.length ? 0 : 1)
}
