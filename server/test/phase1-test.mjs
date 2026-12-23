/**
 * 第二十轮 · 第一期（运营基础）· 自动化接口测试
 * 覆盖：用户禁用/解封、管理员重置密码、登录记录、状态变化、CSV 导出（含公式注入/敏感字段）、
 *      公告新建/编辑/发布/下线/删除/置顶/发布时间/结束时间/有效期过滤、App 公告接口、
 *      维护一键开关 + /api/v1/maintenance、版本管理 + /api/v1/version（HTTPS 校验/未登录可访问）、
 *      反馈提交/限长/防重复/限流/用户隔离/后台处理与回复/App 查看回复
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-p1-pg-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8820', ADMIN = 'http://127.0.0.1:8821'

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8820', ADMIN_PORT: '8821', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init' }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''
proc.stdout.on('data', (d) => { bootLog += d })
proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 60; i++) { try { const r = await fetch(API + '/api/health'); if (r.ok) break } catch {} await wait(300) }

async function j(method, url, body, token, raw = false) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const r = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  if (raw) return { status: r.status, text: await r.text(), headers: r.headers }
  let data = null; try { data = await r.json() } catch {}
  return { status: r.status, data }
}

try {
  // ===== 0. 基础：迁移已执行（新表存在） =====
  const h = await j('GET', API + '/api/health')
  rec('0. 服务启动 + 新 migration 已应用（health db ok）', h.status === 200 && h.data.db === 'ok', bootLog.slice(0, 120))
  const al = await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })
  const aTok = al.data.token
  rec('0. 管理员登录', al.status === 200 && !!aTok)

  // ===== 1. 用户管理升级：准备用户 =====
  const U1 = { username: 'alice01', email: 'alice01@example.com', password: 'Test12345', passwordConfirm: 'Test12345' }
  const U2 = { username: 'bob_02', email: 'bob02@example.com', password: 'Test12345', passwordConfirm: 'Test12345' }
  await j('POST', API + '/api/v1/auth/register', U1); await j('POST', API + '/api/v1/auth/register', U2)
  const l1 = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: 'Test12345', deviceId: 'd1', deviceName: '手机A', platform: 'android' })
  await j('PATCH', API + '/api/v1/me', { nickname: '爱丽丝' }, l1.data.token)
  const bad1 = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: 'wrong-pass', deviceId: 'd1', deviceName: '手机A' })
  await j('POST', API + '/api/v1/auth/login', { account: 'bob02@example.com', password: 'Test12345', deviceId: 'd2', deviceName: '手机B', platform: 'android' })
  rec('1. 错误密码登录返回 401', bad1.status === 401)

  // 列表：字段 + 不返回密码哈希
  const list = await j('GET', ADMIN + '/api/admin/users?limit=10', undefined, aTok)
  const alice = list.data.items.find((u) => u.username === 'alice01')
  rec('1. 用户列表字段：ID/昵称/邮箱/注册时间/最近登录/状态/登录次数', alice && alice.id > 0 && alice.nickname === '爱丽丝' && alice.email === 'alice01@example.com' && !!alice.created_at && !!alice.last_login_at && alice.status === 'active' && alice.login_count === 1, JSON.stringify({ id: alice?.id, nick: alice?.nickname, lc: alice?.login_count }))
  rec('1. 用户列表不返回 password_hash / password_salt / 明文密码', !JSON.stringify(list.data).includes('password_hash') && !JSON.stringify(list.data).includes('password_salt') && !JSON.stringify(list.data).includes('Test12345'))
  // 搜索筛选
  const sId = await j('GET', ADMIN + `/api/admin/users?userId=${alice.id}`, undefined, aTok)
  rec('1. 按用户 ID 搜索', sId.data.total === 1 && sId.data.items[0].username === 'alice01')
  const sNick = await j('GET', ADMIN + '/api/admin/users?nickname=' + encodeURIComponent('爱丽'), undefined, aTok)
  rec('1. 按昵称搜索', sNick.data.total === 1 && sNick.data.items[0].username === 'alice01')
  const sEmail = await j('GET', ADMIN + '/api/admin/users?email=bob02', undefined, aTok)
  rec('1. 按邮箱搜索', sEmail.data.total === 1 && sEmail.data.items[0].username === 'bob_02')
  const sStatus = await j('GET', ADMIN + '/api/admin/users?status=disabled', undefined, aTok)
  rec('1. 按账号状态筛选（disabled → 0 条）', sStatus.data.total === 0)
  const today = new Date().toISOString().slice(0, 10)
  const sFrom = await j('GET', ADMIN + `/api/admin/users?createdFrom=${today}`, undefined, aTok)
  const sOld = await j('GET', ADMIN + `/api/admin/users?createdTo=2020-01-01`, undefined, aTok)
  rec('1. 按注册时间筛选（今天 2 条 / 2020 年前 0 条）', sFrom.data.total === 2 && sOld.data.total === 0)
  const pg1 = await j('GET', ADMIN + '/api/admin/users?limit=1&page=1', undefined, aTok)
  const pg2 = await j('GET', ADMIN + '/api/admin/users?limit=1&page=2', undefined, aTok)
  rec('1. 分页（limit=1: 第1页/第2页不同 + pages=2）', pg1.data.items.length === 1 && pg2.data.items.length === 1 && pg1.data.items[0].id !== pg2.data.items[0].id && pg1.data.pages === 2, JSON.stringify({ p1: pg1.data.items[0]?.id, p2: pg2.data.items[0]?.id, pages: pg1.data.pages }))

  // 禁用 / 解封 + 状态变化
  const dis = await j('POST', ADMIN + `/api/admin/users/${alice.id}/disable`, { reason: '测试禁用' }, aTok)
  const loginDis = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: 'Test12345' })
  rec('1. 禁用账号 → 登录被拒 403', dis.status === 200 && loginDis.status === 403)
  const sStatus2 = await j('GET', ADMIN + '/api/admin/users?status=disabled', undefined, aTok)
  rec('1. 按账号状态筛选（disabled → 1 条）', sStatus2.data.total === 1 && sStatus2.data.items[0].id === alice.id)
  const res1 = await j('POST', ADMIN + `/api/admin/users/${alice.id}/restore`, { reason: '测试解封' }, aTok)
  const loginOk2 = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: 'Test12345', deviceId: 'd1', deviceName: '手机A', platform: 'android' })
  rec('1. 解封账号 → 可再次登录', res1.status === 200 && loginOk2.status === 200)

  // 登录记录
  const det = await j('GET', ADMIN + `/api/admin/users/${alice.id}`, undefined, aTok)
  rec('1. 登录记录：成功 + 失败（wrong_password）+ IP/设备 都在', det.data.logins.length >= 3 && det.data.logins.some((x) => x.success && x.device_name === '手机A') && det.data.logins.some((x) => !x.success && x.reason === 'wrong_password'), 'n=' + det.data.logins.length)
  rec('1. 状态变化记录：disable + restore', det.data.statusLogs.some((x) => x.action === 'disable') && det.data.statusLogs.some((x) => x.action === 'restore'))
  rec('1. 最近登录时间 / 登录次数（成功 2 次）', !!det.data.user.last_login_at && det.data.user.login_count === 2, 'lc=' + det.data.user.login_count)
  const ll = await j('GET', ADMIN + `/api/admin/users/${alice.id}/login-logs`, undefined, aTok)
  rec('1. /login-logs 独立接口', ll.status === 200 && ll.data.items.length >= 3)

  // 管理员重置密码
  const noConfirm = await j('POST', ADMIN + `/api/admin/users/${alice.id}/reset-password`, {}, aTok)
  rec('2. 重置密码无二次确认 → 400', noConfirm.status === 400 && noConfirm.data.error.code === 'confirm_required')
  const tokBefore = loginOk2.data.token
  const rst = await j('POST', ADMIN + `/api/admin/users/${alice.id}/reset-password`, { confirm: true }, aTok)
  const temp = rst.data.temporaryPassword
  rec('2. 管理员重置密码成功：返回一次性临时密码（12 位，含字母数字）', rst.status === 200 && typeof temp === 'string' && temp.length === 12 && /[A-Za-z]/.test(temp) && /\d/.test(temp))
  rec('2. 重置响应不含原密码 / 密码哈希', !JSON.stringify(rst.data).includes('password_hash') && !JSON.stringify(rst.data).includes('Test12345'))
  const oldPwLogin = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: 'Test12345' })
  const newPwLogin = await j('POST', API + '/api/v1/auth/login', { account: 'alice01', password: temp, deviceId: 'd1', deviceName: '手机A' })
  rec('2. 重置后旧密码失效 401 / 临时密码可登录 200', oldPwLogin.status === 401 && newPwLogin.status === 200)
  const oldSess = await j('GET', API + '/api/v1/me', undefined, tokBefore)
  rec('2. 重置后旧会话全部撤销（旧 token 401）', oldSess.status === 401 && rst.data.sessionsRevoked >= 1, 'revoked=' + rst.data.sessionsRevoked)
  const det2 = await j('GET', ADMIN + `/api/admin/users/${alice.id}`, undefined, aTok)
  rec('2. 状态变化记录含 reset_password；操作日志不含临时密码', det2.data.statusLogs.some((x) => x.action === 'reset_password'))
  const logsAll = await j('GET', ADMIN + '/api/admin/logs?limit=200', undefined, aTok)
  rec('2. 审计日志包含 user_reset_password 且不含临时密码明文', logsAll.data.items.some((l) => l.action === 'user_reset_password') && !JSON.stringify(logsAll.data).includes(temp))

  // CSV 导出（公式注入：昵称以 = 开头）
  const U3 = { username: 'evil_csv', email: 'evilcsv@example.com', password: 'Test12345', passwordConfirm: 'Test12345' }
  await j('POST', API + '/api/v1/auth/register', U3)
  const l3 = await j('POST', API + '/api/v1/auth/login', { account: 'evil_csv', password: 'Test12345' })
  await j('PATCH', API + '/api/v1/me', { nickname: '=HYPERLINK("http://evil","x")' }, l3.data.token)
  const csv = await j('GET', ADMIN + '/api/admin/users/export.csv?limit=100', undefined, aTok, true)
  const csvRes = await fetch(ADMIN + '/api/admin/users/export.csv?limit=100', { headers: { authorization: 'Bearer ' + aTok } })
  const csvBytes = new Uint8Array(await csvRes.arrayBuffer())
  const hasBom = csvBytes[0] === 0xEF && csvBytes[1] === 0xBB && csvBytes[2] === 0xBF
  rec('3. CSV 导出 200 + text/csv + UTF-8 BOM + 中文表头', csv.status === 200 && String(csv.headers.get('content-type')).includes('text/csv') && hasBom && csv.text.includes('用户ID') && csv.text.includes('昵称') && csv.text.includes('爱丽丝'))
  rec('3. CSV 公式注入防护（= 开头前加单引号）', csv.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), csv.text.split('\n').find((x) => x.includes('HYPERLINK'))?.slice(0, 80))
  rec('3. CSV 不含密码哈希 / 明文密码', !csv.text.includes('password') && !csv.text.includes('Test12345') && !csv.text.includes('scrypt'))
  const csvF = await j('GET', ADMIN + '/api/admin/users/export.csv?nickname=' + encodeURIComponent('爱丽'), undefined, aTok, true)
  rec('3. CSV 按当前筛选条件导出（只含匹配行）', csvF.text.includes('爱丽丝') && !csvF.text.includes('bob_02'))
  const logs2 = await j('GET', ADMIN + '/api/admin/logs?limit=50', undefined, aTok)
  rec('3. 导出操作记录审计日志 users_export_csv', logs2.data.items.some((l) => l.action === 'users_export_csv'))

  // ===== 4. 公告升级 =====
  const ac = await j('POST', ADMIN + '/api/admin/announcements', { title: '一期公告A', summary: '摘要A', body: '正文A', type: 'official', pinned: true, status: 'published' }, aTok)
  rec('4. 新建并发布公告', ac.status === 201 && ac.data.item.id > 0)
  const pub1 = await j('GET', API + '/api/v1/announcements')
  const a0 = (pub1.data.items || []).find((x) => x.title === '一期公告A')
  rec('4. App 公告接口字段：id/title/body/type/publishedAt/pinned（无内部字段）', a0 && a0.id && a0.title === '一期公告A' && a0.body === '正文A' && a0.type === 'official' && !!a0.publishedAt && a0.pinned === true && !('created_by' in a0) && !('updated_by' in a0) && !('status' in a0), JSON.stringify(a0).slice(0, 160))
  const ed = await j('PATCH', ADMIN + `/api/admin/announcements/${ac.data.item.id}`, { title: '一期公告A（已编辑）', body: '正文A2' }, aTok)
  rec('4. 编辑公告', ed.status === 200 && ed.data.item.title === '一期公告A（已编辑）')
  const wd = await j('POST', ADMIN + `/api/admin/announcements/${ac.data.item.id}/withdraw`, {}, aTok)
  const pub2 = await j('GET', API + '/api/v1/announcements')
  rec('4. 下线公告 → App 接口不再返回', wd.status === 200 && !(pub2.data.items || []).some((x) => x.id === ac.data.item.id))
  const pb = await j('POST', ADMIN + `/api/admin/announcements/${ac.data.item.id}/publish`, {}, aTok)
  const pub3 = await j('GET', API + '/api/v1/announcements')
  rec('4. 重新发布 → App 接口恢复返回', pb.status === 200 && (pub3.data.items || []).some((x) => x.id === ac.data.item.id))
  // 未来发布时间：已发布但未到时间 → App 不返回
  const fut = new Date(Date.now() + 3600 * 1000).toISOString()
  const aFut = await j('POST', ADMIN + '/api/admin/announcements', { title: '未来公告', body: 'x', status: 'published', publishAt: fut }, aTok)
  const pub4 = await j('GET', API + '/api/v1/announcements')
  rec('4. 定时发布：发布时间在未来 → App 不展示', aFut.status === 201 && !(pub4.data.items || []).some((x) => x.title === '未来公告'))
  // 已结束：结束时间在过去 → App 不返回
  const past = new Date(Date.now() - 3600 * 1000).toISOString()
  const aEnd = await j('POST', ADMIN + '/api/admin/announcements', { title: '已结束公告', body: 'x', status: 'published', endsAt: past }, aTok)
  const pub5 = await j('GET', API + '/api/v1/announcements')
  rec('4. 已过结束时间 → App 不展示', aEnd.status === 201 && !(pub5.data.items || []).some((x) => x.title === '已结束公告'))
  // 草稿不展示
  const aDraft = await j('POST', ADMIN + '/api/admin/announcements', { title: '草稿公告', body: 'x', status: 'draft' }, aTok)
  const pub6 = await j('GET', API + '/api/v1/announcements')
  rec('4. 草稿 → App 不展示', aDraft.status === 201 && !(pub6.data.items || []).some((x) => x.title === '草稿公告'))
  // 空标题 → 400
  const aBad = await j('POST', ADMIN + '/api/admin/announcements', { title: '  ', body: 'x' }, aTok)
  rec('4. 空标题 → 400 validation_error', aBad.status === 400)
  // 删除
  const delA = await j('DELETE', ADMIN + `/api/admin/announcements/${ac.data.item.id}`, undefined, aTok)
  const pub7 = await j('GET', API + '/api/v1/announcements')
  rec('4. 删除公告 → App 不再返回', delA.status === 200 && !(pub7.data.items || []).some((x) => x.id === ac.data.item.id))

  // ===== 5. 维护模式 =====
  const m0 = await j('GET', API + '/api/v1/maintenance')
  rec('5. App /api/v1/maintenance：初始 maintenance=false', m0.status === 200 && m0.data.maintenance === false && m0.data.status === 'normal')
  const ton = await j('POST', ADMIN + '/api/admin/maintenance/toggle', { on: true }, aTok)
  const m1 = await j('GET', API + '/api/v1/maintenance')
  rec('5. 一键开启维护 → App maintenance=true', ton.status === 200 && m1.data.maintenance === true && m1.data.title.length > 0, JSON.stringify(m1.data).slice(0, 140))
  const mUp = await j('PUT', ADMIN + '/api/admin/maintenance', { status: 'maintenance', scope: 'full', title: '系统升级', reason: '数据库升级', detail: '维护期间暂停服务', expectedEndAt: '2026-12-23 04:00' }, aTok)
  const m2 = await j('GET', API + '/api/v1/maintenance')
  rec('5. 编辑维护标题/原因/说明/预计恢复时间 → App 返回真实字段', mUp.status === 200 && m2.data.title === '系统升级' && m2.data.message === '数据库升级' && m2.data.detail === '维护期间暂停服务' && m2.data.estimatedRecoveryTime === '2026-12-23 04:00')
  const toff = await j('POST', ADMIN + '/api/admin/maintenance/toggle', { on: false }, aTok)
  const m3 = await j('GET', API + '/api/v1/maintenance')
  rec('5. 一键关闭维护 → maintenance=false', toff.status === 200 && m3.data.maintenance === false && m3.data.status === 'normal')
  const tBad = await j('POST', ADMIN + '/api/admin/maintenance/toggle', { on: 'yes' }, aTok)
  rec('5. toggle 参数校验（on 非布尔 → 400）', tBad.status === 400)
  // 单模块维护（partial）不影响全站 /api/v1/maintenance
  await j('PUT', ADMIN + '/api/admin/maintenance', { status: 'maintenance', scope: 'partial', affected: ['music'], title: '听歌维护', reason: 'x' }, aTok)
  const m4 = await j('GET', API + '/api/v1/maintenance')
  rec('5. 单模块维护（partial）→ 全站 maintenance=false（不误判全站维护）', m4.data.maintenance === false)
  await j('PUT', ADMIN + '/api/admin/maintenance', { status: 'normal', scope: 'full', title: '', reason: '', detail: '', expectedEndAt: '' }, aTok)

  // ===== 6. 版本更新 =====
  const v0 = await j('GET', API + '/api/v1/version')
  rec('6. App /api/v1/version：未登录可访问 + 初始无版本', v0.status === 200 && v0.data.latestVersion === '' && v0.data.forceUpdate === false)
  const vBad1 = await j('POST', ADMIN + '/api/admin/versions', { version: '1.0.0', downloadUrl: 'http://insecure.example.com/app.apk' }, aTok)
  const vBad2 = await j('POST', ADMIN + '/api/admin/versions', { version: '1.0.0', downloadUrl: 'javascript:alert(1)' }, aTok)
  const vBad3 = await j('POST', ADMIN + '/api/admin/versions', { version: '1.0.0', downloadUrl: '' }, aTok)
  rec('6. 下载地址非 HTTPS → 400（http / javascript / 空）', vBad1.status === 400 && vBad2.status === 400 && vBad3.status === 400)
  const v1 = await j('POST', ADMIN + '/api/admin/versions', { version: '0.2.0', downloadUrl: 'https://ilsmom-jcvc.go.altare.global/downloads/niangu-0.2.0.apk', releaseNotes: '修复若干问题\n新增反馈', forceUpdate: false, status: 'published' }, aTok)
  const vv1 = await j('GET', API + '/api/v1/version')
  rec('6. 新建版本 → /api/v1/version 返回 latestVersion/downloadUrl/releaseNotes/forceUpdate/publishTime', v1.status === 201 && vv1.data.latestVersion === '0.2.0' && vv1.data.downloadUrl.includes('https://') && vv1.data.releaseNotes.includes('新增反馈') && vv1.data.forceUpdate === false && !!vv1.data.publishTime)
  const v2 = await j('POST', ADMIN + '/api/admin/versions', { version: '0.3.0', downloadUrl: 'https://ilsmom-jcvc.go.altare.global/downloads/niangu-0.3.0.apk', releaseNotes: '重要更新', forceUpdate: true, status: 'published', publishTime: new Date(Date.now() + 3600 * 1000).toISOString() }, aTok)
  const vv2 = await j('GET', API + '/api/v1/version')
  rec('6. 定时发布（未来时间）→ 仍返回当前已发布版本 0.2.0', v2.status === 201 && vv2.data.latestVersion === '0.2.0')
  const v3 = await j('POST', ADMIN + '/api/admin/versions', { version: '0.4.0', downloadUrl: 'https://ilsmom-jcvc.go.altare.global/downloads/niangu-0.4.0.apk', releaseNotes: '强制更新', forceUpdate: true, status: 'published' }, aTok)
  const vv3 = await j('GET', API + '/api/v1/version')
  rec('6. 强制更新版本发布 → forceUpdate=true', v3.status === 201 && vv3.data.latestVersion === '0.4.0' && vv3.data.forceUpdate === true)
  const vEdit = await j('PATCH', ADMIN + `/api/admin/versions/${v3.data.item.id}`, { forceUpdate: false }, aTok)
  const vv4 = await j('GET', API + '/api/v1/version')
  rec('6. 编辑版本（取消强制更新）→ forceUpdate=false', vEdit.status === 200 && vv4.data.forceUpdate === false)
  const vWithdraw = await j('PATCH', ADMIN + `/api/admin/versions/${v3.data.item.id}`, { status: 'withdrawn' }, aTok)
  const vv5 = await j('GET', API + '/api/v1/version')
  rec('6. 下线该版本 → 回退到上一个已发布版本 0.2.0', vWithdraw.status === 200 && vv5.data.latestVersion === '0.2.0')
  rec('6. 版本接口不返回内部字段（created_by 等）', !('created_by' in vv5.data) && !('id' in vv5.data))

  // ===== 7. 反馈系统 =====
  const fbBad = await j('POST', API + '/api/v1/feedback', { type: 'bug', title: '', content: 'x'.repeat(10) })
  const fbLong = await j('POST', API + '/api/v1/feedback', { type: 'bug', title: '长内容', content: 'x'.repeat(2001) })
  rec('7. 反馈校验：空标题 400 / 超长内容(>2000) 400', fbBad.status === 400 && fbLong.status === 400)
  const fb1 = await j('POST', API + '/api/v1/feedback', { type: 'bug', title: '播放卡顿', content: '在线追剧播放时偶尔卡顿，希望优化', appVersion: '0.1.0 内测版', contact: 'qq:12345' })
  rec('7. 未登录用户可提交反馈 → 201', fb1.status === 201 && fb1.data.id > 0)
  await j('POST', API + '/api/v1/feedback', { type: 'bug', title: '播放卡顿', content: '在线追剧播放时偶尔卡顿，希望优化', appVersion: '0.1.0 内测版' })
  const fbDup = await j('POST', API + '/api/v1/feedback', { type: 'bug', title: '播放卡顿', content: '在线追剧播放时偶尔卡顿，希望优化', appVersion: '0.1.0 内测版' })
  rec('7. 60 秒内相同内容重复提交 → 409 duplicate', fbDup.status === 409 && fbDup.data.error.code === 'duplicate')
  // 已登录用户提交 + 查看自己的反馈 + 不能看别人的
  const fb2 = await j('POST', API + '/api/v1/feedback', { type: 'feature', title: '希望增加夜间模式', content: '能不能加个自动夜间模式切换', appVersion: '0.1.0 内测版' }, newPwLogin.data.token)
  const fb3 = await j('POST', API + '/api/v1/feedback', { type: 'content', title: 'B 的反馈', content: '这是 bob 的反馈内容，别人不能看到' }, (await j('POST', API + '/api/v1/auth/login', { account: 'bob_02', password: 'Test12345' })).data.token)
  rec('7. 已登录用户提交反馈 → 201', fb2.status === 201 && fb3.status === 201)
  const mine = await j('GET', API + '/api/v1/feedback/mine', undefined, newPwLogin.data.token)
  rec('7. 用户只能看到自己的反馈（不含他人的）', mine.status === 200 && mine.data.items.some((x) => x.id === fb2.data.id) && !mine.data.items.some((x) => x.id === fb3.data.id))
  // 后台：列表 / 筛选 / 详情 / 状态 / 回复
  const fbList = await j('GET', ADMIN + '/api/admin/feedback?type=feature', undefined, aTok)
  rec('7. 后台反馈列表按类型筛选', fbList.status === 200 && fbList.data.items.every((x) => x.type === 'feature') && fbList.data.items.some((x) => x.id === fb2.data.id))
  const fbd = await j('GET', ADMIN + `/api/admin/feedback/${fb2.data.id}`, undefined, aTok)
  rec('7. 后台查看反馈详情（含内容/版本/联系方式/提交时间）', fbd.status === 200 && fbd.data.item.content.includes('夜间模式') && fbd.data.item.app_version === '0.1.0 内测版' && !!fbd.data.item.created_at)
  const st1 = await j('PATCH', ADMIN + `/api/admin/feedback/${fb2.data.id}`, { status: 'processing' }, aTok)
  const st2 = await j('PATCH', ADMIN + `/api/admin/feedback/${fb2.data.id}`, { status: 'pending' }, aTok)
  rec('7. 标记处理中 / 待处理', st1.status === 200 && st1.data.item.status === 'processing' && st2.data.item.status === 'pending')
  const rep = await j('PATCH', ADMIN + `/api/admin/feedback/${fb2.data.id}`, { status: 'resolved', reply: '感谢反馈，夜间模式已排期' }, aTok)
  rec('7. 管理员回复 + 标记已处理', rep.status === 200 && rep.data.item.status === 'resolved' && rep.data.item.reply.includes('夜间模式已排期') && !!rep.data.item.replied_at)
  const mine2 = await j('GET', API + '/api/v1/feedback/mine', undefined, newPwLogin.data.token)
  const myFb = mine2.data.items.find((x) => x.id === fb2.data.id)
  rec('7. App 用户可看到管理员回复', myFb.status === 'resolved' && myFb.reply === '感谢反馈，夜间模式已排期')
  // 限流：同 IP 10 分钟 5 条
  for (let i = 0; i < 3; i++) await j('POST', API + '/api/v1/feedback', { type: 'other', title: '限流测试' + i, content: '这是第 ' + i + ' 条限流测试内容' })
  const fbRate = await j('POST', API + '/api/v1/feedback', { type: 'other', title: '超限', content: '这条应该被限流拦截掉的请求内容' })
  rec('7. 同 IP 10 分钟超过 5 条 → 429 rate_limited', fbRate.status === 429 && fbRate.data.error.code === 'rate_limited', 'status=' + fbRate.status)
  // 管理接口权限：用户 token 不可访问
  const noAuth = await j('GET', ADMIN + '/api/admin/feedback', undefined, newPwLogin.data.token)
  rec('7. 用户 token 调管理反馈接口 → 401', noAuth.status === 401)
  // 审计
  const logs3 = await j('GET', ADMIN + '/api/admin/logs?limit=100', undefined, aTok)
  rec('7. 反馈处理进审计日志（feedback_update）', logs3.data.items.some((l) => l.action === 'feedback_update'))

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} finally {
  proc.kill('SIGTERM'); await wait(400)
  try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
