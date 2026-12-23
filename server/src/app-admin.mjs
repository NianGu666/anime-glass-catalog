/**
 * 念孤工具箱 · 独立网址运营管理后台 API（端口 8801）
 *
 * 独立部署、独立登录（admin_users / admin_sessions）。用户 token 不能调用这里的任何接口。
 * RBAC：admin_roles.permissions（['*'] 或具体权限）；super_admin 角色拥有全部权限。
 */
import express from 'express'
import Busboy from 'busboy'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { query, one } from './db.mjs'
import { hashPassword, verifyPassword, clientIp, isValidUsername } from './util.mjs'
import { createAdminSession, getAdminSessionByToken, requireAdmin, requirePermission, adminHasPermission, ADMIN_TOKEN_PREFIX } from './auth.mjs'
import { getProxyStats } from './proxy.mjs'
import { runDispatchOnce, checkSourceById, getDispatchSettings, getSchedulerStatus as getSchedulerStatusForAdmin, bumpSourceConfigVersion, getSourceConfigVersion } from './dispatch.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const LOG_DIR = process.env.ADMIN_LOG_DIR || path.join(path.resolve(__dirname, '..'), 'data', 'logs')
export const APK_MAX_BYTES = Number(process.env.APK_MAX_BYTES || 200 * 1024 * 1024)
export function apkDownloadDir() {
  return process.env.APK_DOWNLOAD_DIR || process.env.DOWNLOAD_DIR || path.join(path.resolve(__dirname, '..'), '..', 'downloads')
}

