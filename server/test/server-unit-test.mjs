/**
 * 第十九轮 · 云端服务 · 接口自动化测试（直接 fetch，不需要浏览器）
 * 使用 PGlite（嵌入式 PostgreSQL）跑同一份迁移与业务代码。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const TMP = process.env.TMPDIR || '/tmp'
const PGDIR = path.join(TMP, 'niangu-r19-pg-' + Date.now())

const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))

function start(script, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script], { cwd: SERVER, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    p.stdout.on('data', (d) => { buf += d; if (buf.includes('listening') || buf.includes('listening on')) resolve(p) })
    p.stderr.on('data', (d) => { buf += d })
    p.on('exit', (code) => reject(new Error('server exited ' + code + ': ' + buf.slice(0, 500))))
    setTimeout(() => reject(new Error('server start timeout: ' + buf.slice(0, 500))), 15000)
  })
}

const API = 'http://127.0.0.1:8810'
const ADMIN = 'http://127.0.0.1:8811'

async function j(method, url, body, token) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  let data = null
  try { data = await r.json() } catch {}
  return { status: r.status, data }
}

const env = { PGLITE_DIR: PGDIR, API_PORT: '8810', ADMIN_PORT: '8811', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init' }
const allSrv = await start('src/index-all.mjs', env)
const apiSrv = allSrv, adminSrv = allSrv
await wait(500)

try {
  // ---------- 基础 ----------
  const h = await j('GET', API + '/api/health')
  rec('1. API /api/health 200 且 db=ok', h.status === 200 && h.data.ok === true && h.data.db === 'ok', JSON.stringify(h.data).slice(0, 120))
  const h2 = await j('GET', ADMIN + '/api/admin/overview')
  rec('1. 管理 API 未登录 → 401', h2.status === 401)

  // ---------- 注册 ----------
  const u1 = { username: 'zhangsan', email: 'zhangsan@example.com', password: 'Abcdef12345', passwordConfirm: 'Abcdef12345' }
  const r1 = await j('POST', API + '/api/v1/auth/register', u1)
  rec('2. 注册成功 201', r1.status === 201 && r1.data.ok === true, JSON.stringify(r1.data).slice(0, 100))
  const r2 = await j('POST', API + '/api/v1/auth/register', u1)
  rec('2. 重复注册被拦截 409（用户名）', r2.status === 409 && r2.data.error.code === 'username_taken')
  const r3 = await j('POST', API + '/api/v1/auth/register', { ...u1, username: 'lisi', email: 'lisi@example.com' })
  rec('2. 第二个用户注册成功', r3.status === 201)
  const r4 = await j('POST', API + '/api/v1/auth/register', { username: 'wangwu', email: 'bad-email', password: 'abc', passwordConfirm: 'abcd' })
  rec('2. 邮箱格式 / 密码强度 / 确认密码 校验被拦截 400', r4.status === 400 && r4.data.error.fields && !!r4.data.error.fields.email && !!r4.data.error.fields.password && !!r4.data.error.fields.passwordConfirm)
  const r5 = await j('GET', API + '/api/v1/auth/check?username=zhangsan')
  rec('2. 用户名占用查询可用', r5.data.usernameTaken === true)
  const r6 = await j('POST', API + '/api/v1/auth/register', { ...u1, username: 'zhangsan2', email: 'ZHANGSAN@example.com' })
  rec('2. 邮箱大小写去重（409）', r6.status === 409)

  // ---------- 登录 ----------
  const l1 = await j('POST', API + '/api/v1/auth/login', { account: 'zhangsan', password: 'Abcdef12345', deviceId: 'dev-A', deviceName: '手机A', platform: 'android' })
  rec('3. 用户名 + 密码登录成功，返回 token', l1.status === 200 && typeof l1.data.token === 'string' && l1.data.token.startsWith('ngu_'))
  const l2 = await j('POST', API + '/api/v1/auth/login', { account: 'zhangsan@example.com', password: 'Abcdef12345', deviceId: 'dev-B', deviceName: '手机B', platform: 'android' })
  rec('3. 邮箱 + 密码登录成功（第二台设备）', l2.status === 200 && !!l2.data.token)
  const l3 = await j('POST', API + '/api/v1/auth/login', { account: 'zhangsan', password: 'wrong-password' })
  rec('3. 错误密码被拦截 401', l3.status === 401 && l3.data.error.code === 'invalid_credentials')
  const tokA = l1.data.token; const tokB = l2.data.token
  const me1 = await j('GET', API + '/api/v1/me', undefined, tokA)
  rec('3. /api/v1/me 返回用户资料', me1.status === 200 && me1.data.user.username === 'zhangsan')

  // ---------- 资料 ----------
  const p1 = await j('PATCH', API + '/api/v1/me', { nickname: '张三', bio: '喜欢听歌', avatar: '' }, tokA)
  rec('4. 修改资料成功', p1.status === 200 && p1.data.user.nickname === '张三')
  const meB = await j('GET', API + '/api/v1/me', undefined, tokB)
  rec('4. 其他设备自动读到最新资料', meB.data.user.nickname === '张三' && meB.data.user.bio === '喜欢听歌')

  // ---------- 收藏同步 ----------
  const f1 = await j('POST', API + '/api/v1/sync/favorites', { items: [{ itemId: 'music:audius:1', kind: 'music', payload: { title: '歌1' }, clientUpdatedAt: 1000 }] }, tokA)
  rec('5. 收藏同步：设备A收藏 → 200 且 applied', f1.status === 200 && f1.data.results[0].applied === true)
  const f2 = await j('GET', API + '/api/v1/sync/favorites', undefined, tokB)
  rec('5. 设备B 拉到同一收藏（多设备同步）', f2.data.items.some((x) => x.itemId === 'music:audius:1' && x.deleted === false))
  await j('POST', API + '/api/v1/sync/favorites', { items: [{ itemId: 'music:audius:1', kind: 'music', payload: {}, deleted: true, clientUpdatedAt: 2000 }] }, tokB)
  const f3 = await j('GET', API + '/api/v1/sync/favorites', undefined, tokA)
  rec('5. 取消收藏同步（deleted=true）', f3.data.items.find((x) => x.itemId === 'music:audius:1').deleted === true)
  // 旧数据不能覆盖新数据
  const f4 = await j('POST', API + '/api/v1/sync/favorites', { items: [{ itemId: 'music:audius:1', kind: 'music', payload: {}, deleted: false, clientUpdatedAt: 1500 }] }, tokA)
  rec('5. 旧 clientUpdatedAt 不能覆盖较新数据（applied=false）', f4.data.results[0].applied === false)
  const f5 = await j('GET', API + '/api/v1/sync/favorites', undefined, tokA)
  rec('5. 冲突后服务端仍保留新值(deleted)', f5.data.items.find((x) => x.itemId === 'music:audius:1').deleted === true)

  // ---------- 播放历史 ----------
  const h1 = await j('POST', API + '/api/v1/sync/history', { items: [{ contentId: 'vod:guangsu:100', kind: 'drama', payload: { name: '测试剧A', cover: 'c', time: 120, duration: 2400, episode: 3, playedAt: 5000 }, clientUpdatedAt: 5000 }] }, tokA)
  rec('6. 播放历史同步 200', h1.status === 200 && h1.data.results[0].applied === true)
  const hh1 = await j('GET', API + '/api/v1/sync/history', undefined, tokB)
  rec('6. 设备B 拉到同一播放历史（多设备）', hh1.data.items.some((x) => x.contentId === 'vod:guangsu:100' && x.payload.episode === 3))
  const hh2 = await j('POST', API + '/api/v1/sync/history', { items: [{ contentId: 'vod:guangsu:100', kind: 'drama', deleted: true, clientUpdatedAt: 6000 }] }, tokB)
  rec('6. 删除历史同步', hh2.data.results[0].applied === true)

  // ---------- 不同用户数据隔离 ----------
  const lisi = await j('POST', API + '/api/v1/auth/login', { account: 'lisi', password: 'Abcdef12345', deviceId: 'dev-C', deviceName: '手机C' })
  const tokL = lisi.data.token
  const lf = await j('GET', API + '/api/v1/sync/favorites', undefined, tokL)
  rec('7. 不同用户收藏数据完全隔离（李四看不到张三的）', lf.status === 200 && !lf.data.items.some((x) => x.itemId === 'music:audius:1'))

  // ---------- 退出登录 ----------
  const lo = await j('POST', API + '/api/v1/me/logout', {}, tokA)
  const after = await j('GET', API + '/api/v1/me', undefined, tokA)
  rec('8. 退出登录撤销当前会话 → 之后 401', lo.status === 200 && after.status === 401)
  const stillB = await j('GET', API + '/api/v1/me', undefined, tokB)
  rec('8. 另一设备会话仍有效', stillB.status === 200)

  // ---------- 设备管理 ----------
  const ss = await j('GET', API + '/api/v1/me/sessions', undefined, tokB)
  rec('9. 会话列表含设备', ss.status === 200 && ss.data.items.length >= 1 && ss.data.items.some((x) => x.current === true))

  // ---------- 用户 token 不能访问管理 API ----------
  const badAdmin = await j('GET', ADMIN + '/api/admin/overview', undefined, tokB)
  rec('10. 普通用户 token 不能调用管理 API（401）', badAdmin.status === 401)
  const badAdmin2 = await j('GET', ADMIN + '/api/admin/users', undefined, tokB)
  rec('10. 普通用户 token 不能读用户列表', badAdmin2.status === 401)

  // ---------- 管理员登录 ----------
  const al0 = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'wrong' })
  rec('11. 管理员错误密码 401', al0.status === 401)
  const al = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })
  rec('11. 管理员登录成功（独立 admin token）', al.status === 200 && al.data.token.startsWith('nga_'))
  const aTok = al.data.token
  const ov = await j('GET', ADMIN + '/api/admin/overview', undefined, aTok)
  rec('11. 管理总览：真实数据（用户 2）', ov.status === 200 && ov.data.stats.users === 2, JSON.stringify(ov.data.stats))
  const ul = await j('GET', ADMIN + '/api/admin/users', undefined, aTok)
  rec('11. 用户列表返回 2 个', ul.status === 200 && ul.data.total === 2)

  // ---------- 公告 ----------
  const ac = await j('POST', ADMIN + '/api/admin/announcements', { title: '维护测试公告', summary: '摘要', body: '正文', type: 'official', pinned: true, status: 'published' }, aTok)
  rec('12. 管理后台发布公告', ac.status === 201 && ac.data.item.id > 0)
  const pub = await j('GET', API + '/api/v1/announcements')
  rec('12. App 端公告接口能看到新公告', pub.status === 200 && pub.data.items.some((a) => a.title === '维护测试公告'))
  const ac2 = await j('PATCH', ADMIN + '/api/admin/announcements/' + ac.data.item.id, { status: 'withdrawn' }, aTok)
  const pub2 = await j('GET', API + '/api/v1/announcements')
  rec('12. 撤回公告后 App 端不再显示', ac2.status === 200 && !pub2.data.items.some((a) => a.id === ac.data.item.id))

  // ---------- 维护状态 ----------
  const mt = await j('PUT', ADMIN + '/api/admin/maintenance', { status: 'maintenance', scope: 'partial', title: '维护测试', reason: '升级', expectedEndAt: '2026-12-30 04:00', affected: ['music'], detail: '维护期间免费听歌暂停' }, aTok)
  rec('13. 管理后台设置维护状态', mt.status === 200 && mt.data.maintenance.status === 'maintenance')
  const os1 = await j('GET', API + '/api/v1/operation/status')
  rec('13. App 运营状态接口读到 maintenance', os1.data.status === 'maintenance' && os1.data.scope === 'partial' && os1.data.affected.includes('music'))
  const mt2 = await j('PUT', ADMIN + '/api/admin/maintenance', { status: 'normal', scope: 'full' }, aTok)
  const os2 = await j('GET', API + '/api/v1/operation/status')
  rec('13. 恢复运营 → normal', mt2.status === 200 && os2.data.status === 'normal')

  // ---------- 数据源 / 服务器 / 统计 / 日志 ----------
  const src = await j('GET', ADMIN + '/api/admin/sources', undefined, aTok)
  rec('14. 数据源管理：有数据源记录', src.status === 200 && src.data.items.length > 0, 'n=' + (src.data.items || []).length)
  const srv = await j('GET', ADMIN + '/api/admin/server', undefined, aTok)
  rec('14. 服务器状态：CPU/内存/磁盘/数据库', srv.status === 200 && srv.data.server.cpu.count > 0 && !!srv.data.server.memory && srv.data.database.status === 'ok')
  const st = await j('GET', ADMIN + '/api/admin/stats', undefined, aTok)
  rec('14. 运营统计可用', st.status === 200 && typeof st.data.users.total === 'number')
  const logs = await j('GET', ADMIN + '/api/admin/logs', undefined, aTok)
  rec('14. 操作日志有管理员操作记录', logs.status === 200 && logs.data.items.some((l) => l.action === 'admin_login'))
  rec('14. 操作日志里没有密码 / token 明文', !JSON.stringify(logs.data).includes('Admin@2026#Init') && !JSON.stringify(logs.data).includes(tokB))

  // ---------- 禁用用户 ----------
  const uid = ul.data.items.find((u) => u.username === 'lisi').id
  const dis = await j('POST', ADMIN + '/api/admin/users/' + uid + '/disable', { reason: '测试禁用' }, aTok)
  rec('15. 管理员禁用用户', dis.status === 200)
  const loginDis = await j('POST', API + '/api/v1/auth/login', { account: 'lisi', password: 'Abcdef12345' })
  rec('15. 被禁用用户登录被拒 403', loginDis.status === 403 && loginDis.data.error.code === 'account_disabled')
  const res1 = await j('POST', ADMIN + '/api/admin/users/' + uid + '/restore', {}, aTok)
  rec('15. 恢复用户 → 可再次登录', res1.status === 200 && (await j('POST', API + '/api/v1/auth/login', { account: 'lisi', password: 'Abcdef12345' })).status === 200)

  // ---------- QQ 未配置 ----------
  const qq = await j('GET', API + '/api/v1/auth/qq/start')
  rec('16. QQ 授权登录未配置 → 503 明确提示（不宣称可用）', qq.status === 503 && qq.data.error.code === 'qq_not_configured')

  // ---------- 退出管理员 ----------
  const alo = await j('POST', ADMIN + '/api/admin/logout', {}, aTok)
  const afterAdmin = await j('GET', ADMIN + '/api/admin/overview', undefined, aTok)
  rec('17. 管理员退出登录后 token 失效', alo.status === 200 && afterAdmin.status === 401)

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} finally {
  apiSrv.kill('SIGTERM'); adminSrv.kill('SIGTERM')
  await wait(300)
  try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
