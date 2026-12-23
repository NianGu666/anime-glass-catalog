import crypto from 'node:crypto'

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex')

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const buf = crypto.scryptSync(String(password), salt, 64)
  return { hash: buf.toString('hex'), salt }
}

export function verifyPassword(password, hash, salt) {
  try {
    const buf = crypto.scryptSync(String(password), salt, 64)
    const a = Buffer.from(buf.toString('hex'), 'hex')
    const b = Buffer.from(String(hash), 'hex')
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  } catch { return false }
}

export const randomToken = (n = 32) => crypto.randomBytes(n).toString('hex')

export function isValidEmail(s) {
  return typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254
}
export function isValidUsername(s) {
  return typeof s === 'string' && /^[\u4e00-\u9fa5A-Za-z0-9_.-]{3,20}$/.test(s)
}
export function passwordStrength(pw) {
  // returns { ok, score, message }
  if (typeof pw !== 'string' || pw.length < 8) return { ok: false, score: 0, message: '密码至少 8 位' }
  if (pw.length > 72) return { ok: false, score: 0, message: '密码不能超过 72 位' }
  let score = 0
  if (/[a-z]/.test(pw)) score++
  if (/[A-Z]/.test(pw)) score++
  if (/\d/.test(pw)) score++
  if (/[^A-Za-z0-9]/.test(pw)) score++
  if (pw.length >= 12) score++
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return { ok: false, score, message: '密码需同时包含字母和数字' }
  return { ok: true, score, message: score >= 3 ? '强' : score >= 2 ? '中' : '弱' }
}

export function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
  return fwd || req.socket?.remoteAddress || ''
}

export function jsonError(res, status, code, message, extra = {}) {
  return res.status(status).json({ ok: false, error: { code, message, ...extra } })
}