export function createAdminApp() {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '512kb' }))

  app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); next() })

  // ---- 管理员登录（独立认证 + 失败锁定） ----
  app.post('/api/admin/login', async (req, res) => {
    const { username, password } = req.body || {}
    const row = await one('select * from admin_users where username = $1', [String(username || '').trim()])
    if (!row) return res.status(401).json({ ok: false, error: { code: 'invalid_credentials', message: '管理员账号或密码错误' } })
    if (row.status !== 'active') return res.status(403).json({ ok: false, error: { code: 'admin_disabled', message: '管理员账号已禁用' } })
    if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
      return res.status(429).json({ ok: false, error: { code: 'locked', message: '登录失败次数过多，请稍后再试' } })
    }
    if (!verifyPassword(password || '', row.password_hash, row.password_salt)) {
      const attempts = Number(row.failed_attempts || 0) + 1
      const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : null
      await query('update admin_users set failed_attempts = $1, locked_until = $2 where id = $3', [attempts, lockedUntil, row.id])
      return res.status(401).json({ ok: false, error: { code: 'invalid_credentials', message: attempts >= 5 ? '登录失败次数过多，账号已临时锁定 15 分钟' : '管理员账号或密码错误' } })
    }
    await query('update admin_users set failed_attempts = 0, locked_until = null, last_login_at = now() where id = $1', [row.id])
    const sess = await createAdminSession(row.id, req)
    await logOp(row.id, row.username, 'admin_login', 'admin_session', { sessionId: sess.sessionId }, req)
    res.json({ ok: true, token: sess.token, expiresAt: sess.expiresAt, admin: { id: row.id, username: row.username, displayName: row.display_name || row.username } })
  })

  app.post('/api/admin/logout', requireAdmin, async (req, res) => {
    await query('update admin_sessions set revoked_at = now() where id = $1', [req.admin.id])
    res.json({ ok: true })
  })

  app.get('/api/admin/me', (req, res) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    if (!token.startsWith(ADMIN_TOKEN_PREFIX)) return res.status(401).json({ ok: false, error: { code: 'admin_unauthorized', message: '管理员未登录' } })
    getAdminSessionByToken(token).then((s) => {
      if (!s) return res.status(401).json({ ok: false, error: { code: 'admin_unauthorized', message: '管理员未登录' } })
      res.json({ ok: true, admin: { id: s.admin_id, username: s.username, displayName: s.display_name, role: s.role_name, permissions: s.permissions || [] } })
    })
  })

  // ---------- 运营首页：真实状态 ----------
  app.get('/api/admin/overview', requireAdmin, async (_req, res) => {
    const [users, sessions, announcements, maintenance, dbOk, openFeedback, latestVer] = await Promise.all([
      one('select count(*)::int as c from users where deleted_at is null'),
      one('select count(*)::int as c from user_sessions where revoked_at is null'),
      one("select count(*)::int as c from announcements where status = 'published'"),
      one('select * from maintenance_status where id = 1'),
      one('select 1 as ok').then(() => true).catch(() => false),
      one("select count(*)::int as c from feedback where status <> 'resolved'").catch(() => ({ c: 0 })),
      one("select version, force_update from app_versions where status = 'published' order by publish_time desc, id desc limit 1").catch(() => null),
    ])
    const mem = process.memoryUsage(); const resInfo = await resourceInfo()
    res.json({
      ok: true,
      server: { status: 'running', uptime: Math.round(process.uptime()), node: process.version, platform: process.platform, memoryUsed: mem.rss, memoryTotal: resInfo.memory.total, memoryFree: resInfo.memory.free, memoryQuotaUsed: resInfo.memory.used, memoryPercent: resInfo.memory.percent, cpuCount: resInfo.cpu.quotaCores },
      api: { status: 'ok' }, database: { status: dbOk ? 'ok' : 'error' },
      stats: { users: users.c, activeSessions: sessions.c, announcements: announcements.c, openFeedback: openFeedback.c, latestVersion: latestVer?.version || '' },
      operation: maintenance,
    })
  })

  // ---------- 用户管理（第二十轮一期升级） ----------
  // 注意：列表 / 导出绝不返回 password_hash / password_salt / 会话 token
  app.get('/api/admin/users', requireAdmin, requirePermission('users.read'), async (req, res) => {
    const { where, params } = buildUserFilter(req.query || {})
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20))
    const page = Math.max(1, Number(req.query.page) || Math.floor(Math.max(0, Number(req.query.offset) || 0) / limit) + 1)
    const offset = (page - 1) * limit
    const p2 = [...params]
    const rows = await query(`select u.id, u.username, u.email, u.status, u.status_reason, u.created_at, u.last_login_at, u.login_count,
        u.email_verified, u.deleted_at, (u.qq_openid is not null) as qq_bound, coalesce(p.nickname, u.username) as nickname,
        (select count(*)::int from user_sessions s where s.user_id = u.id and s.revoked_at is null and (s.expires_at is null or s.expires_at > now())) as active_sessions
      from users u left join user_profiles p on p.user_id = u.id ${where}
      order by u.id desc limit $${p2.length + 1} offset $${p2.length + 2}`, [...p2, limit, offset])
    const total = await one(`select count(*)::int as c from users u left join user_profiles p on p.user_id = u.id ${where}`, params)
    res.json({ ok: true, total: total.c, page, limit, pages: Math.max(1, Math.ceil(total.c / limit)), items: rows })
  })

  // CSV 导出（当前筛选条件；防公式注入；不含敏感字段；记录审计日志）
  app.get('/api/admin/users/export.csv', requireAdmin, requirePermission('users.read'), async (req, res) => {
    try {
      const { where, params } = buildUserFilter(req.query || {})
      const rows = await query(`select u.id, coalesce(p.nickname, u.username) as nickname, u.username, u.email, u.status, u.created_at, u.last_login_at, u.login_count
        from users u left join user_profiles p on p.user_id = u.id ${where} order by u.id desc limit 5000`, params)
      const header = ['用户ID', '昵称', '用户名', '邮箱', '账号状态', '注册时间', '最近登录时间', '登录次数']
      const lines = [header.join(',')]
      for (const r of rows) lines.push([r.id, csvCell(r.nickname), csvCell(r.username), csvCell(r.email), r.status === 'active' ? '正常' : '已禁用', fmtDbTime(r.created_at), fmtDbTime(r.last_login_at), r.login_count ?? 0].join(','))
      const csv = '\ufeff' + lines.join('\r\n') + '\r\n'
      const filters = { q: req.query.q || '', nickname: req.query.nickname || '', email: req.query.email || '', status: req.query.status || '', createdFrom: req.query.createdFrom || '', createdTo: req.query.createdTo || '' }
      await logOp(req.admin.admin_id, req.admin.username, 'users_export_csv', 'users', { count: rows.length, filters }, req)
      const stamp = new Date().toISOString().slice(0, 10)
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="niangu-users-${stamp}.csv"`)
      res.send(csv)
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '导出失败' } }) }
  })

  app.get('/api/admin/users/:id', requireAdmin, requirePermission('users.read'), async (req, res) => {
    const u = await one(`select id, username, email, status, status_reason, created_at, last_login_at, login_count, last_login_ip, email_verified, deleted_at, (qq_openid is not null) as qq_bound, qq_nickname from users where id = $1`, [req.params.id])
    if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    const p = await one('select nickname, avatar, bio from user_profiles where user_id = $1', [u.id])
    const [sessions, logins, statusLogs] = await Promise.all([
      query('select id, device_name, platform, created_at, last_seen_at, expires_at, revoked_at from user_sessions where user_id = $1 order by last_seen_at desc limit 20', [u.id]),
      query('select id, account, success, reason, ip, device_name, platform, created_at from user_login_logs where user_id = $1 or (user_id is null and account = $2) order by id desc limit 50', [u.id, String(u.username).toLowerCase()]),
      query('select id, action, reason, admin_name, created_at from user_status_logs where user_id = $1 order by id desc limit 50', [u.id]),
    ])
    res.json({ ok: true, user: u, profile: p || null, sessions: sessions.map((s) => ({ ...s, expired: s.expires_at ? new Date(s.expires_at).getTime() < Date.now() : false })), logins, statusLogs })
  })

  // 兼容：/users/:id/login-logs 与 /users/:id/status-logs 独立入口（与详情同源）
  app.get('/api/admin/users/:id/login-logs', requireAdmin, requirePermission('users.read'), async (req, res) => {
    const u = await one('select id, username from users where id = $1', [req.params.id]); if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50))
    const rows = await query('select id, account, success, reason, ip, device_name, platform, created_at from user_login_logs where user_id = $1 order by id desc limit $2', [u.id, limit])
    res.json({ ok: true, items: rows })
  })

  app.post('/api/admin/users/:id/disable', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const reason = String(req.body?.reason || '').slice(0, 200)
    const r = await one(`update users set status = 'disabled', status_reason = $1, updated_at = now() where id = $2 returning id, username`, [reason, req.params.id])
    if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [req.params.id])
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [r.id, 'disable', reason, req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_disable', 'user:' + r.id, { reason }, req)
    res.json({ ok: true })
  })

  app.post('/api/admin/users/:id/restore', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const reason = String(req.body?.reason || '').slice(0, 200)
    const r = await one(`update users set status = 'active', status_reason = '', updated_at = now() where id = $1 returning id`, [req.params.id])
    if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [r.id, 'restore', reason, req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_restore', 'user:' + r.id, { reason }, req)
    res.json({ ok: true })
  })

  // 管理员重置密码：服务端生成随机临时密码（只返回一次），不显示原密码；撤销该用户全部会话
  app.post('/api/admin/users/:id/reset-password', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: { code: 'confirm_required', message: '请确认重置该用户密码（需二次确认）' } })
    const u = await one('select id, username from users where id = $1', [req.params.id]); if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    const temp = generateTempPassword(12)
    const { hash, salt } = hashPassword(temp)
    await query('update users set password_hash = $1, password_salt = $2, updated_at = now() where id = $3', [hash, salt, u.id])
    const revoked = await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null returning id', [u.id])
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [u.id, 'reset_password', '管理员重置密码', req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_reset_password', 'user:' + u.id, { sessionsRevoked: revoked.length }, req)
    // 不把临时密码写进操作日志；只在此响应里返回一次
    res.json({ ok: true, temporaryPassword: temp, sessionsRevoked: revoked.length, message: '密码已重置，旧会话已全部撤销；请将临时密码安全告知用户并提醒尽快修改' })
  })

  // 管理员改邮箱：校验格式与唯一性（大小写不敏感），改后邮箱验证状态重置
  app.patch('/api/admin/users/:id/email', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const email = String(req.body?.email || '').trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '邮箱格式不正确' } })
    const u = await one('select id, username, email from users where id = $1', [req.params.id]); if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    const lower = email.toLowerCase()
    if (lower === String(u.email).toLowerCase()) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '新邮箱与当前邮箱相同' } })
    const dup = await one('select id from users where email_lower = $1 and id <> $2 and deleted_at is null', [lower, u.id])
    if (dup) return res.status(409).json({ ok: false, error: { code: 'email_taken', message: '该邮箱已被其他用户使用' } })
    let r
    try {
      r = await one('update users set email = $1, email_lower = $2, email_verified = false, updated_at = now() where id = $3 returning id, username, email, email_verified, status', [email, lower, u.id])
    } catch (e) {
      if (e && e.code === '23505') return res.status(409).json({ ok: false, error: { code: 'email_taken', message: '该邮箱已被其他用户使用' } })
      throw e
    }
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [u.id, 'change_email', `管理员改邮箱：${u.email} → ${email}`, req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_change_email', 'user:' + u.id, { oldEmail: u.email, newEmail: email }, req)
    res.json({ ok: true, user: r, message: '邮箱已更新，邮箱验证状态已重置' })
  })


  // 管理员改用户名：格式与注册一致，唯一性大小写不敏感（仅未删除用户）
  app.patch('/api/admin/users/:id/username', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const username = String(req.body?.username || '').trim()
    if (!isValidUsername(username)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '用户名需 3–20 位，仅支持中文、字母、数字、_.-' } })
    const u = await one('select id, username from users where id = $1', [req.params.id]); if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    const lower = username.toLowerCase()
    if (lower === String(u.username).toLowerCase()) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '新用户名与当前用户名相同' } })
    const dup = await one('select id from users where username_lower = $1 and id <> $2 and deleted_at is null', [lower, u.id])
    if (dup) return res.status(409).json({ ok: false, error: { code: 'username_taken', message: '该用户名已被其他用户使用' } })
    let r
    try {
      r = await one('update users set username = $1, username_lower = $2, updated_at = now() where id = $3 returning id, username, email, status, deleted_at', [username, lower, u.id])
    } catch (e) {
      if (e && e.code === '23505') return res.status(409).json({ ok: false, error: { code: 'username_taken', message: '该用户名已被其他用户使用' } })
      throw e
    }
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [u.id, 'change_username', `管理员改用户名：${u.username} → ${username}`, req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_change_username', 'user:' + u.id, { oldUsername: u.username, newUsername: username }, req)
    res.json({ ok: true, user: r, message: '用户名已更新' })
  })

  // 删除用户：默认软删除（可恢复）；?hard=1 硬删除需 body.confirmUsername 与用户名完全一致
  app.delete('/api/admin/users/:id', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const u = await one('select id, username, email, deleted_at from users where id = $1', [req.params.id])
    if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    if (String(req.query.hard || '') === '1') {
      if (String(req.body?.confirmUsername || '') !== u.username) return res.status(400).json({ ok: false, error: { code: 'confirm_required', message: '硬删除需输入完整用户名确认' } })
      await logOp(req.admin.admin_id, req.admin.username, 'user_hard_delete', 'user:' + u.id, { username: u.username, email: u.email }, req)
      await query('delete from users where id = $1', [u.id])
      return res.json({ ok: true, hard: true, message: '用户及关联数据已彻底删除' })
    }
    if (u.deleted_at) return res.status(400).json({ ok: false, error: { code: 'already_deleted', message: '该用户已被删除' } })
    await query('update users set deleted_at = now(), updated_at = now() where id = $1', [u.id])
    const revoked = await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null returning id', [u.id])
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [u.id, 'soft_delete', '管理员软删除（可恢复）', req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_soft_delete', 'user:' + u.id, { username: u.username, sessionsRevoked: revoked.length }, req)
    res.json({ ok: true, hard: false, sessionsRevoked: revoked.length, message: '用户已删除（软删除，可在已删除筛选中恢复）' })
  })

  // 恢复软删除用户：用户名/邮箱/QQ 若已被新账号占用则 409 拦截
  app.post('/api/admin/users/:id/restore-deleted', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    const u = await one('select id, username, username_lower, email_lower, qq_openid, qq_unionid, deleted_at from users where id = $1', [req.params.id])
    if (!u) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '用户不存在' } })
    if (!u.deleted_at) return res.status(400).json({ ok: false, error: { code: 'not_deleted', message: '该用户未被删除' } })
    const conflict = await one(`select id, username from users where id <> $1 and deleted_at is null and (username_lower = $2 or email_lower = $3 or ($4::text is not null and qq_openid = $4) or ($5::text is not null and $5 <> '' and qq_unionid = $5)) limit 1`,
      [u.id, u.username_lower, u.email_lower, u.qq_openid || null, u.qq_unionid || null])
    if (conflict) return res.status(409).json({ ok: false, error: { code: 'restore_conflict', message: `用户名或邮箱已被用户「${conflict.username}」占用，无法恢复；请先硬删除或改名后再恢复` } })
    try {
      await query('update users set deleted_at = null, updated_at = now() where id = $1', [u.id])
    } catch (e) {
      if (e && e.code === '23505') return res.status(409).json({ ok: false, error: { code: 'restore_conflict', message: '用户名或邮箱已被占用，无法恢复' } })
      throw e
    }
    await query('insert into user_status_logs (user_id, action, reason, admin_id, admin_name) values ($1,$2,$3,$4,$5)', [u.id, 'restore_deleted', '管理员恢复已删除用户', req.admin.admin_id, req.admin.username])
    await logOp(req.admin.admin_id, req.admin.username, 'user_restore_deleted', 'user:' + u.id, { username: u.username }, req)
    res.json({ ok: true, message: '用户已恢复' })
  })

  app.post('/api/admin/users/:id/sessions/revoke', requireAdmin, requirePermission('users.manage'), async (req, res) => {
    await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [req.params.id])
    await logOp(req.admin.admin_id, req.admin.username, 'user_sessions_revoke', 'user:' + req.params.id, {}, req)
    res.json({ ok: true })
  })

  // ---------- 公告管理（第二十轮一期升级：编辑 / 发布 / 下线 / 发布时间 / 结束时间 / 状态） ----------
  const ANN_STATUS = ['draft', 'published', 'withdrawn']
  app.get('/api/admin/announcements', requireAdmin, requirePermission('announcements.read'), async (_req, res) => {
    res.json({ ok: true, items: await query('select *, coalesce(publish_at, published_at) as publish_time from announcements order by pinned desc, coalesce(publish_at, published_at) desc, id desc') })
  })
  app.post('/api/admin/announcements', requireAdmin, requirePermission('announcements.manage'), async (req, res) => {
    const b = req.body || {}
    const title = String(b.title || '').trim()
    if (!title || title.length > 120) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '标题必填且不超过 120 字' } })
    const status = ANN_STATUS.includes(b.status) ? b.status : 'published'
    const type = String(b.type || 'official').slice(0, 30)
    const body = String(b.body || '').slice(0, 20000); const summary = String(b.summary || '').slice(0, 300)
    const publishAt = parseTimeOrNull(b.publishAt) || (b.publishedAt ? parseTimeOrNull(b.publishedAt) : null)
    const endsAt = parseTimeOrNull(b.endsAt)
    const r = await one(`insert into announcements (title, summary, body, type, pinned, status, publish_at, ends_at, created_by, updated_by)
      values ($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz, now()),$8,$9,$9) returning *, coalesce(publish_at, published_at) as publish_time`,
      [title, summary, body, type, !!b.pinned, status, publishAt, endsAt, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'announcement_create', 'announcement:' + r.id, { title: r.title, status: r.status }, req)
    res.status(201).json({ ok: true, item: r })
  })
  app.patch('/api/admin/announcements/:id', requireAdmin, requirePermission('announcements.manage'), async (req, res) => {
    const cur = await one('select * from announcements where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '公告不存在' } })
    const b = req.body || {}
    const status = b.status !== undefined ? (ANN_STATUS.includes(b.status) ? b.status : null) : cur.status
    if (!status) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '公告状态不合法' } })
    const title = b.title !== undefined ? String(b.title).trim() : cur.title
    if (!title || title.length > 120) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '标题必填且不超过 120 字' } })
    // publishAt: 允许传 null 清空（回退到原 published_at）
    let publishAt = cur.publish_at
    if (b.publishAt !== undefined || b.publishedAt !== undefined) {
      const raw = b.publishAt !== undefined ? b.publishAt : b.publishedAt
      publishAt = raw === null || raw === '' ? null : (parseTimeOrNull(raw) || cur.publish_at)
    }
    let endsAt = cur.ends_at
    if (b.endsAt !== undefined) { if (b.endsAt === null || b.endsAt === '') endsAt = null; else { const t = parseTimeOrNull(b.endsAt); if (!t) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '结束时间格式不正确' } }); endsAt = t } }
    const r = await one(`update announcements set title=$1, summary=$2, body=$3, type=$4, pinned=$5, status=$6, publish_at=$7, ends_at=$8, updated_at=now(), updated_by=$9 where id=$10 returning *, coalesce(publish_at, published_at) as publish_time`,
      [title, b.summary !== undefined ? String(b.summary).slice(0, 300) : cur.summary, b.body !== undefined ? String(b.body).slice(0, 20000) : cur.body, b.type !== undefined ? String(b.type).slice(0, 30) : cur.type, b.pinned !== undefined ? !!b.pinned : cur.pinned, status, publishAt, endsAt, req.admin.admin_id, cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'announcement_update', 'announcement:' + cur.id, { title: r.title, status: r.status }, req)
    res.json({ ok: true, item: r })
  })
  // 发布 / 下线 快捷接口（内部复用 PATCH 逻辑）
  app.post('/api/admin/announcements/:id/publish', requireAdmin, requirePermission('announcements.manage'), async (req, res) => {
    const cur = await one('select * from announcements where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '公告不存在' } })
    const r = await one(`update announcements set status='published', updated_at=now(), updated_by=$2 where id=$1 returning *, coalesce(publish_at, published_at) as publish_time`, [cur.id, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'announcement_publish', 'announcement:' + cur.id, { title: r.title }, req)
    res.json({ ok: true, item: r })
  })
  app.post('/api/admin/announcements/:id/withdraw', requireAdmin, requirePermission('announcements.manage'), async (req, res) => {
    const cur = await one('select * from announcements where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '公告不存在' } })
    const r = await one(`update announcements set status='withdrawn', updated_at=now(), updated_by=$2 where id=$1 returning *, coalesce(publish_at, published_at) as publish_time`, [cur.id, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'announcement_withdraw', 'announcement:' + cur.id, { title: r.title }, req)
    res.json({ ok: true, item: r })
  })
  app.delete('/api/admin/announcements/:id', requireAdmin, requirePermission('announcements.manage'), async (req, res) => {
    const cur = await one('select id, title from announcements where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '公告不存在' } })
    await query('delete from announcements where id = $1', [cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'announcement_delete', 'announcement:' + cur.id, { title: cur.title }, req)
    res.json({ ok: true })
  })

  // ---------- 维护状态（第二十轮一期升级：一键开关 + 编辑） ----------
  app.get('/api/admin/maintenance', requireAdmin, requirePermission('maintenance.read'), async (_req, res) => {
    const m = await one('select * from maintenance_status where id = 1'); res.json({ ok: true, maintenance: m })
  })
  app.put('/api/admin/maintenance', requireAdmin, requirePermission('maintenance.manage'), async (req, res) => {
    const b = req.body || {}
    const allowed = ['normal', 'maintenance', 'ending', 'stopped']
    const st = allowed.includes(b.status) ? b.status : 'normal'
    const scope = b.scope === 'partial' ? 'partial' : 'full'
    const affected = Array.isArray(b.affected) ? b.affected.slice(0, 20) : []
    const r = await one(`update maintenance_status set status = $1, scope = $2, title = $3, reason = $4, expected_end_at = $5, affected = $6::jsonb, detail = $7, updated_at = now(), updated_by = $8 where id = 1 returning *`,
      [st, scope, String(b.title || '').slice(0, 120), String(b.reason || '').slice(0, 500), String(b.expectedEndAt || '').slice(0, 80), JSON.stringify(affected), String(b.detail || '').slice(0, 1000), req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'maintenance_update', 'maintenance:1', { status: st, scope }, req)
    res.json({ ok: true, maintenance: r })
  })
  // 一键开启 / 关闭维护（保留当前标题/原因/说明/预计恢复时间；开启时如未填写则给默认标题）
  app.post('/api/admin/maintenance/toggle', requireAdmin, requirePermission('maintenance.manage'), async (req, res) => {
    const on = req.body?.on
    if (typeof on !== 'boolean') return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'on 必须为布尔值' } })
    const cur = await one('select * from maintenance_status where id = 1')
    let r
    if (on) {
      const title = (cur?.title && cur.title.trim()) || '系统维护中'
      r = await one(`update maintenance_status set status='maintenance', scope=coalesce(nullif(scope,''),'full'), title=$1, updated_at=now(), updated_by=$2 where id=1 returning *`, [title, req.admin.admin_id])
    } else {
      r = await one(`update maintenance_status set status='normal', updated_at=now(), updated_by=$1 where id=1 returning *`, [req.admin.admin_id])
    }
    await logOp(req.admin.admin_id, req.admin.username, on ? 'maintenance_on' : 'maintenance_off', 'maintenance:1', { status: r.status, scope: r.scope }, req)
    res.json({ ok: true, maintenance: r })
  })

  // ---------- 版本更新管理（第二十轮一期新增） ----------
  app.get('/api/admin/versions', requireAdmin, requirePermission('versions.read'), async (_req, res) => {
    res.json({ ok: true, items: await query('select * from app_versions order by publish_time desc, id desc') })
  })
  app.post('/api/admin/versions', requireAdmin, requirePermission('versions.manage'), async (req, res) => {
    const b = req.body || {}
    const version = String(b.version || '').trim()
    if (!/^[0-9A-Za-z._-]{1,32}$/.test(version)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '版本号格式不正确（仅字母数字 . _ -，≤32 位）' } })
    const urlErr = validateDownloadUrl(b.downloadUrl)
    if (urlErr) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: urlErr } })
    const status = ['draft', 'published', 'paused', 'withdrawn'].includes(b.status) ? b.status : 'published'
    const publishTime = b.publishTime ? parseTimeOrNull(b.publishTime) : null
    const fm = apkFileMeta(b)
    const sha = String(b.sha256 || fm.fileSha256 || '').trim().toLowerCase()
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'sha256 必须是 64 位十六进制' } })
    const r = await one(`insert into app_versions (version, download_url, release_notes, force_update, status, publish_time, created_by, file_size, file_sha256, file_name, sha256, channel, apk_filename, published_at) values ($1,$2,$3,$4,$5,coalesce($6::timestamptz, now()),$7,$8,$9,$10,$9,$11,$10,coalesce($6::timestamptz, now())) returning *`,
      [version, String(b.downloadUrl).trim(), String(b.releaseNotes || '').slice(0, 5000), b.forceUpdate === true, status, publishTime, req.admin.admin_id, Number(b.fileSize ?? fm.fileSize) || 0, sha, String(b.apkFilename || fm.fileName || '').slice(0, 120), String(b.channel || 'test').slice(0, 20)])
    await logOp(req.admin.admin_id, req.admin.username, 'version_create', 'version:' + r.id, { version: r.version, forceUpdate: r.force_update, status: r.status }, req)
    res.status(201).json({ ok: true, item: r })
  })
  app.patch('/api/admin/versions/:id', requireAdmin, requirePermission('versions.manage'), async (req, res) => {
    const cur = await one('select * from app_versions where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '版本记录不存在' } })
    const b = req.body || {}
    const version = b.version !== undefined ? String(b.version).trim() : cur.version
    if (!/^[0-9A-Za-z._-]{1,32}$/.test(version)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '版本号格式不正确' } })
    const downloadUrl = b.downloadUrl !== undefined ? String(b.downloadUrl).trim() : cur.download_url
    const urlErr = validateDownloadUrl(downloadUrl)
    if (urlErr) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: urlErr } })
    const status = b.status !== undefined ? (['draft', 'published', 'paused', 'withdrawn'].includes(b.status) ? b.status : null) : cur.status
    if (!status) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '状态不合法' } })
    const publishTime = b.publishTime !== undefined ? (b.publishTime ? parseTimeOrNull(b.publishTime) : cur.publish_time) : cur.publish_time
    const fm = apkFileMeta(b, cur)
    const sha = String(b.sha256 !== undefined ? b.sha256 : (fm.fileSha256 || cur.sha256 || '')).trim().toLowerCase()
    if (sha && !/^[0-9a-f]{64}$/.test(sha)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'sha256 必须是 64 位十六进制' } })
    const r = await one(`update app_versions set version=$1, download_url=$2, release_notes=$3, force_update=$4, status=$5, publish_time=coalesce($6::timestamptz, publish_time), file_size=$7, file_sha256=$8, file_name=$9, sha256=$8, channel=$11, apk_filename=$9, updated_at=now() where id=$10 returning *`,
      [version, downloadUrl, b.releaseNotes !== undefined ? String(b.releaseNotes).slice(0, 5000) : cur.release_notes, b.forceUpdate !== undefined ? b.forceUpdate === true : cur.force_update, status, publishTime, b.fileSize !== undefined ? Number(b.fileSize) || 0 : fm.fileSize, sha, String(b.apkFilename !== undefined ? b.apkFilename : fm.fileName || '').slice(0, 120), cur.id, b.channel !== undefined ? String(b.channel).slice(0, 20) : (cur.channel || 'test')])
    await logOp(req.admin.admin_id, req.admin.username, 'version_update', 'version:' + cur.id, { version: r.version, forceUpdate: r.force_update, status: r.status }, req)
    res.json({ ok: true, item: r })
  })
  // ---------- 第三十轮 · 自动更新设置 / 下载统计 ----------
  app.get('/api/admin/versions/settings', requireAdmin, requirePermission('versions.read'), async (_req, res) => {
    try { const s = await one('select check_interval_hours, retry_count, cert_sha256 from app_update_settings where id = 1'); res.json({ ok: true, settings: s || { check_interval_hours: 6, retry_count: 2, cert_sha256: '' } }) }
    catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '读取更新设置失败' } }) }
  })
  app.put('/api/admin/versions/settings', requireAdmin, requirePermission('versions.manage'), async (req, res) => {
    try {
      const b = req.body || {}
      const h = Math.max(1, Math.min(168, Number(b.checkIntervalHours ?? b.check_interval_hours) || 6))
      const n = Math.max(0, Math.min(5, Number(b.retryCount ?? b.retry_count) || 2))
      await query(`insert into app_update_settings (id, check_interval_hours, retry_count, updated_at) values (1,$1,$2,now()) on conflict (id) do update set check_interval_hours=$1, retry_count=$2, updated_at=now()`, [h, n])
      await logOp(req.admin.admin_id, req.admin.username, 'update_settings_save', 'app_update_settings', { checkIntervalHours: h, retryCount: n }, req)
      res.json({ ok: true, settings: { check_interval_hours: h, retry_count: n } })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '保存更新设置失败' } }) }
  })
  app.get('/api/admin/versions/downloads', requireAdmin, requirePermission('versions.read'), async (req, res) => {
    try {
      const vid = Number(req.query.versionId) || null
      const rows = vid
        ? await query('select version_id, version, count(*)::int as count from app_version_downloads where version_id = $1 group by 1,2 order by count desc', [vid])
        : await query('select version_id, version, count(*)::int as count from app_version_downloads group by 1,2 order by count desc limit 50')
      const recent = await query('select id, version_id, version, device_id, created_at from app_version_downloads order by id desc limit 30')
      const total = await one('select count(*)::int as c from app_version_downloads')
      res.json({ ok: true, total: total.c, items: rows, recent })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '下载统计读取失败' } }) }
  })

  app.delete('/api/admin/versions/:id', requireAdmin, requirePermission('versions.manage'), async (req, res) => {
    const cur = await one('select id, version from app_versions where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '版本记录不存在' } })
    await query('delete from app_versions where id = $1', [cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'version_delete', 'version:' + cur.id, { version: cur.version }, req)
    res.json({ ok: true })
  })


  // ---------- APK 上传（存服务器 downloads 目录，返回 HTTPS 下载地址） ----------
  app.post('/api/admin/versions/upload-apk', requireAdmin, requirePermission('versions.manage'), async (req, res) => {
    const dir = apkDownloadDir()
    try { await fs.promises.mkdir(dir, { recursive: true }) } catch { return res.status(500).json({ ok: false, error: { code: 'storage_error', message: '下载目录不可用' } }) }
    const declared = Number(req.headers['content-length'] || 0)
    if (declared > APK_MAX_BYTES + 1024 * 1024) return res.status(413).json({ ok: false, error: { code: 'file_too_large', message: 'APK 不能超过 200MB' } })
    try {
      const st = await fs.promises.statfs(dir)
      const free = st.bsize * st.bavail
      if (free < declared + 100 * 1024 * 1024) return res.status(507).json({ ok: false, error: { code: 'insufficient_storage', message: '服务器磁盘空间不足，无法上传' } })
    } catch { /* statfs 不可用时继续，由写入错误兜底 */ }
    let bb
    try { bb = Busboy({ headers: req.headers, limits: { fileSize: APK_MAX_BYTES, files: 1, fields: 5 } }) }
    catch { return res.status(400).json({ ok: false, error: { code: 'bad_multipart', message: '上传格式不正确' } }) }
    const fields = {}
    let settled = false, fileSeen = false
    const fail = (status, code, message) => { if (!settled) { settled = true; res.status(status).json({ ok: false, error: { code, message } }) } }
    bb.on('field', (name, val) => { fields[name] = String(val).slice(0, 64) })
    bb.on('file', (name, stream, info) => {
      fileSeen = true
      const filename = String(info.filename || '')
      if (!/\.apk$/i.test(filename)) { stream.resume(); return fail(400, 'invalid_file_type', '只能上传 .apk 文件') }
      const tmpPath = path.join(dir, '.upload-' + crypto.randomBytes(8).toString('hex') + '.tmp')
      const ws = fs.createWriteStream(tmpPath)
      const hash = crypto.createHash('sha256')
      let size = 0, head = Buffer.alloc(0), truncated = false
      stream.on('limit', () => { truncated = true })
      stream.on('data', (chunk) => {
        size += chunk.length
        if (head.length < 4) head = Buffer.concat([head, chunk]).subarray(0, 4)
        hash.update(chunk)
      })
      stream.pipe(ws)
      ws.on('error', () => { fs.promises.unlink(tmpPath).catch(() => {}); fail(500, 'storage_error', '文件写入失败') })
      ws.on('finish', async () => {
        const cleanup = () => fs.promises.unlink(tmpPath).catch(() => {})
        if (truncated || size > APK_MAX_BYTES) { await cleanup(); return fail(413, 'file_too_large', 'APK 不能超过 200MB') }
        if (size < 4 || head[0] !== 0x50 || head[1] !== 0x4b) { await cleanup(); return fail(400, 'invalid_apk', '文件不是有效的 APK（ZIP）格式') }
        // 第三十轮：签名证书校验（与已登记证书一致才可覆盖安装；首次自动登记）
        let certSha = ''
        try { certSha = extractApkCertSha256(await fs.promises.readFile(tmpPath)) } catch { /* ignore */ }
        if (!certSha) { await cleanup(); return fail(400, 'invalid_apk', 'APK 未通过签名校验（找不到签名证书）') }
        try {
          const set = await one('select cert_sha256 from app_update_settings where id = 1')
          const known = String(set && set.cert_sha256 || '')
          if (known && known !== certSha) { await cleanup(); return fail(400, 'cert_mismatch', 'APK 签名与本 App 现有签名不一致，无法覆盖安装（需用同一签名证书打包）') }
          if (!known) await query('update app_update_settings set cert_sha256 = $1, updated_at = now() where id = 1', [certSha])
        } catch { /* 设置表异常不阻断上传 */ }
        const ver = /^[0-9A-Za-z._-]{1,32}$/.test(String(fields.version || '').trim()) ? String(fields.version).trim() : 'app'
        const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const fileName = `niangu-${ver}-${ts}-${crypto.randomBytes(3).toString('hex')}.apk`
        const dest = path.join(dir, fileName)
        try { await fs.promises.rename(tmpPath, dest) } catch { await cleanup(); return fail(500, 'storage_error', '文件保存失败') }
        const sha256 = hash.digest('hex')
        const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim()
        const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        const downloadUrl = host ? `${proto}://${host}/downloads/${fileName}` : `/downloads/${fileName}`
        await logOp(req.admin.admin_id, req.admin.username, 'version_apk_upload', 'file:' + fileName, { version: ver, size, sha256 }, req)
        if (!settled) { settled = true; res.json({ ok: true, fileName, filename: fileName, downloadUrl, url: '/downloads/' + fileName, size, sha256, certSha256: certSha }) }
      })
    })
    bb.on('error', () => fail(400, 'bad_multipart', '上传解析失败'))
    bb.on('finish', () => { if (!fileSeen && !settled) fail(400, 'no_file', '没有收到 APK 文件') })
    req.pipe(bb)
  })

  // APK 公开下载（App 更新用；Range 断点续传由 sendFile 支持）
  app.get('/downloads/:file', (req, res) => {
    const file = String(req.params.file || '')
    if (!/^[0-9A-Za-z._-]+\.apk$/i.test(file) || file.includes('..')) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '文件不存在' } })
    const full = path.join(apkDownloadDir(), file)
    if (!full.startsWith(path.resolve(apkDownloadDir()) + path.sep)) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '文件不存在' } })
    // 第三十轮：下载统计（已登记版本才记；失败不影响下载）
    ;(async () => { try { const v = await one('select id, version from app_versions where download_url like $1 or apk_filename = $2 or file_name = $2 order by id desc limit 1', ['%/' + file, file]); if (v) { await query('insert into app_version_downloads (version_id, version) values ($1,$2)', [v.id, v.version]); await query('update app_versions set download_count = download_count + 1 where id = $1', [v.id]) } } catch { /* ignore */ } })()
    res.setHeader('Content-Type', 'application/vnd.android.package-archive')
    res.setHeader('Content-Disposition', `attachment; filename="${file}"`)
    res.sendFile(full, { acceptRanges: true }, (err) => {
      if (err && !res.headersSent) res.status(err.statusCode === 404 ? 404 : 500).json({ ok: false, error: { code: 'not_found', message: '文件不存在' } })
    })
  })

  // ---------- 反馈管理（第二十轮一期新增） ----------
  app.get('/api/admin/feedback', requireAdmin, requirePermission('feedback.read'), async (req, res) => {
    const { where, params } = buildFeedbackFilter(req.query || {})
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20)); const page = Math.max(1, Number(req.query.page) || 1); const offset = (page - 1) * limit
    const rows = await query(`select f.*, coalesce(p.nickname, u.username) as user_nickname, u.username as user_username from feedback f
      left join users u on u.id = f.user_id left join user_profiles p on p.user_id = f.user_id ${where} order by f.id desc limit $${params.length + 1} offset $${params.length + 2}`, [...params, limit, offset])
    const total = await one(`select count(*)::int as c from feedback f ${where}`, params)
    res.json({ ok: true, total: total.c, page, limit, pages: Math.max(1, Math.ceil(total.c / limit)), items: rows })
  })
  app.get('/api/admin/feedback/:id', requireAdmin, requirePermission('feedback.read'), async (req, res) => {
    const r = await one('select * from feedback where id = $1', [req.params.id]); if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '反馈不存在' } })
    res.json({ ok: true, item: r })
  })
  app.patch('/api/admin/feedback/:id', requireAdmin, requirePermission('feedback.manage'), async (req, res) => {
    const cur = await one('select * from feedback where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '反馈不存在' } })
    const b = req.body || {}
    const status = b.status !== undefined ? b.status : cur.status
    if (!['pending', 'processing', 'resolved'].includes(status)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '反馈状态不合法' } })
    const reply = b.reply !== undefined ? String(b.reply).slice(0, 1000) : cur.reply
    const r = await one(`update feedback set status=$1, reply=$2, replied_by = case when $3 then $4 else replied_by end, replied_at = case when $3 then now() else replied_at end, updated_at=now() where id=$5 returning *`,
      [status, reply, b.reply !== undefined, req.admin.admin_id, cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'feedback_update', 'feedback:' + cur.id, { status: r.status, replied: b.reply !== undefined }, req)
    res.json({ ok: true, item: r })
  })

  // ---------- 数据源管理（第二十三轮 v3 升级：api_url / source_type / category / sort_order / response_ms / last_error） ----------
  app.get('/api/admin/sources', requireAdmin, requirePermission('sources.read'), async (req, res) => {
    // 第二十四轮：按 source_type 过滤（听歌=music / 追剧=vod / 短剧=shortdrama / 小说=novel / 漫画=comic / 直播=live）
    const t = String(req.query.type || '').trim().toLowerCase()
    const items = t && ['vod', 'live', 'music', 'tvbox', 'novel', 'comic', 'shortdrama', 'anime', 'wallpaper'].includes(t)
      ? await query('select * from source_configs where source_type = $1 order by sort_order asc, id asc', [t])
      : await query('select * from source_configs order by sort_order asc, id asc')
    const inc = await one("select count(*)::int as n from source_configs where config_status = 'unsupported' or compat like '%仅TVBox%'")
    res.json({ ok: true, items, incompatibleCount: inc ? inc.n : 0 })
  })
  app.post('/api/admin/sources/cleanup-incompatible', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const rows = await query("delete from source_configs where config_status = 'unsupported' or compat like '%仅TVBox%' returning id")
    await logOp(req.admin.admin_id, req.admin.username, 'sources_cleanup_incompatible', 'sources', { deleted: rows.length }, req)
    res.json({ ok: true, deleted: rows.length })
  })
  app.post('/api/admin/sources', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const b = req.body || {}
    if (!String(b.name || '').trim()) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '数据源名称不能为空' } })
    const type = normSourceType(b.sourceType ?? b.source_type ?? 'vod')
    if (!type) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '来源类型只能是 vod / live / music / tvbox / novel / comic / shortdrama / anime / wallpaper' } })
    const url = String(b.apiUrl ?? b.api_url ?? '').trim()
    if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'api_url 必须是 http(s) 地址' } })
    const r = await one(`insert into source_configs (name, internal_key, config_status, parse_status, request_status, last_checked_at, error, compat, enabled, updated_by, api_url, source_type, category, sort_order, note)
      values ($1,$2,$3,$4,$5,now(),$6,$7,$8,$9,$10,$11,$12,$13,$14) returning *`,
      [String(b.name).trim(), b.internalKey || b.internal_key || '', b.configStatus || b.config_status || 'ok', b.parseStatus || b.parse_status || '', b.requestStatus || b.request_status || '', b.error || '', b.compat || '', !!b.enabled, req.admin.admin_id, url, type, String(b.category || '').slice(0, 60), Number.isFinite(Number(b.sortOrder ?? b.sort_order)) ? Number(b.sortOrder ?? b.sort_order) : 0, String(b.note || '').slice(0, 300)])
    await bumpSourceConfigVersion()
    await logOp(req.admin.admin_id, req.admin.username, 'source_create', 'source:' + r.id, { name: r.name, sourceType: r.source_type, apiUrl: r.api_url }, req)
    res.status(201).json({ ok: true, item: r })
  })
    app.patch('/api/admin/sources/:id', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const cur = await one('select * from source_configs where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '数据源不存在' } })
    const b = req.body || {}
    const type = b.sourceType !== undefined || b.source_type !== undefined ? normSourceType(b.sourceType ?? b.source_type) : cur.source_type
    if (!type) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '来源类型只能是 vod / live / music / tvbox / novel / comic / shortdrama / anime / wallpaper' } })
    const url = b.apiUrl !== undefined || b.api_url !== undefined ? String(b.apiUrl ?? b.api_url ?? '').trim() : (cur.api_url || '')
    if (url && !/^https?:\/\//i.test(url)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'api_url 必须是 http(s) 地址' } })
    const sortVal = b.sortOrder !== undefined || b.sort_order !== undefined ? Number(b.sortOrder ?? b.sort_order) : cur.sort_order
    const params = [b.name ?? cur.name, b.internalKey ?? b.internal_key ?? cur.internal_key, b.configStatus ?? cur.config_status, b.parseStatus ?? cur.parse_status, b.requestStatus ?? cur.request_status, b.error ?? cur.error, b.compat ?? cur.compat, b.enabled ?? cur.enabled, req.admin.admin_id, url, type, b.category !== undefined ? String(b.category).slice(0, 60) : cur.category, Number.isFinite(sortVal) ? sortVal : cur.sort_order, b.note !== undefined ? String(b.note || '').slice(0, 300) : (cur.note || ''), cur.id]
    const r = await one(`update source_configs set name=$1, internal_key=$2, config_status=$3, parse_status=$4, request_status=$5, error=$6, compat=$7, enabled=$8, last_checked_at=now(), updated_at=now(), updated_by=$9,
        api_url=$10, source_type=$11, category=$12, sort_order=$13, note=$14 where id=$15 returning *`, params)
await bumpSourceConfigVersion()
await logOp(req.admin.admin_id, req.admin.username, 'source_update', 'source:' + cur.id, { name: r.name, enabled: r.enabled, sourceType: r.source_type, apiUrl: r.api_url, sortOrder: r.sort_order }, req)
    res.json({ ok: true, item: r })
  })
  app.delete('/api/admin/sources/:id', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const cur = await one('select id, name from source_configs where id = $1', [req.params.id])
    if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '数据源不存在' } })
    await query('delete from source_configs where id = $1', [cur.id])
    await bumpSourceConfigVersion()
    await logOp(req.admin.admin_id, req.admin.username, 'source_delete', 'source:' + cur.id, { name: cur.name }, req); res.json({ ok: true })
  })

  // ---------- 一键测速（第二十三轮）POST /api/admin/sources/check-all ----------
  // 服务端逐个请求源：VOD 用 ?ac=list（5 秒超时）→ 更新 request_status / response_ms / last_checked_at。
  app.post('/api/admin/sources/check-all', requireAdmin, requirePermission('sources.manage'), async (_req, res) => {
    try {
      const rows = await query('select id, name, api_url, source_type, internal_key from source_configs order by sort_order asc, id asc')
      const results = []
      for (const r of rows) {
        const t0 = Date.now()
        let url = String(r.api_url || '').trim()
        if (!url) { results.push({ id: r.id, name: r.name, ok: false, status: 'no_url', responseMs: null, error: '未配置 api_url' }); continue }
        if (r.source_type === 'vod') { try { const u = new URL(url); u.searchParams.set('ac', 'list'); url = u.toString() } catch { /* keep */ } }
        const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 5000)
        let ok = false; let statusText = ''; let errText = ''
        try {
          const resp = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'manual', headers: { 'user-agent': 'niangu-source-check/1.0' } })
          statusText = String(resp.status)
          ok = resp.status >= 200 && resp.status < 400
          if (!ok) errText = 'HTTP ' + resp.status
          try { await resp.arrayBuffer() } catch { /* drain */ }
        } catch (e) {
          statusText = (e && e.name === 'AbortError') ? 'timeout' : 'error'
          errText = statusText === 'timeout' ? '请求超时（5 秒）' : ('请求失败：' + String((e && e.message) || e)).slice(0, 200)
        } finally { clearTimeout(timer) }
        const ms = Date.now() - t0
        await query('update source_configs set request_status=$1, response_ms=$2, last_checked_at=now(), last_error=$3, updated_at=now() where id=$4', [statusText || (ok ? '200' : 'error'), ms, errText, r.id])
        results.push({ id: r.id, name: r.name, ok, status: statusText, responseMs: ms, error: errText })
      }
      await logOp(_req.admin.admin_id, _req.admin.username, 'sources_check_all', 'sources', { count: results.length, ok: results.filter((x) => x.ok).length }, _req)
      res.json({ ok: true, total: results.length, okCount: results.filter((x) => x.ok).length, results })
    } catch (e) { res.status(500).json({ ok: false, error: { code: 'server_error', message: '测速失败：' + String((e && e.message) || e).slice(0, 120) } }) }
  })

  // ---------- TVBox 配置导入（第二十三轮 · 第二十四轮重构为共用逻辑 + 文件上传） ----------
  // 共用：parseTolerantJson 容错 JSON（注释/尾逗号/BOM）→ applyTvboxImport(cfg) 入库/统计。
  // 第二十四轮：新增 multipart 文件上传（POST /api/admin/sources/import-tvbox-file，busboy，限 5MB），
  // 解析逻辑与 URL 导入完全共用（服务器在洛杉矶连不上国内 DDNS 地址 → 用文件上传）。
  async function applyTvboxImport(cfg, meta = {}, req) {
    const sites = Array.isArray(cfg.sites) ? cfg.sites : []
    const lives = Array.isArray(cfg.lives) ? cfg.lives : []
    let added = 0, updated = 0, incompatible = 0, incompatibleUpdated = 0, skipped = 0
    async function upsertTvbox(src, countKind = 'normal') {
      const ex = await one('select id from source_configs where internal_key = $1', [src.internal_key])
      const reason = src.incompat_reason || ''
      if (ex) {
        await query(`update source_configs set name=$2, api_url=$3, source_type=$4, category=$5, enabled=$6, compat=$7, config_status=$8, incompat_reason=$9, updated_at=now() where id=$1`,
          [ex.id, src.name, src.api_url, src.source_type, src.category, src.enabled, src.compat, src.config_status, reason])
        // 第二十四轮口径修复：第二次导入 updated 应把不兼容 type3 的更新也计入（updated 总数 = 37），
        // 另用 incompatibleUpdated 单列说明（incompatible 仍是 33）。
        if (countKind === 'incompatible') { incompatibleUpdated++ } else { updated++ }
      } else {
        await query(`insert into source_configs (name, internal_key, api_url, source_type, category, enabled, compat, config_status, incompat_reason, parse_status, request_status, last_checked_at)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'','',now())`, [src.name, src.internal_key, src.api_url, src.source_type, src.category, src.enabled, src.compat, src.config_status, reason])
        if (countKind !== 'incompatible') added++
      }
    }
    for (const s of sites) {
      if (!s || typeof s !== 'object') { skipped++; continue }
      const key = String(s.key || s.id || '').trim() || ('site-' + sha1short(String(s.name || '') + '|' + String(s.api || '')))
      const name = String(s.name || key).slice(0, 120)
      const api = String(s.api || '').trim()
      const t = Number(s.type)
      if (t === 3) {
        incompatible++
        await upsertTvbox({ internal_key: 'tvbox:' + key, name, api_url: '', source_type: 'tvbox', category: String(sortedCats(s).join(',')).slice(0, 60), enabled: false, compat: '仅TVBox客户端（type3 爬虫，需 TVBox spider；本后台不执行 spider jar，不可用）', config_status: 'unsupported', incompat_reason: INCOMPAT_TYPE3_REASON }, 'incompatible')
        continue
      }
      if (t !== 0 && t !== 1) { skipped++; continue }
      if (!api) { skipped++; continue }
      await upsertTvbox({ internal_key: 'tvbox:' + key, name, api_url: api, source_type: 'tvbox', category: String(sortedCats(s).join(',')).slice(0, 60), enabled: true, compat: 'TVBox type' + t + ' · 可直接请求', config_status: 'ok' })
    }
    for (const l of lives) {
      if (!l || typeof l !== 'object') { skipped++; continue }
      const lname = String(l.name || 'TVBox lives').slice(0, 120)
      const lurl = String(l.url || '').trim()
      if (!lurl) { skipped++; continue }
      await upsertTvbox({ internal_key: 'tvbox-live:' + (String(l.key || '').trim() || sha1short(lname + '|' + lurl)), name: lname, api_url: lurl, source_type: 'live', category: 'live', enabled: true, compat: 'TVBox lives', config_status: 'ok' })
    }
    // 第二十四轮：updated 为总更新数（含 type3 不兼容更新），incompatibleUpdated 单列
    const updatedTotal = updated + incompatibleUpdated
    await logOp(req.admin.admin_id, req.admin.username, 'sources_import_tvbox', 'sources', { ...meta, sites: sites.length, lives: lives.length, added, updated: updatedTotal, incompatibleUpdated, incompatible, skipped }, req)
    return { ok: true, ...meta, total: sites.length + lives.length, sites: sites.length, type1: sites.filter((s) => Number(s && s.type) === 1 || Number(s && s.type) === 0).length, type3: sites.filter((s) => Number(s && s.type) === 3).length, lives: lives.length, added, updated: updatedTotal, incompatibleUpdated, incompatible, skipped }
  }

  // ---------- 第二十四轮 · 全分类源导入（音乐 API / 小说 / 漫画 / 短剧 接口 JSON） ----------
  // 统一入口：POST /api/admin/sources/import-category  { type, items: [{ name, apiUrl, category, sortOrder, enabled }] }
  // 也可传单个对象 { type, name, apiUrl }（有 name 就是单条）。同 internal_key 幂等更新。
  async function applyCategoryImport(body, meta = {}, req) {
    const raw = Array.isArray(body) ? body : (Array.isArray(body.items) ? body.items : (Array.isArray(body.sources) ? body.sources : [body]))
    const bodyType = normSourceType(body && body.type)
    let added = 0, updated = 0, skipped = 0
    for (const it of raw) {
      if (!it || typeof it !== 'object') { skipped++; continue }
      const type = normSourceType(it.type ?? it.sourceType ?? it.source_type ?? bodyType)
      const name = String(it.name || '').trim().slice(0, 120)
      const api = String(it.apiUrl ?? it.api_url ?? it.api ?? it.url ?? '').trim()
      if (!type || !name || !/^https?:\/\//i.test(api)) { skipped++; continue }
      const key = String(it.key || it.internalKey || it.internal_key || '').trim().slice(0, 120) || (type + ':' + sha1short(name + '|' + api))
      const ex = await one('select id from source_configs where internal_key = $1', [key])
      const cat = String(it.category || type).slice(0, 60)
      const so = Number(it.sortOrder ?? it.sort_order ?? 0) || 0
      const en = it.enabled === undefined ? true : !!it.enabled
      const compat = String(it.compat || (type === 'music' ? '音乐 API · 接口 JSON' : type === 'novel' ? '小说接口 JSON' : type === 'comic' ? '漫画接口 JSON' : type === 'shortdrama' ? '短剧接口 JSON' : '分类源接口 JSON')).slice(0, 120)
      if (ex) {
        await query(`update source_configs set name=$2, api_url=$3, source_type=$4, category=$5, sort_order=$6, enabled=$7, compat=$8, config_status='ok', updated_at=now() where id=$1`, [ex.id, name, api, type, cat, so, en, compat])
        updated++
      } else {
        await query(`insert into source_configs (name, internal_key, api_url, source_type, category, sort_order, enabled, compat, config_status, parse_status, request_status, last_checked_at) values ($1,$2,$3,$4,$5,$6,$7,$8,'ok','','',now())`, [name, key, api, type, cat, so, en, compat])
        added++
      }
    }
    await logOp(req.admin.admin_id, req.admin.username, 'sources_import_category', 'sources', { ...meta, type: bodyType || 'mixed', added, updated, skipped }, req)
    return { ok: true, ...meta, kind: 'category-json', type: bodyType || 'mixed', total: raw.length, added, updated, skipped }
  }
  app.post('/api/admin/sources/import-category', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    try {
      const b = req.body || {}
      const raw = Array.isArray(b) ? b : (Array.isArray(b.items) ? b.items : [b])
      if (!raw.length || (raw.length === 1 && !String(raw[0].name || '').trim())) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请提供分类源 JSON：{ type, items:[{ name, apiUrl }] }' } })
      res.json(await applyCategoryImport(b, { source: 'api' }, req))
    } catch (e) { res.status(500).json({ ok: false, error: { code: 'server_error', message: '分类源导入失败' } }) }
  })

  app.post('/api/admin/sources/import-tvbox', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const b = req.body || {}
    const cfgUrl = String(b.url || b.configUrl || '').trim()
    if (!/^https?:\/\//i.test(cfgUrl)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请输入 http(s) 的 TVBox 配置地址' } })
    let text = ''
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000)
      try {
        const r = await fetch(cfgUrl, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'niangu-tvbox-import/1.0' } })
        if (!r.ok) return res.status(400).json({ ok: false, error: { code: 'fetch_error', message: '拉取 TVBox 配置失败：HTTP ' + r.status } })
        text = await r.text()
      } finally { clearTimeout(timer) }
    } catch (e) { return res.status(400).json({ ok: false, error: { code: 'fetch_error', message: '拉取 TVBox 配置失败：' + String((e && e.message) || e).slice(0, 120) } }) }
    let cfg, encoding
    try { const d = parseConfigText(text); cfg = d.cfg; encoding = d.encoding } catch (e) { return res.status(400).json({ ok: false, error: { code: 'parse_error', message: 'TVBox 配置不是有效 JSON：' + String((e && e.message) || e).slice(0, 120) } }) }
    if (!cfg || typeof cfg !== 'object') return res.status(400).json({ ok: false, error: { code: 'parse_error', message: 'TVBox 配置格式不正确' } })
    res.json(await applyTvboxImport(cfg, { source: 'url', url: cfgUrl, encoding }, req))
  })

  // 第二十四轮：TVBox 配置文件上传（multipart/form-data，字段名 file；busboy；≤5MB）
  app.post('/api/admin/sources/import-tvbox-file', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    try {
      const ctype = String(req.headers['content-type'] || '')
      if (!ctype.toLowerCase().startsWith('multipart/form-data')) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请以 multipart/form-data 上传文件（字段名 file）' } })
      const result = await new Promise((resolve) => {
        let bb; try { bb = Busboy({ headers: req.headers, limits: { fileSize: 5 * 1024 * 1024, files: 1 } }) } catch { return resolve({ error: 'multipart 解析失败' }) }
        let fileData = ''; let filename = ''; let got = false; let tooLarge = false
        bb.on('file', (_name, stream, info) => {
          got = true; filename = String(info && info.filename || 'tvbox.json').slice(0, 120)
          const chunks = []
          stream.on('data', (d) => { chunks.push(d) })
          stream.on('limit', () => { tooLarge = true })
          stream.on('end', () => { try { fileData = Buffer.concat(chunks).toString('utf8') } catch { /* ignore */ } })
        })
        bb.on('error', () => resolve({ error: 'multipart 解析失败' }))
        bb.on('close', () => { if (!got) return resolve({ error: '没有查到上传文件（字段名 file）' }); if (tooLarge) return resolve({ error: '文件超过 5MB 上限' }); resolve({ text: fileData, filename }) })
        try { req.pipe(bb) } catch { resolve({ error: 'multipart 解析失败' }) }
      })
      if (result.error) return res.status(400).json({ ok: false, error: { code: 'upload_error', message: result.error } })
      // 第二十四轮：m3u/txt 直播列表（#EXTM3U 开头）→ 作为一条 live 源入库（名称取文件名）
      const head = result.text.slice(0, 200)
      if (/^\s*#EXTM3U/i.test(result.text) || /\.(m3u|m3u8|txt)$/i.test(result.filename || '')) {
        const nm = String(result.filename || 'm3u-live').replace(/\.[^.]+$/, '').slice(0, 60)
        const key = 'm3u:' + sha1short(nm + '|' + result.text.slice(0, 200))
        const ex = await one('select id from source_configs where internal_key = $1', [key])
        if (ex) await query(`update source_configs set name=$2, source_type='live', enabled=true, compat='m3u/txt 直播列表（文件上传）', config_status='ok', updated_at=now() where id=$1`, [ex.id, nm])
        else await query(`insert into source_configs (name, internal_key, source_type, category, enabled, compat, config_status, parse_status, request_status, last_checked_at) values ($1,$2,'live','live',true,'m3u/txt 直播列表（文件上传）','ok','','',now())`, [nm, key])
        await logOp(req.admin.admin_id, req.admin.username, 'sources_import_tvbox', 'sources', { source: 'file', filename: result.filename, kind: 'm3u-live' }, req)
        return res.json({ ok: true, source: 'file', filename: result.filename, kind: 'm3u-live', sites: 0, type1: 0, type3: 0, lives: 1, added: ex ? 0 : 1, updated: ex ? 1 : 0, incompatible: 0, incompatibleUpdated: 0, skipped: 0 })
      }
      let cfg, encoding
      try { const d = parseConfigText(result.text); cfg = d.cfg; encoding = d.encoding } catch (e) { return res.status(400).json({ ok: false, error: { code: 'parse_error', message: 'TVBox 配置不是有效 JSON：' + String((e && e.message) || e).slice(0, 120) } }) }
      if (!cfg || typeof cfg !== 'object') return res.status(400).json({ ok: false, error: { code: 'parse_error', message: 'TVBox 配置格式不正确' } })
      // 第二十四轮 · 全分类：音乐 API / 小说 / 漫画 接口 JSON（没有 TVBox 的 sites/lives 结构）→ 分类源导入
      if (!Array.isArray(cfg.sites) && !Array.isArray(cfg.lives)) return res.json(await applyCategoryImport(cfg, { source: 'file', filename: result.filename, encoding }, req))
      res.json(await applyTvboxImport(cfg, { source: 'file', filename: result.filename, encoding }, req))
    } catch (e) { res.status(500).json({ ok: false, error: { code: 'server_error', message: '文件导入失败' } }) }
  })

  // ---------- 服务器管理 ----------
  app.get('/api/admin/server', requireAdmin, requirePermission('server.read'), async (_req, res) => {
    const resInfo = await resourceInfo()
    let dbOk = false; let dbLatency = null
    try { const t0 = Date.now(); await query('select 1'); dbOk = true; dbLatency = Date.now() - t0 } catch { /* */ }
    const errors = await query(`select id, admin_name as "actor", action, target, detail, created_at from operation_logs where action like '%error%' or action = 'api_error' order by id desc limit 20`)
    let logs = []
    try { logs = fs.readdirSync(LOG_DIR).filter((f) => f.endsWith('.log')).slice(0, 10).map((f) => ({ name: f, size: fs.statSync(path.join(LOG_DIR, f)).size })) } catch { /* no logs */ }
    res.json({ ok: true, server: { uptime: Math.round(process.uptime()), node: process.version, platform: os.platform(), hostname: os.hostname(), cpu: resInfo.cpu, memory: resInfo.memory, disk: resInfo.disk }, api: { status: 'ok', pid: process.pid }, database: { status: dbOk ? 'ok' : 'error', latencyMs: dbLatency }, errors, logs })
  })

  app.get('/api/admin/logs', requireAdmin, requirePermission('logs.read'), async (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 50)
    res.json({ ok: true, items: await query('select * from operation_logs order by id desc limit ' + limit) })
  })

  // ---------- 运营数据 ----------
  app.get('/api/admin/stats', requireAdmin, requirePermission('stats.read'), async (_req, res) => {
    const [userTotal, userToday, favCount, histCount, apiToday] = await Promise.all([
      one('select count(*)::int c from users where deleted_at is null'), one("select count(*)::int c from users where deleted_at is null and created_at > now() - interval '1 day'"),
      one('select count(*)::int c from user_favorites where deleted = false'), one('select count(*)::int c from user_play_history where deleted = false'),
      one('select coalesce(sum(count),0)::int c from api_metrics where day = current_date'),
    ])
    const trend = await query(`select to_char(created_at::date, 'YYYY-MM-DD') d, count(*)::int c from users where created_at > now() - interval '14 days' group by 1 order by 1`)
    const registerByDay = await query(`select to_char(created_at::date,'YYYY-MM-DD') as day, count(*)::int as count from users group by 1 order by 1 limit 14`)
    const routeStats = await query(`select route, method, sum(count)::int as count from api_metrics where day > current_date - 7 group by 1,2 order by 3 desc limit 20`)
    res.json({ ok: true, users: { total: userTotal.c, today: userToday.c }, favorites: favCount.c, playHistory: histCount.c, apiRequestsToday: apiToday.c, registerByDay, routeStats })
  })

  // =====================================================================
  // 第二期（数据与智能调度）：看板 / 事件 / 数据源智能调度 / 推荐位（不含服务器监控）
  // =====================================================================

  // ---------- 数据运营看板 ----------
  // 活跃 = 当日有有效行为事件的去重用户（已登录按 user_id；匿名按 anon_id 匿名设备标识）
  const ACTIVE_EVENTS = `('app_open','user_register','user_login','music_play','video_play','short_drama_play','live_play','favorite_add')`
  app.get('/api/admin/dashboard', requireAdmin, requirePermission('stats.read'), async (_req, res) => {
    try {
      const [regToday, activeToday, playToday, regTotal] = await Promise.all([
        one(`select count(*)::int as c from users where created_at >= date_trunc('day', now())`),
        one(`select count(distinct coalesce('u:' || user_id::text, 'a:' || nullif(anon_id,''), 'e:' || id::text))::int as c from events where created_at >= date_trunc('day', now()) and event_type in ${ACTIVE_EVENTS}`),
        one(`select count(*)::int as c from events where created_at >= date_trunc('day', now()) and event_type in ('music_play','video_play','short_drama_play','live_play')`),
        one('select count(*)::int as c from users'),
      ])
      const trend = async (days, kind) => {
        const n = days - 1
        if (kind === 'register') return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, coalesce(count(u.id),0)::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join users u on u.created_at >= d::date and u.created_at < d::date + interval '1 day' group by d order by d`, [n])
        if (kind === 'active') return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, count(distinct coalesce('u:' || e.user_id::text, 'a:' || nullif(e.anon_id,''), 'e:' || e.id::text))::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join events e on e.created_at >= d::date and e.created_at < d::date + interval '1 day' and e.event_type in ${ACTIVE_EVENTS} group by d order by d`, [n])
        return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, count(e.id)::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join events e on e.created_at >= d::date and e.created_at < d::date + interval '1 day' and e.event_type in ('music_play','video_play','short_drama_play','live_play') group by d order by d`, [n])
      }
      const [register7, register30, active7, active30, play7, play30, modules7, modules30] = await Promise.all([
        trend(7, 'register'), trend(30, 'register'), trend(7, 'active'), trend(30, 'active'), trend(7, 'play'), trend(30, 'play'),
        query(`select event_type, module, count(*)::int as count from events where created_at >= date_trunc('day', now()) - interval '6 days' group by 1,2 order by 3 desc, 1 asc limit 30`),
        query(`select event_type, module, count(*)::int as count from events where created_at >= date_trunc('day', now()) - interval '29 days' group by 1,2 order by 3 desc, 1 asc limit 30`),
      ])
      res.json({
        ok: true,
        kpi: { todayRegister: regToday.c, todayActive: activeToday.c, todayPlay: playToday.c, totalRegister: regTotal.c },
        register7, register30, active7, active30, play7, play30, modules7, modules30,
      })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '看板数据加载失败' } }) }
  })

  // ---------- 第二十四轮：数据看板 stats（今日/昨日 + 7/30 天趋势） GET /api/admin/dashboard/stats ----------
  app.get('/api/admin/dashboard/stats', requireAdmin, requirePermission('stats.read'), async (_req, res) => {
    try {
      const [tReg, yReg, tAct, yAct, tPlay, yPlay, total] = await Promise.all([
        one(`select count(*)::int as c from users where created_at >= date_trunc('day', now())`),
        one(`select count(*)::int as c from users where created_at >= date_trunc('day', now()) - interval '1 day' and created_at < date_trunc('day', now())`),
        one(`select count(distinct coalesce('u:' || user_id::text, 'a:' || nullif(anon_id,''), 'e:' || id::text))::int as c from events where created_at >= date_trunc('day', now()) and event_type in ${ACTIVE_EVENTS}`),
        one(`select count(distinct coalesce('u:' || user_id::text, 'a:' || nullif(anon_id,''), 'e:' || id::text))::int as c from events where created_at >= date_trunc('day', now()) - interval '1 day' and created_at < date_trunc('day', now()) and event_type in ${ACTIVE_EVENTS}`),
        one(`select count(*)::int as c from events where created_at >= date_trunc('day', now()) and event_type in ('music_play','video_play','short_drama_play','live_play')`),
        one(`select count(*)::int as c from events where created_at >= date_trunc('day', now()) - interval '1 day' and created_at < date_trunc('day', now()) and event_type in ('music_play','video_play','short_drama_play','live_play')`),
        one(`select count(*)::int as c from users`),
      ])
      const trend = async (days, kind) => {
        const n = days - 1
        if (kind === 'register') return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, coalesce(count(u.id),0)::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join users u on u.created_at >= d::date and u.created_at < d::date + interval '1 day' group by d order by d`, [n])
        if (kind === 'active') return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, count(distinct coalesce('u:' || e.user_id::text, 'a:' || nullif(e.anon_id,''), 'e:' || e.id::text))::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join events e on e.created_at >= d::date and e.created_at < d::date + interval '1 day' and e.event_type in ${ACTIVE_EVENTS} group by d order by d`, [n])
        return query(`select to_char(d::date,'MM-DD') as day, to_char(d::date,'YYYY-MM-DD') as date, count(e.id)::int as count from generate_series(current_date - $1::int, current_date, interval '1 day') d left join events e on e.created_at >= d::date and e.created_at < d::date + interval '1 day' and e.event_type in ('music_play','video_play','short_drama_play','live_play') group by d order by d`, [n])
      }
      const [r7, r30, a7, a30, p7, p30] = await Promise.all([trend(7, 'register'), trend(30, 'register'), trend(7, 'active'), trend(30, 'active'), trend(7, 'play'), trend(30, 'play')])
      res.json({
        ok: true,
        today: { register: tReg.c, active: tAct.c, play: tPlay.c },
        yesterday: { register: yReg.c, active: yAct.c, play: yPlay.c },
        totals: { users: total.c },
        trends: { register7: r7, register30: r30, active7: a7, active30: a30, play7: p7, play30: p30 },
        generatedAt: new Date().toISOString(),
      })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '数据看板统计加载失败' } }) }
  })

  // 最近事件（不含密码/令牌等敏感字段；props 入库前已过滤）
  app.get('/api/admin/events', requireAdmin, requirePermission('stats.read'), async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50))
    const type = String(req.query.type || '')
    const base = `select e.id, e.user_id, e.event_type, e.module, e.device_type, e.props, e.created_at, coalesce(p.nickname, u.username) as user_name from events e left join users u on u.id = e.user_id left join user_profiles p on p.user_id = e.user_id`
    const rows = type
      ? await query(base + ` where e.event_type = $1 order by e.id desc limit $2`, [type, limit])
      : await query(base + ` order by e.id desc limit $1`, [limit])
    res.json({ ok: true, items: rows })
  })

  // ---------- 数据源智能调度 ----------
  app.get('/api/admin/sources/health', requireAdmin, requirePermission('sources.read'), async (_req, res) => {
    const rows = await query(`select c.id, c.name, c.internal_key, c.enabled, c.config_status, c.parse_status, c.request_status, c.compat, c.error, c.last_checked_at,
        coalesce(h.health,'unknown') as health, h.last_ok_at, h.last_fail_at, h.last_latency_ms, coalesce(h.consecutive_failures,0) as consecutive_failures,
        coalesce(h.consecutive_successes,0) as consecutive_successes, coalesce(h.auto_disabled,false) as auto_disabled, h.auto_disabled_at, h.auto_reason,
        coalesce(h.manual_disabled,false) as manual_disabled, h.manual_disabled_at,
        c.source_type, c.api_url, c.category, c.sort_order, c.note,
        c.conn_status, c.conn_ms, c.conn_checked_at, c.conn_error,
        c.content_status, c.content_count, c.content_checked_at, c.content_error,
        c.play_status, c.play_checked_at, c.play_error, c.play_sample,
        c.use_status, c.use_checked_at, c.use_error, c.use_sample
      from source_configs c left join source_health h on h.source_id = c.id order by c.sort_order asc, c.id asc`)
    const s = await getDispatchSettings()
    const configVersion = await getSourceConfigVersion()
    res.json({ ok: true, settings: s, items: rows, running: false, configVersion })
  })
  // ---------- 第三十一轮 · 云端来源管理（三阶段检测 / 批量 / 恢复记录 / 配置版本） ----------
  // 批量检测：对所有选中 id 串行跑三阶段检测（复用 checkSourceById）；返回每个源结果
  app.post('/api/admin/sources/batch-check', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    try {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean).slice(0, 200) : null
      const r = await runDispatchOnce({ force: false, sourceIds: ids, trigger: 'manual' })
      await logOp(req.admin.admin_id, req.admin.username, 'sources_batch_check', 'sources', { ids: ids || 'all', checked: r.checked ?? 0 }, req)
      res.json({ ok: true, ...r })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '批量检测失败' } }) }
  })
  // 批量启用 / 停用（管理员手动操作 → manual_disabled 语义，手动停用的源永远不会被自动恢复）
  app.post('/api/admin/sources/batch', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const action = String(req.body?.action || '')
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean).slice(0, 500) : []
    if (!['enable', 'disable'].includes(action)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'action 只能是 enable / disable' } })
    if (!ids.length) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: 'ids 不能为空' } })
    let n = 0
    for (const id of ids) {
      const cur = await one('select * from source_configs where id = $1', [id]); if (!cur) continue
      if (action === 'enable') {
        await query('update source_configs set enabled = true, updated_at = now(), updated_by = $2 where id = $1', [id, req.admin.admin_id])
        await query(`insert into source_health (source_id, manual_disabled, manual_disabled_by, auto_disabled, auto_disabled_at, auto_reason, health, consecutive_failures, updated_at)
          values ($1, false, null, false, null, '', 'unknown', 0, now())
          on conflict (source_id) do update set manual_disabled = false, manual_disabled_by = null, auto_disabled = false, auto_disabled_at = null, auto_reason = '', health = 'unknown', consecutive_failures = 0, consecutive_successes = 0, updated_at = now()`, [id])
        await query('insert into source_dispatch_logs (source_id, source_name, action, detail) values ($1,$2,$3,$4::jsonb)', [id, cur.name, 'manual_enable', JSON.stringify({ by: req.admin.username, batch: true })])
      } else {
        await query('update source_configs set enabled = false, updated_at = now(), updated_by = $2 where id = $1', [id, req.admin.admin_id])
        await query(`insert into source_health (source_id, manual_disabled, manual_disabled_at, manual_disabled_by, auto_disabled, auto_disabled_at, health, updated_at) values ($1, true, now(), $2, false, null, 'unhealthy', now())
          on conflict (source_id) do update set manual_disabled = true, manual_disabled_at = now(), manual_disabled_by = $2, auto_disabled = false, auto_disabled_at = null, health = 'unhealthy', updated_at = now()`, [id, req.admin.admin_id])
        await query('insert into source_dispatch_logs (source_id, source_name, action, detail) values ($1,$2,$3,$4::jsonb)', [id, cur.name, 'manual_disable', JSON.stringify({ by: req.admin.username, batch: true })])
      }
      n++
    }
    await bumpSourceConfigVersion()
    await logOp(req.admin.admin_id, req.admin.username, 'sources_batch_' + action, 'sources', { ids, count: n }, req)
    res.json({ ok: true, updated: n })
  })
  // 来源失败 / 恢复记录（第三十一轮）
  app.get('/api/admin/sources/recovery-events', requireAdmin, requirePermission('sources.read'), async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50))
    const sid = Number(req.query.sourceId) || 0
    const rows = sid
      ? await query('select * from source_recovery_events where source_id = $1 order by id desc limit $2', [sid, limit])
      : await query('select * from source_recovery_events order by id desc limit $1', [limit])
    res.json({ ok: true, items: rows })
  })
  // 单个来源最近的三阶段检测历史（第三十一轮）
  app.get('/api/admin/sources/:id/check-history', requireAdmin, requirePermission('sources.read'), async (req, res) => {
    const rows = await query('select * from source_check_history where source_id = $1 order by id desc limit 30', [Number(req.params.id)])
    res.json({ ok: true, items: rows })
  })
  // 配置版本号（第三十一轮）
  app.get('/api/admin/sources/config-version', requireAdmin, requirePermission('sources.read'), async (_req, res) => {
    res.json({ ok: true, configVersion: await getSourceConfigVersion() })
  })
  app.get('/api/admin/sources/dispatch/settings', requireAdmin, requirePermission('sources.read'), async (_req, res) => { res.json({ ok: true, settings: await getDispatchSettings() }) })
  app.put('/api/admin/sources/dispatch/settings', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const b = req.body || {}
    const clampInt = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d }
    const cur = await getDispatchSettings()
    const r = await one(`update dispatch_settings set enabled = $1, interval_seconds = $2, timeout_ms = $3, fail_threshold = $4, recover_threshold = $5, max_concurrency = $6, updated_at = now() where id = 1 returning *`,
      [b.enabled !== undefined ? !!b.enabled : cur.enabled, clampInt(b.intervalSeconds ?? cur.interval_seconds, 30, 86400, cur.interval_seconds), clampInt(b.timeoutMs ?? cur.timeout_ms, 1000, 15000, cur.timeout_ms), clampInt(b.failThreshold ?? cur.fail_threshold, 1, 20, cur.fail_threshold), clampInt(b.recoverThreshold ?? cur.recover_threshold, 1, 20, cur.recover_threshold), clampInt(b.maxConcurrency ?? cur.max_concurrency, 1, 5, cur.max_concurrency)])
    await logOp(req.admin.admin_id, req.admin.username, 'dispatch_settings_update', 'dispatch:1', r, req)
    res.json({ ok: true, settings: r })
  })
  app.post('/api/admin/sources/dispatch/run', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const ids = Array.isArray(req.body?.sourceIds) ? req.body.sourceIds.map(Number).filter(Boolean) : null
    const r = await runDispatchOnce({ force: false, sourceIds: ids })
    await logOp(req.admin.admin_id, req.admin.username, 'dispatch_run', 'sources', { checked: r.checked ?? 0, skipped: !!r.skipped }, req)
    res.json({ ok: true, ...r })
  })
  app.post('/api/admin/sources/:id/check', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const r = await checkSourceById(Number(req.params.id))
    if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '数据源不存在' } })
    res.json({ ok: true, result: r })
  })
  // 人工启用 / 禁用（人工禁用优先级最高：manual_disabled=true 后自动调度不会恢复它）
  app.post('/api/admin/sources/:id/enable', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const cur = await one('select * from source_configs where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '数据源不存在' } })
    await query('update source_configs set enabled = true, updated_at = now(), updated_by = $2 where id = $1', [cur.id, req.admin.admin_id])
    await query(`insert into source_health (source_id, manual_disabled, manual_disabled_by, auto_disabled, auto_disabled_at, auto_reason, health, consecutive_failures, updated_at)
      values ($1, false, null, false, null, '', 'unknown', 0, now())
      on conflict (source_id) do update set manual_disabled = false, manual_disabled_by = null, auto_disabled = false, auto_disabled_at = null, auto_reason = '', health = 'unknown', consecutive_failures = 0, consecutive_successes = 0, updated_at = now()`, [cur.id])
    await query('insert into source_dispatch_logs (source_id, source_name, action, detail) values ($1,$2,$3,$4::jsonb)', [cur.id, cur.name, 'manual_enable', JSON.stringify({ by: req.admin.username })])
    await bumpSourceConfigVersion()
    await logOp(req.admin.admin_id, req.admin.username, 'source_enable', 'source:' + cur.id, { name: cur.name }, req)
    res.json({ ok: true })
  })
  app.post('/api/admin/sources/:id/disable', requireAdmin, requirePermission('sources.manage'), async (req, res) => {
    const cur = await one('select * from source_configs where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '数据源不存在' } })
    const reason = String(req.body?.reason || '').slice(0, 200)
    await query('update source_configs set enabled = false, updated_at = now(), updated_by = $2 where id = $1', [cur.id, req.admin.admin_id])
    await query(`insert into source_health (source_id, manual_disabled, manual_disabled_at, manual_disabled_by, auto_disabled, auto_disabled_at, health, updated_at) values ($1, true, now(), $2, false, null, 'unhealthy', now())
      on conflict (source_id) do update set manual_disabled = true, manual_disabled_at = now(), manual_disabled_by = $2, auto_disabled = false, auto_disabled_at = null, health = 'unhealthy', updated_at = now()`, [cur.id, req.admin.admin_id])
    await query('insert into source_dispatch_logs (source_id, source_name, action, detail) values ($1,$2,$3,$4::jsonb)', [cur.id, cur.name, 'manual_disable', JSON.stringify({ by: req.admin.username, reason })])
    await bumpSourceConfigVersion()
    await logOp(req.admin.admin_id, req.admin.username, 'source_disable', 'source:' + cur.id, { name: cur.name, reason }, req)
    res.json({ ok: true })
  })
  app.get('/api/admin/sources/dispatch/logs', requireAdmin, requirePermission('sources.read'), async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50))
    const action = String(req.query.action || '')
    const rows = action
      ? await query('select * from source_dispatch_logs where action = $1 order by id desc limit $2', [action, limit])
      : await query('select * from source_dispatch_logs order by id desc limit $1', [limit])
    res.json({ ok: true, items: rows })
  })
  // ---------- 第二十五轮：源代理统计 GET /api/admin/sources/proxy/stats ----------
  app.get('/api/admin/sources/proxy/stats', requireAdmin, requirePermission('sources.read'), async (_req, res) => {
    try {
      const stats = getProxyStats()
      const recent = await query("select id, host, path_query, status, ms, cached, created_at from source_proxy_log order by id desc limit 20")
      res.json({ ok: true, stats, recent })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '代理统计读取失败' } }) }
  })

  // ---------- 第二十四轮：调度状态（scheduler state + 最近运行） ----------
  app.get('/api/admin/sources/dispatch/status', requireAdmin, requirePermission('sources.read'), async (_req, res) => {
    try {
      const st = await getSchedulerStatusForAdmin()
      const runs = await query('select id, trigger, started_at, finished_at, duration_ms, checked, ok_count, fail_count from dispatch_runs order by id desc limit 20')
      res.json({ ok: true, scheduler: st, runs })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '调度状态读取失败' } }) }
  })
  // 修复：/sources/:id 的路由会吞掉 /sources/health 等（Express 注册顺序：以上具体路径先于参数路由；下面原有 PATCH/DELETE 只匹配 PATCH/DELETE）

  // ---------- 首页推荐位管理 ----------
  const REC_SLOTS = ['banner', 'hot']
  const REC_TARGET_TYPES = ['', 'route', 'drama', 'shortplay', 'music', 'tv', 'live']
  const APP_ROUTES = new Set(['/media/music', '/media/drama', '/media/tv', '/shortplay', '/category', '/feedback', '/announcements', '/notifications', '/favorites', '/profile', '/drama/sources', '/music/sources'])
  // 跳转目标有效性：route 必须是 App 内真实存在且未被维护锁定的页；music 需为真实音乐 ID（数字或 audius: 前缀）；其余内容类型必须是真实 ID 且可拼出合法详情/播放路由；或提供有效 HTTPS 播放/详情 URL
  // App 真实路由：/drama/detail/:id、/drama/watch/:id、/shortplay/detail/:id、/tv/watch/:id、/music/player?song=:id（music 目标按参数跳转）
  function isValidContentTarget(type, id, url) {
    const safeId = /^[A-Za-z0-9_.:-]{1,80}$/.test(id)
    if (url) { try { const u = new URL(url); if (u.protocol !== 'https:' && u.protocol !== 'http:') return '跳转地址协议不合法' } catch { return '跳转地址格式不正确' } }
    if (type === 'music') return safeId || timeIsValid(url) ? null : '音乐内容 ID 不合法'
    if (!safeId) return '内容 ID 格式不合法（仅允许字母、数字、_ . : -）'
    return null
  }
  function timeIsValid(v) { if (!v) return false; try { const u = new URL(v); return u.protocol === 'https:' } catch { return false } }
  function validateRecommendation(b, cur = {}) {
    const slot = b.slot !== undefined ? b.slot : (cur.slot || 'banner')
    if (!REC_SLOTS.includes(slot)) return '推荐位类型不合法（banner / hot）'
    const title = b.title !== undefined ? String(b.title).trim() : cur.title
    if (!title || title.length > 60) return '标题必填且不超过 60 字'
    const cover = b.cover !== undefined ? String(b.cover).trim() : (cur.cover || '')
    if (cover && !/^(\/|https:\/\/)/.test(cover)) return '封面必须是 / 开头的站内路径或 HTTPS 地址'
    const targetType = b.targetType !== undefined ? String(b.targetType) : (cur.target_type || '')
    if (!REC_TARGET_TYPES.includes(targetType)) return '跳转目标类型不合法'
    const targetId = b.targetId !== undefined ? String(b.targetId).trim() : (cur.target_id || '')
    const targetUrl = b.targetUrl !== undefined ? String(b.targetUrl).trim() : (cur.target_url || '')
    // 目标有效性校验：必须是真实有效目标
    if (targetType === 'route') { if (!APP_ROUTES.has(targetUrl)) return '站内路由目标无效（允许：' + [...APP_ROUTES].join('、') + '）' }
    else if (targetType === 'drama' || targetType === 'shortplay' || targetType === 'tv' || targetType === 'live' || targetType === 'music') {
      if (!targetId && !targetUrl) return '缺少内容 ID'
      const e2 = isValidContentTarget(targetType, targetId || '', targetUrl || ''); if (e2) return e2
    } else return '必须设置有效的跳转目标'
    if (targetId.length > 120) return '内容 ID 过长'
    const startAt = b.startAt !== undefined ? parseTimeOrNull(b.startAt) : (cur.start_at || null)
    const endAt = b.endAt !== undefined ? parseTimeOrNull(b.endAt) : (cur.end_at || null)
    if (b.startAt && !startAt) return '开始时间格式不正确'
    if (b.endAt && !endAt) return '结束时间格式不正确'
    if (startAt && endAt && new Date(endAt) <= new Date(startAt)) return '结束时间必须晚于开始时间'
    return null
  }
  app.get('/api/admin/recommendations', requireAdmin, requirePermission('recommendations.read'), async (_req, res) => {
    res.json({ ok: true, items: await query('select * from recommendations order by slot, sort_order asc, id asc') })
  })
  app.post('/api/admin/recommendations', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const b = req.body || {}
    const err = validateRecommendation(b)
    if (err) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: err } })
    const r = await one(`insert into recommendations (slot, title, subtitle, cover, target_type, target_id, target_url, category, sort_order, enabled, start_at, end_at, created_by, updated_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) returning *`,
      [b.slot || 'banner', String(b.title).trim(), String(b.subtitle || '').slice(0, 120), String(b.cover || '').trim(), b.targetType, String(b.targetId || '').trim(), String(b.targetUrl || '').trim(), String(b.category || '').slice(0, 30), Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : 0, b.enabled !== false, parseTimeOrNull(b.startAt), parseTimeOrNull(b.endAt), req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_create', 'recommendation:' + r.id, { slot: r.slot, title: r.title }, req)
    res.status(201).json({ ok: true, item: r })
  })
  app.patch('/api/admin/recommendations/:id', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const cur = await one('select * from recommendations where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '推荐不存在' } })
    const b = req.body || {}
    const err = validateRecommendation(b, cur)
    if (err) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: err } })
    const r = await one(`update recommendations set slot=$1, title=$2, subtitle=$3, cover=$4, target_type=$5, target_id=$6, target_url=$7, category=$8, sort_order=$9, enabled=$10, start_at=$11, end_at=$12, updated_at=now(), updated_by=$13 where id=$14 returning *`,
      [b.slot ?? cur.slot, b.title !== undefined ? String(b.title).trim() : cur.title, b.subtitle !== undefined ? String(b.subtitle).slice(0, 120) : cur.subtitle, b.cover !== undefined ? String(b.cover).trim() : cur.cover, b.targetType ?? cur.target_type, b.targetId !== undefined ? String(b.targetId).trim() : cur.target_id, b.targetUrl !== undefined ? String(b.targetUrl).trim() : cur.target_url, b.category !== undefined ? String(b.category).slice(0, 30) : cur.category, b.sortOrder !== undefined ? Number(b.sortOrder) || 0 : cur.sort_order, b.enabled !== undefined ? !!b.enabled : cur.enabled, b.startAt !== undefined ? parseTimeOrNull(b.startAt) : cur.start_at, b.endAt !== undefined ? parseTimeOrNull(b.endAt) : cur.end_at, req.admin.admin_id, cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_update', 'recommendation:' + cur.id, { slot: r.slot, title: r.title, enabled: r.enabled }, req)
    res.json({ ok: true, item: r })
  })
  // 上下线（发布/下线）快捷操作：发布前再次校验目标有效性
  app.post('/api/admin/recommendations/:id/publish', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const cur = await one('select * from recommendations where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '推荐不存在' } })
    const err = validateRecommendation({}, cur); if (err) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: err } })
    const r = await one('update recommendations set enabled = true, updated_at = now(), updated_by = $2 where id = $1 returning *', [cur.id, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_publish', 'recommendation:' + cur.id, { title: r.title }, req)
    res.json({ ok: true, item: r })
  })
  app.post('/api/admin/recommendations/:id/unpublish', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const cur = await one('select id, title from recommendations where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '推荐不存在' } })
    const r = await one('update recommendations set enabled = false, updated_at = now(), updated_by = $2 where id = $1 returning *', [cur.id, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_unpublish', 'recommendation:' + cur.id, { title: cur.title }, req)
    res.json({ ok: true, item: r })
  })
  // 批量保存排序：{ slot, ids: [按新顺序的 id] }
  app.post('/api/admin/recommendations/reorder', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const slot = String(req.body?.slot || ''); const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : []
    if (!REC_SLOTS.includes(slot) || !ids.length) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '排序参数不合法' } })
    for (let i = 0; i < ids.length; i++) await query('update recommendations set sort_order = $3, updated_at = now(), updated_by = $4 where id = $1 and slot = $2', [ids[i], slot, (i + 1) * 10, req.admin.admin_id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_reorder', 'slot:' + slot, { ids }, req)
    res.json({ ok: true, items: await query('select * from recommendations where slot = $1 order by sort_order asc, id asc', [slot]) })
  })
  app.delete('/api/admin/recommendations/:id', requireAdmin, requirePermission('recommendations.manage'), async (req, res) => {
    const cur = await one('select id, title from recommendations where id = $1', [req.params.id]); if (!cur) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '推荐不存在' } })
    await query('delete from recommendations where id = $1', [cur.id])
    await logOp(req.admin.admin_id, req.admin.username, 'recommendation_delete', 'recommendation:' + cur.id, { title: cur.title }, req)
    res.json({ ok: true })
  })

  app.use((err, _req, res, _next) => res.status(500).json({ ok: false, error: { code: 'server_error', message: '服务器内部错误' } }))
  return app
}

async function logOp(adminId, adminName, action, target, detail, req) {
  try { await query('insert into operation_logs (admin_id, admin_name, action, target, detail, ip) values ($1,$2,$3,$4,$5,$6)', [adminId, adminName, action, target, JSON.stringify(detail || {}), clientIp(req)]) } catch { /* ignore */ }
}

// ---------- 资源配额（cgroup，避免把宿主机总量当成沙盒配额） ----------
export function parseCpuMax(text) {
  const [quota, period] = String(text || '').trim().split(/\s+/)
  if (!quota || quota === 'max') return null
  const q = Number(quota); const p = Number(period) || 100000
  return q > 0 && p > 0 ? Math.round((q / p) * 100) / 100 : null
}
export function parseMemoryMax(text) {
  const v = String(text || '').trim()
  if (!v || v === 'max') return null
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}
async function readTextSafe(file) { try { return await fs.promises.readFile(file, 'utf8') } catch { return null } }
async function dirSize(dir) {
  let total = 0
  let entries
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return 0 }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    try {
      if (e.isDirectory()) total += await dirSize(full)
      else if (e.isFile()) total += (await fs.promises.stat(full)).size
    } catch { /* 忽略无权限/已删除文件 */ }
  }
  return total
}
export async function resourceInfo() {
  const cg = process.env.CGROUP_DIR || '/sys/fs/cgroup'
  const memMax = parseMemoryMax(await readTextSafe(path.join(cg, 'memory.max')))
  const memCurrentRaw = await readTextSafe(path.join(cg, 'memory.current'))
  const memCurrent = memCurrentRaw != null && Number.isFinite(Number(memCurrentRaw)) ? Number(memCurrentRaw) : null
  const cpuQuota = parseCpuMax(await readTextSafe(path.join(cg, 'cpu.max')))
  const rss = process.memoryUsage().rss
  const inSandbox = memMax != null
  // 内存：沙盒内用 cgroup 配额/已用；无 cgroup（本地开发）才回退宿主总量
  const memTotal = Number(process.env.MEMORY_QUOTA_BYTES) || memMax || os.totalmem()
  const memUsed = inSandbox && memCurrent != null ? memCurrent : rss
  const memory = { total: memTotal, used: memUsed, free: Math.max(0, memTotal - memUsed), processUsed: rss, percent: memTotal ? Math.round((memUsed / memTotal) * 1000) / 10 : 0, source: inSandbox ? 'cgroup' : 'host' }
  const cpu = { count: Number(process.env.CPU_QUOTA_CORES) || cpuQuota || os.availableParallelism?.() || os.cpus().length || 1, quotaCores: Number(process.env.CPU_QUOTA_CORES) || cpuQuota || os.availableParallelism?.() || os.cpus().length || 1, load: os.loadavg(), source: cpuQuota ? 'cgroup' : 'host' }
  // 磁盘：沙盒 df/statfs 显示宿主总量，必须用配额做分母；已用统计应用目录实际占用
  let disk = null
  const diskQuota = Number(process.env.DISK_QUOTA_BYTES) || (inSandbox ? 15 * 1024 * 1024 * 1024 : 0)
  if (diskQuota > 0) {
    const dirs = (process.env.DISK_USAGE_DIRS || '/srv,/root,/opt,/var/backups/niangu').split(',').map((d) => d.trim()).filter(Boolean)
    let used = 0
    for (const d of dirs) used += await dirSize(d)
    disk = { total: diskQuota, used, free: Math.max(0, diskQuota - used), percent: Math.round((used / diskQuota) * 1000) / 10, scope: 'app-dirs', dirs }
  } else {
    try { const s = await fs.promises.statfs(process.env.DISK_PATH || path.resolve('.')); const total = s.bsize * s.blocks; const free = s.bsize * s.bavail; disk = { total, free, used: total - free, percent: total ? Math.round(((total - free) / total) * 1000) / 10 : 0, scope: 'host' } } catch { disk = null }
  }
  return { cpu, memory, disk }
}

export async function seedAdmin() {
  const role = await one("select * from admin_roles where name = 'super_admin'")
  if (!role) await query("insert into admin_roles (name, permissions) values ('super_admin', '[\"*\"]'::jsonb), ('operator', '[\"users.read\",\"announcements.read\",\"announcements.manage\",\"maintenance.read\",\"maintenance.manage\",\"stats.read\",\"server.read\"]'::jsonb), ('viewer', '[\"users.read\",\"announcements.read\",\"maintenance.read\",\"stats.read\",\"server.read\"]'::jsonb)")
  const adminCount = await one('select count(*)::int c from admin_users')
  if (adminCount.c === 0) {
    const pw = process.env.ADMIN_INITIAL_PASSWORD || 'Admin@2026#Init'
    const { hash, salt } = hashPassword(pw)
    const r = await one('select id from admin_roles where name = $1', ['super_admin'])
    await query("insert into admin_users (username, password_hash, password_salt, role_id, display_name, status) values ($1,$2,$3,$4,$5,'active')", ['admin', hash, salt, r.id, '超级管理员'])
  }
}

/** 初始数据源记录（只后台可见；不是用户界面数据） */
export async function seedSourceConfigs() {
  const c = await one('select count(*)::int as c from source_configs')
  if (c.c > 0) return
  // 第二十三轮：种子源带真实 api_url（取自前端代码 src/data/vod/sources.ts / tvlive.ts / audius.ts）+ source_type + sort_order
  const SOURCES = [
    ['光速资源', 'guangsu', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类', 'https://api.guangsuapi.com/api.php/provide/vod/', 'vod', 10],
    ['火狐资源', 'hhzy', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类', 'https://hhzyapi.com/api.php/provide/vod/', 'vod', 20],
    ['虎牙采集', 'huya', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类', 'https://www.huyaapi.com/api.php/provide/vod/', 'vod', 30],
    ['DD资源', 'dd', 'vod-api', 'ok', 'parsed', '200', '标准 VOD 接口 · 4 大类', 'https://dd.jzcbed.xyz/api.php/provide/vod/', 'vod', 40],
    ['欧歌直播源', 'ouge-lives', 'live', 'ok', 'parsed', '200', '413 频道 · 870 线路 · 34 分类', 'https://play.iptv365.org/欧歌/lives/an装🅱na.txt', 'live', 50],
    ['Audius 公开音乐', 'audius', 'music', 'ok', 'parsed', '200', '公开 API · 完整曲目流', 'https://api.audius.co/v1', 'music', 60],
  ]
  for (const [name, key, kind, cs, ps, rs, compat, apiUrl, sourceType, sortOrder] of SOURCES) {
    await query(`insert into source_configs (name, internal_key, config_status, parse_status, request_status, last_checked_at, compat, enabled, api_url, source_type, sort_order) values ($1,$2,$3,$4,$5,now(),$6,true,$7,$8,$9)`, [name, key, cs, ps, rs, compat, apiUrl, sourceType, sortOrder])
  }
}

/* ---------- 第二十三轮 · 数据源升级辅助函数 ---------- */
function normSourceType(v) { const t = String(v || '').trim().toLowerCase(); return ['vod', 'live', 'music', 'tvbox', 'novel', 'comic', 'shortdrama', 'anime', 'wallpaper'].includes(t) ? t : '' }
function sha1short(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 10) }
function sortedCats(site) { try { if (Array.isArray(site.categories)) return site.categories.slice(0, 5); if (typeof site.categories === 'string') return site.categories.split(/[,，]/).slice(0, 5); } catch {} return [] }
/** 容错 JSON：去掉 // 与 /* 注释、尾逗号（TVBox 配置常带注释/尾逗号） */
function parseTolerantJson(text) {
  let t = String(text || '').replace(/^\uFEFF/, '')
  // 去掉字符串外的注释
  let out = ''; let inStr = false; let esc = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i], n = t[i + 1]
    if (inStr) { out += c; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue }
    if (c === '"') { inStr = true; out += c; continue }
    if (c === '/' && n === '/') { while (i < t.length && t[i] !== '\n') i++; out += '\n'; continue }
    if (c === '/' && n === '*') { i += 2; while (i < t.length && !(t[i] === '*' && t[i + 1] === '/')) i++; i++; continue }
    out += c
  }
  out = out.replace(/,\s*([}\]])/g, '$1')
  return JSON.parse(out)
}

/**
 * TVBox/CatVod 2423 加密配置解密（FongMi Decoder.cbc 同算法）：
 * 整文件是 hex 串，开头 2423 = "$#"；hex 解码后 "$#<key>#$<密文 hex><iv>"，
 * key 在 $# 与 #$ 之间（转小写），iv 是末尾 13 字符（26 个 hex），
 * key/iv 不足 16 位用字符 '0' 右填充截断到 16，AES-128-CBC/PKCS5Padding。
 * 兼容变体：iv 16 字符（32 个 hex）时标准解法失败再试。
 */
export function decryptTvbox2423(text) {
  const t = String(text || '').replace(/\s+/g, '')
  if (!/^2423[0-9a-fA-F]+$/.test(t) || t.length % 2) throw new Error('2423 加密配置格式不正确')
  const headerEnd = t.indexOf('2324', 4)
  if (headerEnd < 0) throw new Error('2423 加密配置缺少 #$ 分隔')
  const header = Buffer.from(t.slice(0, headerEnd + 4), 'hex').toString('utf8').toLowerCase()
  const keyRaw = header.slice(header.indexOf('$#') + 2, header.indexOf('#$'))
  if (!keyRaw) throw new Error('2423 加密配置缺少 key')
  const padEnd = (v) => (v + '0'.repeat(16)).slice(0, 16)
  const tryDecrypt = (ivHexLen) => {
    const ivRaw = Buffer.from(t.slice(-ivHexLen), 'hex').toString('utf8').toLowerCase()
    const enc = Buffer.from(t.slice(headerEnd + 4, t.length - ivHexLen), 'hex')
    const decipher = crypto.createDecipheriv('aes-128-cbc', Buffer.from(padEnd(keyRaw), 'utf8'), Buffer.from(padEnd(ivRaw), 'utf8'))
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
  }
  try { return tryDecrypt(26) } catch (e1) {
    try { return tryDecrypt(32) } catch { throw new Error('2423 加密配置解密失败：' + String((e1 && e1.message) || e1).slice(0, 80)) }
  }
}
/** TVBox 配置统一解析：2423 加密壳先解密，** Base64 壳解码，其余走容错 JSON */
export function parseTvboxConfig(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim()
  if (t.startsWith('2423')) return parseTolerantJson(decryptTvbox2423(t))
  try { return parseTolerantJson(t) } catch (e) {
    const m = t.match(/[A-Za-z0-9]{8}\*\*/)
    if (m) {
      const decoded = Buffer.from(t.slice(t.indexOf(m[0]) + 10).replace(/\s+/g, ''), 'base64').toString('utf8')
      return decoded.trim().startsWith('2423') ? parseTolerantJson(decryptTvbox2423(decoded)) : parseTolerantJson(decoded)
    }
    throw e
  }
}

const INCOMPAT_TYPE3_REASON = '为什么不可用：这是 TVBox type3 爬虫源，要在 TVBox 客户端里用它的 spider 运行时（JAR/JS）才能跑，本 App 不执行远程 spider 代码。需要：用 TVBox 客户端打开，或换一个 type1 标准 VOD 源。'
/** 第二十五轮导入加强：自动识别 2423 / Base64(含 ** 壳与 url-safe) / 明文，返回 encoding。复用线上 decryptTvbox2423。 */
export function parseConfigText(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trim()
  if (t.startsWith('2423')) return { cfg: parseTolerantJson(decryptTvbox2423(t)), encoding: '2423' }
  try { return { cfg: parseTvboxConfig(t), encoding: /[A-Za-z0-9]{8}\*\*/.test(t) ? 'base64' : 'plain' } } catch (e) {
    const compact = t.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/')
    if (/^[A-Za-z0-9+/=]+$/.test(compact) && compact.length >= 16) {
      const decoded = Buffer.from(compact, 'base64').toString('utf8').trim()
      if (decoded.startsWith('2423')) return { cfg: parseTolerantJson(decryptTvbox2423(decoded)), encoding: 'base64' }
      return { cfg: parseTolerantJson(decoded), encoding: 'base64' }
    }
    throw e
  }
}

/* ---------- 第二十轮一期辅助函数 ---------- */
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v)
  // 防 CSV 公式注入：以 = + - @ 制表符 回车 开头的单元格前加单引号
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"'
  return s
}
function fmtDbTime(t) {
  if (!t) return ''
  const d = new Date(t); if (isNaN(d.getTime())) return String(t)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
function parseTimeOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const d = new Date(v); if (isNaN(d.getTime())) return null
  return d.toISOString()
}

function apkFileMeta(b, cur = {}) {
  const size = b.fileSize !== undefined ? Number(b.fileSize) : (cur.file_size ?? null)
  return {
    fileSize: Number.isFinite(size) && size > 0 ? Math.round(size) : null,
    fileSha256: b.fileSha256 !== undefined ? (/^[0-9a-f]{64}$/i.test(String(b.fileSha256)) ? String(b.fileSha256).toLowerCase() : '') : (cur.file_sha256 || ''),
    fileName: b.fileName !== undefined ? String(b.fileName).replace(/[^0-9A-Za-z._-]/g, '').slice(0, 128) : (cur.file_name || ''),
  }
}
/** 第三十轮 · 从 APK 的签名块里扫描 X.509 证书，返回证书 SHA-256 指纹（大写带冒号，与 apksigner 一致） */
function extractApkCertSha256(buf) {
  try {
    const tailStart = Math.max(0, buf.length - 4 * 1024 * 1024)
    for (let i = tailStart; i < buf.length - 4; i++) {
      if (buf[i] === 0x30 && buf[i + 1] === 0x82) {
        const len = ((buf[i + 2] << 8) | buf[i + 3]) + 4
        if (len > 200 && i + len <= buf.length) {
          try { const c = new crypto.X509Certificate(buf.subarray(i, i + len)); return c.fingerprint256.toUpperCase() } catch { /* next */ }
        }
      }
    }
    return ''
  } catch { return '' }
}

function validateDownloadUrl(u) {
  const s = String(u || '').trim()
  if (!s) return '下载地址不能为空'
  if (s.length > 500) return '下载地址过长'
  let parsed
  try { parsed = new URL(s) } catch { return '下载地址格式不正确' }
  if (parsed.protocol !== 'https:') return '下载地址必须使用可信 HTTPS 地址'
  return null
}
function generateTempPassword(len = 12) {
  const lower = 'abcdefghijkmnpqrstuvwxyz', upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ', digits = '23456789', all = lower + upper + digits
  const pick = (set) => set[crypto.randomInt(0, set.length)]
  const out = [pick(lower), pick(upper), pick(digits), pick(lower), pick(digits)]
  while (out.length < len) out.push(pick(all))
  for (let i = out.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [out[i], out[j]] = [out[j], out[i]] }
  return out.join('')
}
function buildUserFilter(q) {
  const parts = []; const params = []
  const add = (sql, val) => { params.push(val); parts.push(sql.replace('?', '$' + params.length)) }
  if (q.q) { const like = '%' + String(q.q).trim().toLowerCase() + '%'; params.push(like); const n = params.length; parts.push(`(u.username_lower ilike $${n} or u.email_lower ilike $${n} or coalesce(p.nickname,'') ilike $${n} or cast(u.id as text) = $${n + 1})`); params.push(String(q.q).trim()) }
  if (q.userId) {
    if (/^\d+$/.test(String(q.userId).trim())) add('u.id = ?', Number(q.userId))
    else parts.push('1=0')
  }
  if (q.nickname) add("coalesce(p.nickname,'') ilike ?", '%' + String(q.nickname).trim() + '%')
  if (q.email) add('u.email ilike ?', '%' + String(q.email).trim() + '%')
  if (q.status && ['active', 'disabled'].includes(String(q.status))) add('u.status = ?', String(q.status))
  if (q.deleted === 'deleted') parts.push('u.deleted_at is not null')
  else if (q.deleted !== 'all') parts.push('u.deleted_at is null')
  const from = parseTimeOrNull(q.createdFrom); if (from) add('u.created_at >= ?::timestamptz', from)
  const to = parseTimeOrNull(q.createdTo); if (to) add('u.created_at <= ?::timestamptz', to)
  return { where: parts.length ? 'where ' + parts.join(' and ') : '', params }
}
function buildFeedbackFilter(q) {
  const parts = []; const params = []
  if (q.type) { params.push(String(q.type)); parts.push(`f.type = $${params.length}`) }
  if (q.status && ['pending', 'processing', 'resolved'].includes(String(q.status))) { params.push(String(q.status)); parts.push(`f.status = $${params.length}`) }
  if (q.q) { params.push('%' + String(q.q).trim() + '%'); parts.push(`(f.title ilike $${params.length} or f.content ilike $${params.length})`) }
  return { where: parts.length ? 'where ' + parts.join(' and ') : '', params }
}
