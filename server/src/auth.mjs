/**
 * 念孤工具箱 · 云端服务 · 用户会话（Bearer token）与管理员会话
 *
 * 只保存 token 的 sha256 哈希（数据库不存明文 token）。
 * token 格式：ngu_<48 hex>（用户） / nga_<48 hex>（管理员）
 */
import { query, one } from './db.mjs'
import { randomToken, sha256, clientIp } from './util.mjs'

export const USER_TOKEN_PREFIX = 'ngu_'
export const ADMIN_TOKEN_PREFIX = 'nga_'

export function newUserToken() { return USER_TOKEN_PREFIX + randomToken(24) }
export function newAdminToken() { return ADMIN_TOKEN_PREFIX + randomToken(24) }

export async function createUserSession(userId, req, { deviceId = '', deviceName = '', platform = '' } = {}) {
  const token = newUserToken()
  const ttlDays = Number(process.env.SESSION_TTL_DAYS || 30)
  const rows = await query(
    `insert into user_sessions (user_id, token_hash, device_id, device_name, platform, ip, user_agent, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() + ($8 || ' days')::interval) returning id, created_at, expires_at`,
    [userId, sha256(token), String(deviceId).slice(0, 128), String(deviceName).slice(0, 120), String(platform).slice(0, 60), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300), String(ttlDays)],
  )
  if (deviceId) {
    await query(
      `insert into user_devices (user_id, device_id, device_name, platform, last_login_at, last_seen_at, revoked)
       values ($1, $2, $3, $4, now(), now(), false)
       on conflict (user_id, device_id) do update set device_name = excluded.device_name, platform = excluded.platform, last_login_at = now(), last_seen_at = now(), revoked = false`,
      [userId, String(deviceId).slice(0, 128), String(deviceName).slice(0, 120), String(platform).slice(0, 60)],
    )
  }
  return { token, sessionId: rows[0].id, expiresAt: rows[0].expires_at }
}

export async function getSessionByToken(token) {
  if (!token || typeof token !== 'string') return null
  const row = await one(
    `select s.id, s.user_id, s.device_id, s.device_name, s.created_at, s.expires_at, s.revoked_at,
            u.username, u.email, u.status, u.deleted_at, u.email_verified, u.qq_openid, u.qq_nickname, u.created_at as user_created_at
     from user_sessions s join users u on u.id = s.user_id
     where s.token_hash = $1`,
    [sha256(token)],
  )
  if (!row) return null
  if (row.revoked_at) return null
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null
  return row
}

export async function touchSession(sessionId) {
  try { await query('update user_sessions set last_seen_at = now() where id = $1', [sessionId]) } catch { /* ignore */ }
}

/** Express 中间件：要求用户登录（Bearer token） */
export function requireUser(req, res, next) {
  const auth = String(req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  getSessionByToken(token).then((s) => {
    if (!s) return res.status(401).json({ ok: false, error: { code: 'unauthorized', message: '未登录或登录已过期' } })
    if (s.deleted_at) return res.status(403).json({ ok: false, error: { code: 'account_deleted', message: '账号已被删除' } })
    if (s.status === 'disabled') return res.status(403).json({ ok: false, error: { code: 'account_disabled', message: '账号已被禁用' } })
    req.user = s; req.session = s; req.token = token
    void touchSession(s.id)
    next()
  }).catch(next)
}

export async function createAdminSession(adminId, req) {
  const token = newAdminToken()
  const ttlHours = Number(process.env.ADMIN_SESSION_TTL_HOURS || 12)
  const rows = await query(
    `insert into admin_sessions (admin_id, token_hash, ip, user_agent, expires_at)
     values ($1, $2, $3, $4, now() + ($5 || ' hours')::interval) returning id, expires_at`,
    [adminId, sha256(token), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 300), String(ttlHours)],
  )
  return { token, sessionId: rows[0].id, expiresAt: rows[0].expires_at }
}

export async function getAdminSessionByToken(token) {
  if (!token || typeof token !== 'string') return null
  const row = await one(
    `select s.id, s.admin_id, s.expires_at, s.revoked_at, a.username, a.display_name, a.status, a.role_id,
            r.name as role_name, r.permissions
     from admin_sessions s join admin_users a on a.id = s.admin_id left join admin_roles r on r.id = a.role_id
     where s.token_hash = $1`,
    [sha256(token)],
  )
  if (!row || row.revoked_at) return null
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null
  return row
}

/** Express 中间件：要求管理员登录（独立会话，不可用用户 token） */
export function requireAdmin(req, res, next) {
  const auth = String(req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token.startsWith(ADMIN_TOKEN_PREFIX)) return res.status(401).json({ ok: false, error: { code: 'admin_unauthorized', message: '管理员未登录' } })
  getAdminSessionByToken(token).then((s) => {
    if (!s) return res.status(401).json({ ok: false, error: { code: 'admin_unauthorized', message: '管理员未登录' } })
    if (s.status !== 'active') return res.status(403).json({ ok: false, error: { code: 'admin_disabled', message: '管理员账号已禁用' } })
    req.admin = s
    next()
  }).catch(next)
}

export function adminHasPermission(admin, perm) {
  if (!admin) return false
  if (admin.role_name === 'super_admin') return true
  const perms = admin.permissions
  if (Array.isArray(perms)) return perms.includes('*') || perms.includes(perm)
  if (typeof perms === 'string') { try { const p = JSON.parse(perms); return p.includes('*') || p.includes(perm) } catch { return false } }
  return false
}

export function requirePermission(perm) {
  return (req, res, next) => {
    if (!adminHasPermission(req.admin, perm)) return res.status(403).json({ ok: false, error: { code: 'forbidden', message: '没有该操作权限' } })
    next()
  }
}
