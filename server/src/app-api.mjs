/**
 * 念孤工具箱 · 云端服务 · 用户 API（端口 8800，独立部署）
 * 只有普通用户 / App 使用的接口；不包含任何管理后台页面。
 */
import express from 'express'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import Busboy from 'busboy'
import { fileURLToPath } from 'node:url'
import { proxyFetch } from './proxy.mjs'
import { query, one, runMigrations } from './db.mjs'
import { hashPassword, verifyPassword, isValidEmail, isValidUsername, passwordStrength, clientIp } from './util.mjs'
import {
  createUserSession, getSessionByToken, requireUser, createAdminSession, getAdminSessionByToken,
} from './auth.mjs'
import { qqConfig, qqAuthorizeUrl, fetchQqIdentity } from './qq.mjs'
import { recordEvent, EVENT_TYPES } from './events.mjs'
import { listHealthySourcesForApp, getSourceConfigVersion } from './dispatch.mjs'
import { sha256, randomToken } from './util.mjs'

export function createApiApp() {
  const app = express()
  const AVATAR_DIR = process.env.AVATAR_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'avatars')
  try { fs.mkdirSync(AVATAR_DIR, { recursive: true }) } catch { /* ignore */ }
  app.use('/avatars', express.static(AVATAR_DIR, { maxAge: '7d' }))
  app.disable('x-powered-by')
  app.use(express.json({ limit: '512kb' }))

  // ---- CORS（App WebView / 本地浏览器直连；生产可配 CORS_ORIGIN 白名单） ----
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', process.env.CORS_ORIGIN || '*')
    res.setHeader('Access-Control-Allow-Headers', 'content-type,authorization')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    next()
  })

  // ---- 基础安全响应头 ----
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    next()
  })

  // ---- API 请求统计（汇总，不含个人数据） ----
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (!req.path.startsWith('/api/')) return
      const route = (req.route && req.route.path) ? `${req.baseUrl}${req.route.path}` : req.path.slice(0, 120)
      query(`insert into api_metrics (day, route, method, status, count) values (current_date, $1, $2, $3, 1)
             on conflict (day, route, method, status) do update set count = api_metrics.count + 1`, [route, req.method, res.statusCode]).catch(() => {})
    })
    next()
  })

  app.get('/api/health', async (_req, res) => {
    let db = 'error'
    try { await query('select 1 as ok'); db = 'ok' } catch { /* db error */ }
    res.json({ ok: true, service: 'niangu-api', version: '0.1.2-beta', db, time: new Date().toISOString(), uptime: Math.round(process.uptime()) })
  })

  app.get('/api/v1/meta', (_req, res) => {
    res.json({ ok: true, name: '念孤工具箱云端服务', apiVersion: 'v1', version: '0.1.2-beta', status: 'internal-test' })
  })

  // ---------- 运营状态（App 读取） ----------
  app.get('/api/v1/operation/status', async (_req, res) => {
    try {
      const m = await one('select * from maintenance_status where id = 1')
      res.json({
        ok: true,
        // 云端没有停运公告详情时，'stopped' 不锁定客户端（客户端 stopped 需要标题/原因/日期/详情四项齐全）
        status: (m?.status === 'stopped' && !m?.detail) ? 'normal' : (m?.status || 'normal'),
        scope: m?.scope || 'full',
        title: m?.title || '',
        reason: m?.reason || '',
        expectedEndAt: m?.expected_end_at || '',
        affected: m?.affected || [],
        detail: m?.detail || '',
        updatedAt: m?.updated_at || null,
      })
    } catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  // ---------- 公告（App 读取，只返回已发布的） ----------
  app.get('/api/v1/announcements', async (_req, res) => {
    try {
      // 只返回已发布且在有效期内的公告（publish_at <= now()，ends_at 为空或 > now()）
      const rows = await query(`select id, title, summary, body, type, pinned,
          coalesce(publish_at, published_at) as published_at, ends_at, published_at as publish_time
        from announcements
        where status = 'published'
          and coalesce(publish_at, published_at) <= now()
          and (ends_at is null or ends_at > now())
        order by pinned desc, coalesce(publish_at, published_at) desc limit 50`)
      res.json({ ok: true, items: rows.map((r) => ({
        id: r.id, title: r.title, summary: r.summary || '', body: r.body || '', type: r.type || 'official',
        pinned: !!r.pinned, publishedAt: r.published_at, endsAt: r.ends_at || null,
      })) })
    } catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  app.get('/api/v1/announcements/:id', async (req, res) => {
    const r = await one(`select id, title, summary, body, type, pinned, coalesce(publish_at, published_at) as published_at, ends_at
      from announcements where id = $1 and status = 'published' and coalesce(publish_at, published_at) <= now() and (ends_at is null or ends_at > now())`, [req.params.id])
    if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '公告不存在' } })
    res.json({ ok: true, item: { id: r.id, title: r.title, summary: r.summary || '', body: r.body || '', type: r.type || 'official', pinned: !!r.pinned, publishedAt: r.published_at } })
  })

  // ---------- 维护状态（第一期新增：简洁字段，App 维护弹窗使用） ----------
  app.get('/api/v1/maintenance', async (_req, res) => {
    try {
      const m = await one('select * from maintenance_status where id = 1')
      const status = m?.status || 'normal'
      // stopped 无详情不锁死（沿用第十九轮约定）；这里只暴露「维护中」或「正常」
      const inMaintenance = (status === 'maintenance' && m?.scope === 'full') || (status === 'stopped' && !!m?.detail)
      const partial = status === 'maintenance' && m?.scope === 'partial'
      res.json({
        ok: true,
        maintenance: inMaintenance,
        status: inMaintenance ? 'maintenance' : (partial ? 'partial' : 'normal'),
        scope: partial ? 'partial' : 'full',
        partial,
        affected: partial && Array.isArray(m?.affected) ? m.affected : [],
        title: inMaintenance ? (m?.title || '系统维护中') : (partial ? (m?.title || '部分功能维护中') : ''),
        message: inMaintenance || partial ? (m?.reason || m?.detail || '') : '',
        detail: inMaintenance || partial ? (m?.detail || '') : '',
        estimatedRecoveryTime: inMaintenance || partial ? (m?.expected_end_at || '') : '',
        updatedAt: m?.updated_at || null,
      })
    } catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  // ---------- 版本更新（第三十轮 · 云端自动更新：未登录可访问，只读） ----------
  app.get('/api/v1/version', async (req, res) => {
    try {
      const channel = String(req.query.channel || 'test').trim().toLowerCase().slice(0, 20) || 'test'
      const v = await one(`select id, version, download_url, release_notes, force_update, publish_time,
        coalesce(nullif(sha256,''), file_sha256, '') as sha256, file_size, channel
        from app_versions where status = 'published' and publish_time <= now() and (channel = $1 or channel = '' or channel = 'all')
        order by publish_time desc, id desc limit 1`, [channel])
      let pol = { check_interval_hours: 6, retry_count: 2 }
      try { pol = (await one('select check_interval_hours, retry_count from app_update_settings where id = 1')) || pol } catch { /* ignore */ }
      const extra = { checkIntervalHours: Number(pol.check_interval_hours) || 6, retryCount: Number(pol.retry_count) ?? 2 }
      if (!v) return res.json({ ok: true, latestVersion: '', downloadUrl: '', releaseNotes: '', forceUpdate: false, publishTime: null, sha256: '', fileSize: 0, channel, ...extra })
      res.json({ ok: true, latestVersion: v.version, downloadUrl: v.download_url, releaseNotes: v.release_notes || '',
        forceUpdate: !!v.force_update, publishTime: v.publish_time, sha256: v.sha256 || '',
        fileSize: Number(v.file_size) || 0, channel: v.channel || 'test', versionId: Number(v.id), ...extra })
    } catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  // 第三十轮 · 版本下载（白名单文件流 + 下载统计；公网 /downloads 由反向代理转 admin 进程同逻辑）
  const DOWNLOAD_DIR = process.env.APK_DOWNLOAD_DIR || process.env.DOWNLOAD_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'downloads')
  app.get('/downloads/:file', async (req, res) => {
    try {
      const file = String(req.params.file || '')
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(file) || file.includes('..')) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '文件名不合法' } })
      const fp = path.join(DOWNLOAD_DIR, file)
      if (!fs.existsSync(fp)) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '文件不存在' } })
      const v = await one(`select id, version from app_versions where download_url like $1 or apk_filename = $2 or file_name = $2 order by id desc limit 1`, ['%/' + file, file])
      if (!v) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '未登记的下载文件' } })
      try { await query('insert into app_version_downloads (version_id, version) values ($1,$2)', [v.id, v.version]); await query('update app_versions set download_count = download_count + 1 where id = $1', [v.id]) } catch { /* ignore */ }
      res.setHeader('Content-Type', 'application/vnd.android.package-archive')
      res.setHeader('Content-Disposition', 'attachment; filename="' + file + '"')
      res.sendFile(fp)
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '下载失败' } }) }
  })

  // ---------- 注册 ----------
  app.get('/api/v1/auth/check', async (req, res) => {
    const username = String(req.query.username || '').trim()
    const email = String(req.query.email || '').trim().toLowerCase()
    const out = { usernameTaken: false, emailTaken: false, usernameValid: undefined, emailValid: undefined }
    if (username) {
      out.usernameValid = isValidUsername(username)
      if (out.usernameValid) out.usernameTaken = !!(await one('select id from users where username_lower = $1 and deleted_at is null', [username.toLowerCase()]))
    }
    if (email) {
      out.emailValid = isValidEmail(email)
      if (out.emailValid) out.emailTaken = !!(await one('select id from users where email_lower = $1 and deleted_at is null', [email]))
    }
    res.json({ ok: true, ...out })
  })

  app.post('/api/v1/auth/register', async (req, res) => {
    try {
      const { username, email, password, passwordConfirm } = req.body || {}
      const errs = {}
      if (!isValidUsername(username)) errs.username = '用户名需 3–20 位，仅支持中文、字母、数字、_.-'
      if (!isValidEmail(email)) errs.email = '邮箱格式不正确'
      const st = passwordStrength(password)
      if (!st.ok) errs.password = st.message
      if (password !== passwordConfirm) errs.passwordConfirm = '两次输入的密码不一致'
      if (Object.keys(errs).length) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请检查填写内容', fields: errs } })

      const ul = String(username).toLowerCase(); const el = String(email).toLowerCase()
      if (await one('select id from users where username_lower = $1 and deleted_at is null', [ul])) return res.status(409).json({ ok: false, error: { code: 'username_taken', message: '用户名已被占用', fields: { username: '用户名已被占用' } } })
      if (await one('select id from users where email_lower = $1 and deleted_at is null', [el])) return res.status(409).json({ ok: false, error: { code: 'email_taken', message: '邮箱已被注册', fields: { email: '邮箱已被注册' } } })

      const { hash, salt } = hashPassword(password)
      const row = await one(`insert into users (username, username_lower, email, email_lower, password_hash, password_salt)
        values ($1,$2,$3,$4,$5,$6) returning id, username, email, created_at`, [String(username).trim(), ul, String(email).trim(), el, hash, salt])
      await query(`insert into user_profiles (user_id, nickname) values ($1, $2)`, [row.id, String(username).trim()])
      res.status(201).json({ ok: true, message: '注册成功，请登录', user: { id: row.id, username: row.username, email: row.email, createdAt: row.created_at } })
    } catch (e) {
      res.status(500).json({ ok: false, error: { code: 'server_error', message: '注册失败，请稍后重试' } })
    }
  })

  // ---------- 登录（用户名或邮箱） ----------
  app.post('/api/v1/auth/login', async (req, res) => {
    try {
      const { account, password, deviceId = '', deviceName = '', platform = '' } = req.body || {}
      const acc = String(account || '').trim().toLowerCase()
      if (!acc || !password) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请输入账号和密码' } })
      const user = await one('select * from users where username_lower = $1 or email_lower = $1 order by (deleted_at is not null), id limit 1', [acc])
      if (!user || !verifyPassword(password, user.password_hash, user.password_salt)) {
        await logLogin(user?.id || null, acc, false, user ? 'wrong_password' : 'user_not_found', req, { deviceName, platform })
        return res.status(401).json({ ok: false, error: { code: 'invalid_credentials', message: '账号或密码错误' } })
      }
      if (user.deleted_at) {
        await logLogin(user.id, acc, false, 'account_deleted', req, { deviceName, platform })
        return res.status(403).json({ ok: false, error: { code: 'account_deleted', message: '账号已被删除，请联系管理员' } })
      }
      if (user.status === 'disabled') {
        await logLogin(user.id, acc, false, 'account_disabled', req, { deviceName, platform })
        return res.status(403).json({ ok: false, error: { code: 'account_disabled', message: '账号已被禁用：' + (user.status_reason || '请联系管理员') } })
      }
      const sess = await createUserSession(user.id, req, { deviceId, deviceName, platform })
      await query('update users set last_login_at = now(), login_count = login_count + 1, last_login_ip = $2 where id = $1', [user.id, clientIp(req)])
      await logLogin(user.id, acc, true, '', req, { deviceName, platform })
      const profile = await one('select * from user_profiles where user_id = $1', [user.id])
      res.json({ ok: true, token: sess.token, expiresAt: sess.expiresAt, user: publicUser(user, profile) })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '登录失败，请稍后重试' } }) }
  })

  // ---------- 个人资料 / 会话 ----------
  app.get('/api/v1/me', requireUser, async (req, res) => {
    const u = await one('select * from users where id = $1', [req.user.user_id])
    const p = await one('select * from user_profiles where user_id = $1', [req.user.user_id])
    res.json({ ok: true, user: publicUser(u, p), session: { id: req.session.id, deviceId: req.session.device_id, deviceName: req.session.device_name, createdAt: req.session.created_at } })
  })

  app.patch('/api/v1/me', requireUser, async (req, res) => {
    const { nickname, avatar, bio } = req.body || {}
    if (nickname !== undefined && (typeof nickname !== 'string' || nickname.length > 40)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '昵称最长 40 字' } })
    if (bio !== undefined && (typeof bio !== 'string' || bio.length > 200)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '个人简介最长 200 字' } })
    if (avatar !== undefined && (typeof avatar !== 'string' || avatar.length > 500)) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '头像地址过长' } })
    await query(`insert into user_profiles (user_id, nickname, avatar, bio, updated_at) values ($1, coalesce($2::text, ''), coalesce($3::text, ''), coalesce($4::text, ''), now())
      on conflict (user_id) do update set nickname = coalesce($2::text, user_profiles.nickname), avatar = coalesce($3::text, user_profiles.avatar), bio = coalesce($4::text, user_profiles.bio), updated_at = now()`,
      [req.user.user_id, nickname ?? null, avatar ?? null, bio ?? null])
    await query('update users set updated_at = now() where id = $1', [req.user.user_id])
    const u = await one('select * from users where id = $1', [req.user.user_id])
    const p = await one('select * from user_profiles where user_id = $1', [req.user.user_id])
    res.json({ ok: true, user: publicUser(u, p) })
  })

  // ---------- 第二十五轮 · 头像上传：POST /api/v1/me/avatar（multipart 字段 file，≤2MB，只收图片） ----------
  app.post('/api/v1/me/avatar', requireUser, async (req, res) => {
    try {
      const ctype = String(req.headers['content-type'] || '')
      if (!ctype.toLowerCase().startsWith('multipart/form-data')) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '请用 multipart/form-data 上传（字段名 file）' } })
      const result = await new Promise((resolve) => {
        let bb; try { bb = Busboy({ headers: req.headers, limits: { fileSize: 5 * 1024 * 1024, files: 1 } }) } catch { return resolve({ error: 'multipart 解析失败' }) }
        let buf = null; let mime = ''; let got = false; let tooLarge = false
        bb.on('file', (_n, stream, info) => {
          got = true; mime = String((info && info.mimeType) || '').toLowerCase()
          const chunks = []
          stream.on('data', (d) => chunks.push(d))
          stream.on('limit', () => { tooLarge = true })
          stream.on('end', () => { try { buf = Buffer.concat(chunks) } catch { /* ignore */ } })
        })
        bb.on('error', () => resolve({ error: 'multipart 解析失败' }))
        bb.on('close', () => { if (!got || !buf) return resolve({ error: '没有收到图片（字段名 file）' }); if (tooLarge) return resolve({ error: '图片过大，请选择 5MB 以下的图片' }); resolve({ buf, mime }) })
        try { req.pipe(bb) } catch { resolve({ error: 'multipart 解析失败' }) }
      })
      if (result.error) return res.status(400).json({ ok: false, error: { code: 'upload_error', message: result.error } })
      const mime = result.mime || ''
      // 第二十七轮：按文件头（magic bytes）校验真实图片格式，不只信 Content-Type
      const b0 = result.buf
      const isJpg = b0.length > 3 && b0[0] === 0xFF && b0[1] === 0xD8 && b0[2] === 0xFF
      const isPng = b0.length > 8 && b0[0] === 0x89 && b0[1] === 0x50 && b0[2] === 0x4E && b0[3] === 0x47
      const isWebp = b0.length > 12 && b0.slice(0, 4).toString('ascii') === 'RIFF' && b0.slice(8, 12).toString('ascii') === 'WEBP'
      const ext = isPng ? '.png' : isWebp ? '.webp' : isJpg ? '.jpg' : ''
      if (!ext) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '只支持 JPG / PNG / WebP 图片' } })
      const name = 'a' + crypto.createHash('sha256').update(result.buf).digest('hex').slice(0, 24) + ext
      fs.writeFileSync(path.join(AVATAR_DIR, name), result.buf)
      const url = '/avatars/' + name
      await query(`insert into user_profiles (user_id, nickname, avatar, bio, updated_at) values ($1, '', $2, '', now())
        on conflict (user_id) do update set avatar = $2, updated_at = now()`, [req.user.user_id, url])
      await query('update users set avatar_url = $1, updated_at = now() where id = $2', [url, req.user.user_id])
      const u = await one('select * from users where id = $1', [req.user.user_id])
      const p = await one('select * from user_profiles where user_id = $1', [req.user.user_id])
      res.json({ ok: true, avatar: url, user: publicUser(u, p) })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '头像上传失败' } }) }
  })

  // ---------- 第二十七轮 · 删除头像：DELETE /api/v1/me/avatar → 清空头像，恢复默认头像 ----------
  app.delete('/api/v1/me/avatar', requireUser, async (req, res) => {
    try {
      await query(`update user_profiles set avatar = '', updated_at = now() where user_id = $1`, [req.user.user_id])
      await query(`update users set avatar_url = '', updated_at = now() where id = $1`, [req.user.user_id])
      const u = await one('select * from users where id = $1', [req.user.user_id])
      const p = await one('select * from user_profiles where user_id = $1', [req.user.user_id])
      res.json({ ok: true, avatar: '', user: publicUser(u, p) })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '删除头像失败，请重试' } }) }
  })

  app.post('/api/v1/me/password', requireUser, async (req, res) => {
    const { oldPassword, newPassword, newPasswordConfirm } = req.body || {}
    const u = await one('select * from users where id = $1', [req.user.user_id])
    if (!verifyPassword(oldPassword || '', u.password_hash, u.password_salt)) return res.status(401).json({ ok: false, error: { code: 'invalid_credentials', message: '原密码不正确' } })
    const st = passwordStrength(newPassword)
    if (!st.ok) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: st.message } })
    if (newPassword !== newPasswordConfirm) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '两次输入的新密码不一致' } })
    const { hash, salt } = hashPassword(newPassword)
    await query('update users set password_hash = $1, password_salt = $2, updated_at = now() where id = $3', [hash, salt, req.user.user_id])
    // 修改密码后撤销其它会话（当前会话保留）
    await query('update user_sessions set revoked_at = now() where user_id = $1 and id <> $2 and revoked_at is null', [req.user.user_id, req.session.id])
    res.json({ ok: true, message: '密码已修改，其他设备已退出登录' })
  })

  app.get('/api/v1/me/sessions', requireUser, async (req, res) => {
    const rows = await query(`select id, device_id, device_name, platform, created_at, last_seen_at, expires_at
      from user_sessions where user_id = $1 and revoked_at is null order by last_seen_at desc`, [req.user.user_id])
    res.json({ ok: true, items: rows.map((r) => ({ ...r, current: r.id === req.session.id })) })
  })

  app.delete('/api/v1/me/sessions/:id', requireUser, async (req, res) => {
    if (String(req.params.id) === String(req.session.id)) return res.status(400).json({ ok: false, error: { code: 'cannot_revoke_current', message: '不能在当前设备退出当前会话，请用退出登录' } })
    const r = await one('update user_sessions set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null returning id', [req.params.id, req.user.user_id])
    if (!r) return res.status(404).json({ ok: false, error: { code: 'not_found', message: '会话不存在' } })
    res.json({ ok: true })
  })

  app.post('/api/v1/me/logout', requireUser, async (req, res) => {
    await query('update user_sessions set revoked_at = now() where id = $1', [req.session.id])
    res.json({ ok: true, message: '已退出登录' })
  })

  app.post('/api/v1/me/logout-all', requireUser, async (req, res) => {
    await query('update user_sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [req.user.user_id])
    res.json({ ok: true, message: '已退出全部设备' })
  })

  // 账号注销：删除账号与个人数据
  app.delete('/api/v1/me', requireUser, async (req, res) => {
    const { confirm } = req.body || {}
    if (confirm !== 'DELETE') return res.status(400).json({ ok: false, error: { code: 'confirm_required', message: '请输入 DELETE 确认注销' } })
    await query('delete from users where id = $1', [req.user.user_id])
    res.json({ ok: true, message: '账号及个人数据已删除' })
  })

  // ---------- 邮箱验证 ----------
  app.post('/api/v1/auth/email/send-code', requireUser, async (req, res) => {
    const code = String(crypto.randomInt(100000, 999999))
    await query('delete from email_verifications where user_id = $1', [req.user.user_id])
    await query(`insert into email_verifications (user_id, code_hash, expires_at) values ($1, $2, now() + interval '15 minutes')`, [req.user.user_id, crypto.createHash('sha256').update(code).digest('hex')])
    // 本环境未配置 SMTP：不冒充已发送邮件，返回明确状态
    res.json({ ok: true, delivered: false, reason: 'mail_service_not_configured', message: '邮件服务尚未配置，验证码已生成但未发送' })
  })

  app.post('/api/v1/auth/email/verify', requireUser, async (req, res) => {
    const { code } = req.body || {}
    const row = await one(`select * from email_verifications where user_id = $1 order by id desc limit 1`, [req.user.user_id])
    if (!row) return res.status(400).json({ ok: false, error: { code: 'no_code', message: '没有待验证的验证码' } })
    if (new Date(row.expires_at).getTime() < Date.now()) return res.status(400).json({ ok: false, error: { code: 'expired', message: '验证码已过期' } })
    const hash = crypto.createHash('sha256').update(String(code || '')).digest('hex')
    if (hash !== row.code_hash) return res.status(400).json({ ok: false, error: { code: 'invalid_code', message: '验证码不正确' } })
    await query('update users set email_verified = true where id = $1', [req.user.user_id])
    await query('delete from email_verifications where user_id = $1', [req.user.user_id])
    res.json({ ok: true, message: '邮箱验证成功' })
  })

  // ---------- 云端收藏 ----------
  app.get('/api/v1/sync/favorites', requireUser, async (req, res) => {
    const since = Number(req.query.since || 0)
    const rows = await query(`select item_id, kind, payload, deleted, client_updated_at, server_updated_at from user_favorites
      where user_id = $1 and extract(epoch from server_updated_at) * 1000 > $2 order by server_updated_at`, [req.user.user_id, since])
    res.json({ ok: true, items: rows.map(favOut) })
  })

  app.post('/api/v1/sync/favorites', requireUser, async (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : []
    const results = []
    for (const it of items) {
      if (!it || !it.itemId) continue
      const itemId = String(it.itemId).slice(0, 200); const kind = String(it.kind || 'other').slice(0, 30)
      const deleted = it.deleted === true; const cu = Number(it.clientUpdatedAt) || Date.now()
      const existing = await one('select * from user_favorites where user_id = $1 and item_id = $2', [req.user.user_id, itemId])
      let applied = true
      if (existing && Number(existing.client_updated_at) > cu) applied = false
      if (applied) {
        await query(`insert into user_favorites (user_id, item_id, kind, payload, deleted, client_updated_at, server_updated_at)
          values ($1,$2,$3,$4,$5,$6,now())
          on conflict (user_id, item_id) do update set kind = excluded.kind, payload = excluded.payload, deleted = excluded.deleted,
            client_updated_at = excluded.client_updated_at, server_updated_at = now()`,
          [req.user.user_id, itemId, kind, JSON.stringify(it.payload || {}), deleted, cu])
      }
      results.push({ itemId, applied })
      await query('insert into sync_records (user_id, record_type, record_key, op, client_updated_at, applied) values ($1,$2,$3,$4,$5,$6)', [req.user.user_id, 'favorite', itemId, deleted ? 'delete' : 'upsert', cu, applied])
    }
    const all = await query(`select item_id, kind, payload, deleted, client_updated_at, server_updated_at from user_favorites where user_id = $1 order by server_updated_at`, [req.user.user_id])
    res.json({ ok: true, results, items: all.map(favOut) })
  })

  // ---------- 云端播放历史 ----------
  app.get('/api/v1/sync/history', requireUser, async (req, res) => {
    const since = Number(req.query.since || 0)
    const rows = await query(`select content_id, kind, payload, deleted, client_updated_at, server_updated_at from user_play_history
      where user_id = $1 and extract(epoch from server_updated_at) * 1000 > $2 order by server_updated_at`, [req.user.user_id, since])
    res.json({ ok: true, items: rows.map(histOut) })
  })

  app.post('/api/v1/sync/history', requireUser, async (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : []
    const results = []
    for (const it of items) {
      if (!it || !it.contentId) continue
      const contentId = String(it.contentId).slice(0, 200); const kind = ['drama', 'shortplay', 'music'].includes(it.kind) ? it.kind : 'drama'
      const deleted = it.deleted === true; const cu = Number(it.clientUpdatedAt) || Date.now()
      const existing = await one('select * from user_play_history where user_id = $1 and content_id = $2 and kind = $3', [req.user.user_id, contentId, kind])
      let applied = true
      if (existing && Number(existing.client_updated_at) > cu) applied = false
      if (applied) {
        await query(`insert into user_play_history (user_id, content_id, kind, payload, deleted, client_updated_at, server_updated_at)
          values ($1,$2,$3,$4,$5,$6,now())
          on conflict (user_id, content_id, kind) do update set payload = excluded.payload, deleted = excluded.deleted,
            client_updated_at = excluded.client_updated_at, server_updated_at = now()`,
          [req.user.user_id, contentId, kind, JSON.stringify(it.payload || {}), deleted, cu])
      }
      results.push({ contentId, kind, applied })
      await query('insert into sync_records (user_id, record_type, record_key, op, client_updated_at, applied) values ($1,$2,$3,$4,$5,$6)', [req.user.user_id, 'history', kind + ':' + contentId, deleted ? 'delete' : 'upsert', cu, applied])
    }
    res.json({ ok: true, results })
  })

  // ---------- 用户反馈（第一期新增） ----------
  const FEEDBACK_TYPES = ['bug', 'feature', 'content', 'experience', 'other']
  app.post('/api/v1/feedback', requireUser, async (req, res) => {
    try {
      const b = req.body || {}
      const type = FEEDBACK_TYPES.includes(b.type) ? b.type : 'other'
      const title = String(b.title || '').trim()
      const content = String(b.content || '').trim()
      const appVersion = String(b.appVersion || '').slice(0, 40)
      const contact = String(b.contact || '').trim().slice(0, 120)
      if (!title || title.length > 80) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '标题必填且不超过 80 字' } })
      if (!content || content.length < 5 || content.length > 2000) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '反馈内容 5–2000 字' } })
      const ip = clientIp(req)
      // 防垃圾：同 IP 10 分钟内最多 5 条；相同内容 60 秒内不重复提交
      const cnt = await one(`select count(*)::int as c from feedback where ip = $1 and created_at > now() - interval '10 minutes'`, [ip])
      if (cnt.c >= 5) return res.status(429).json({ ok: false, error: { code: 'rate_limited', message: '提交过于频繁，请稍后再试' } })
      const dup = await one(`select id from feedback where ip = $1 and title = $2 and content = $3 and created_at > now() - interval '60 seconds'`, [ip, title, content])
      if (dup) return res.status(409).json({ ok: false, error: { code: 'duplicate', message: '请勿重复提交相同反馈' } })
      const userId = req.user.user_id
      const r = await one(`insert into feedback (user_id, type, title, content, app_version, contact, ip) values ($1,$2,$3,$4,$5,$6,$7) returning id, created_at`,
        [userId, type, title, content, appVersion, contact, ip])
      res.status(201).json({ ok: true, id: r.id, message: '反馈已提交，我们会尽快处理', createdAt: r.created_at })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '提交失败，请稍后重试' } }) }
  })

  app.get('/api/v1/feedback/mine', requireUser, async (req, res) => {
    const rows = await query(`select id, type, title, content, status, reply, replied_at, created_at from feedback where user_id = $1 order by created_at desc limit 50`, [req.user.user_id])
    res.json({ ok: true, items: rows })
  })


  // ---------- 事件埋点（第二期）：POST /api/v1/events ----------
  // 白名单事件；props 做敏感字段过滤；同一 dedupeKey 只记一次；user_id 来自会话（也可匿名）
  app.post('/api/v1/events', requireUser, async (req, res) => {
    try {
      const b = req.body || {}
      const events = Array.isArray(b.events) ? b.events.slice(0, 50) : [{ eventType: b.eventType, module: b.module, deviceType: b.deviceType, anonId: b.anonId, props: b.props, dedupeKey: b.dedupeKey }]
      // 第二十二轮：事件上报需登录；user_id 只取会话用户（不信任请求体里的 userId / anonId）
      const userId = req.user.user_id
      let accepted = 0; let rejected = 0
      for (const e of events) {
        if (!e || typeof e !== 'object' || !EVENT_TYPES.includes(e.eventType)) { rejected++; continue }
        const r = await recordEvent({ userId, eventType: e.eventType, module: e.module || '', deviceType: e.deviceType || '', anonId: '', props: e.props || {}, dedupeKey: e.dedupeKey || null })
        if (r.ok) accepted++; else rejected++
      }
      res.json({ ok: true, accepted, rejected })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '上报失败' } }) }
  })

  // ---------- 首页推荐（p22 合并）：GET /api/v1/recommendations 需登录 ----------
  app.get('/api/v1/recommendations', requireUser, async (req, res) => {
    try {
      const slot = req.query.slot === 'hot' ? 'hot' : (req.query.slot === 'banner' ? 'banner' : '')
      const rows = await query(`select id, slot, title, subtitle, cover, target_type, target_id, target_url, category, sort_order
        from recommendations where enabled = true and (start_at is null or start_at <= now()) and (end_at is null or end_at > now())
        ${slot ? 'and slot = $1' : ''} order by slot, sort_order asc, id asc limit 50`, slot ? [slot] : [])
      res.json({ ok: true, items: rows.map((r) => ({ id: r.id, slot: r.slot, title: r.title, subtitle: r.subtitle || '', cover: r.cover || '', targetType: r.target_type || '', targetId: r.target_id || '', targetUrl: r.target_url || '', category: r.category || '', sortOrder: r.sort_order })) })
    } catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  // ---------- 数据源健康排序 + 真实源地址下发（第二期 + 第二十三轮 v3）：GET /api/v1/sources ----------
  // 保持 requireUser（p22 登录限制，不要改回公开）；只返回 enabled=true 且未被禁用/健康可用的来源；
  // 字段：id/name/health/latencyMs + type/apiUrl/category/sortOrder（不暴露后台字段）
  app.get('/api/v1/sources', requireUser, async (req, res) => {
    try {
      const type = String(req.query.type || '').trim().toLowerCase()
      let items = await listHealthySourcesForApp()
      const configVersion = await getSourceConfigVersion()
      // 第三十一轮 · 云端自动同步：客户端带 If-None-Match / ?configVersion= 时，版本没变 → notModified 省流量
      const ifv = String(req.query.configVersion || req.headers['if-none-match'] || '').replace(/^"|"$/g, '')
      if (ifv && Number(ifv) === Number(configVersion)) return res.json({ ok: true, notModified: true, configVersion, items: [] })
      if (type) items = items.filter((x) => String(x.type) === type)   // 第二十四轮：App 各功能页只拉对应类型云端源（?type=vod|live|music|novel|comic|shortdrama|anime|wallpaper）
      res.setHeader('ETag', '"' + configVersion + '"')
      res.json({ ok: true, configVersion, items })
    }
    catch { res.status(500).json({ ok: false, error: { code: 'db_error', message: '服务暂时不可用' } }) }
  })

  // ---------- 第二十五轮 · 源代理加速：GET /api/v1/proxy?url=<VOD 接口地址> ----------
  // requireUser（与数据源接口一致）；只代理已入库 enabled 数据源的域名（防 SSRF）；
  // ac=list / ac=videolist 内存缓存 5 分钟；超时 8 秒、失败自动重试 1 次。
  app.get('/api/v1/proxy', requireUser, async (req, res) => {
    try {
      const url = String(req.query.url || '').trim()
      if (!url) return res.status(400).json({ ok: false, error: { code: 'validation_error', message: '缺少 url 参数' } })
      const r = await proxyFetch(url, { timeoutMs: Number(req.query.timeoutMs) || 8000 })
      try {
        let host = ''; let pq = ''
        try { const u = new URL(url); host = u.host; pq = (u.pathname + u.search).slice(0, 200) } catch { /* ignore */ }
        await query('insert into source_proxy_log (host, path_query, status, ms, cached) values ($1,$2,$3,$4,$5)', [host, pq, r.status, 0, !!(r.body && r.body.cached)])
      } catch { /* 日志失败不影响响应 */ }
      res.status(r.status).json(r.body)
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: '代理请求失败' } }) }
  })

  // ---------- QQ 授权登录 ----------
  // 未配置 QQ_APP_ID / QQ_APP_KEY / QQ_REDIRECT_URI 任一项 → 503 qq_not_configured（不宣称可用）。
  // state：服务端落库（只存哈希、10 分钟、一次性）+ HttpOnly cookie 双重校验防 CSRF。
  const qqNotConfigured = (res) => res.status(503).json({ ok: false, error: { code: 'qq_not_configured', message: 'QQ 授权登录尚未开通（需要 QQ 互联应用审核）' } })

  app.get('/api/v1/auth/qq/start', async (req, res) => {
    const cfg = qqConfig()
    if (!cfg.configured) return qqNotConfigured(res)
    try {
      const state = randomToken(24)
      await query(`delete from qq_oauth_states where expires_at < now()`)
      await query(`insert into qq_oauth_states (state_hash, expires_at) values ($1, now() + interval '10 minutes')`, [sha256(state)])
      const secure = cfg.redirectUri.startsWith('https://') ? '; Secure' : ''
      res.setHeader('Set-Cookie', `qq_oauth_state=${state}; Path=/api/v1/auth/qq; Max-Age=600; HttpOnly; SameSite=Lax${secure}`)
      const url = qqAuthorizeUrl(cfg, state)
      if (String(req.query.redirect || '') === '1') return res.redirect(302, url)
      res.json({ ok: true, url })
    } catch { res.status(500).json({ ok: false, error: { code: 'server_error', message: 'QQ 授权登录暂时不可用' } }) }
  })

  app.get('/api/v1/auth/qq/callback', async (req, res) => {
    const cfg = qqConfig()
    if (!cfg.configured) return qqNotConfigured(res)
    const wantJson = String(req.query.format || '') === 'json' || String(req.headers.accept || '').includes('application/json')
    const fail = (status, code, message) => wantJson
      ? res.status(status).json({ ok: false, error: { code, message } })
      : res.status(status).type('html').send(qqResultPage(false, message))
    try {
      const code = String(req.query.code || '')
      const state = String(req.query.state || '')
      if (!code || !state) return fail(400, 'qq_missing_code', 'QQ 授权未完成，请重新尝试')
      // cookie 绑定校验（与 start 时下发的一致）
      const cookieState = parseCookies(req.headers.cookie).qq_oauth_state || ''
      if (!cookieState || !timingSafeEqualStr(cookieState, state)) return fail(400, 'qq_state_mismatch', 'QQ 授权校验失败，请重新尝试')
      // 落库 state 一次性消费
      const consumed = await one(
        `update qq_oauth_states set used_at = now() where state_hash = $1 and used_at is null and expires_at > now() returning id`,
        [sha256(state)],
      )
      if (!consumed) return fail(400, 'qq_state_expired', 'QQ 授权已过期，请重新尝试')
      res.setHeader('Set-Cookie', 'qq_oauth_state=; Path=/api/v1/auth/qq; Max-Age=0; HttpOnly; SameSite=Lax')

      const identity = await fetchQqIdentity(cfg, code).catch(() => null)
      if (!identity) return fail(502, 'qq_upstream_failed', 'QQ 授权服务暂时不可用，请稍后重试')

      let user = await one('select * from users where qq_openid = $1', [identity.openid])
      if (!user && identity.unionid) user = await one('select * from users where qq_unionid = $1', [identity.unionid])
      let isNew = false
      if (!user) {
        isNew = true
        user = await createQqUser(identity)
      } else {
        // 同步最新昵称/unionid（不覆盖用户自改的资料昵称）
        await query(`update users set qq_nickname = $1, qq_unionid = coalesce(nullif($2, ''), qq_unionid), updated_at = now() where id = $3`,
          [identity.nickname || user.qq_nickname || '', identity.unionid, user.id])
        user = await one('select * from users where id = $1', [user.id])
      }
      if (user.deleted_at) return fail(403, 'account_deleted', '账号已被删除，请联系管理员')
      if (user.status === 'disabled') return fail(403, 'account_disabled', '账号已被禁用：' + (user.status_reason || '请联系管理员'))

      const sess = await createUserSession(user.id, req, { platform: 'qq' })
      await query('update users set last_login_at = now() where id = $1', [user.id])
      const profile = await one('select * from user_profiles where user_id = $1', [user.id])
      const payload = { ok: true, token: sess.token, expiresAt: sess.expiresAt, isNew, user: publicUser(user, profile) }
      res.setHeader('Cache-Control', 'no-store')
      if (wantJson) return res.json(payload)
      return res.type('html').send(qqResultPage(true, 'QQ 登录成功，正在返回念孤工具箱…', payload))
    } catch {
      return fail(500, 'server_error', 'QQ 登录失败，请稍后重试')
    }
  })

  app.post('/api/v1/auth/qq/unbind', requireUser, async (req, res) => {
    const u = await one('select * from users where id = $1', [req.user.user_id])
    if (!u.qq_openid) return res.status(400).json({ ok: false, error: { code: 'not_bound', message: '未绑定 QQ' } })
    if (!u.password_hash) return res.status(400).json({ ok: false, error: { code: 'last_login_method', message: '必须保留至少一种登录方式' } })
    await query('update users set qq_openid = null, qq_unionid = null, qq_nickname = \'\' where id = $1', [req.user.user_id])
    res.json({ ok: true, message: '已解绑 QQ' })
  })

  app.use((err, _req, res, _next) => {
    res.status(500).json({ ok: false, error: { code: 'server_error', message: '服务器内部错误' } })
  })

  return app
}

async function optionalUser(req) {
  const auth = String(req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  if (!token.startsWith('ngu_')) return null
  const s = await getSessionByToken(token)
  return s && s.status !== 'disabled' && !s.deleted_at ? s : null
}

async function logLogin(userId, account, success, reason, req, extra = {}) {
  try {
    await query(`insert into user_login_logs (user_id, account, success, reason, ip, device_name, platform) values ($1,$2,$3,$4,$5,$6,$7)`,
      [userId, String(account || '').slice(0, 120), success, reason || '', clientIp(req), String(extra.deviceName || '').slice(0, 120), String(extra.platform || '').slice(0, 60)])
  } catch { /* 记录失败不影响登录 */ }
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim())
  }
  return out
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b))
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

/** QQ 首次登录自动建号：用户名 qq_<随机>，邮箱为不可投递占位，密码随机不可用（只能 QQ 登录或后续设置密码） */
async function createQqUser(identity) {
  const { hash, salt } = hashPassword(randomToken(32))
  for (let attempt = 0; attempt < 5; attempt++) {
    const suffix = crypto.randomBytes(5).toString('hex')
    const username = 'qq_' + suffix
    const email = `qq_${sha256(identity.openid).slice(0, 24)}@qq.niangu.local`
    try {
      const row = await one(
        `insert into users (username, username_lower, email, email_lower, password_hash, password_salt, qq_openid, qq_unionid, qq_nickname)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
        [username, username, email, email, hash, salt, identity.openid, identity.unionid || null, identity.nickname || ''],
      )
      await query(`insert into user_profiles (user_id, nickname, avatar) values ($1, $2, $3)`,
        [row.id, identity.nickname || username, identity.avatar || ''])
      return row
    } catch (e) {
      // 并发下同一 openid 已建号 → 直接取已有用户；用户名撞车则重试
      const existing = await one('select * from users where qq_openid = $1', [identity.openid])
      if (existing) return existing
      if (attempt === 4) throw e
    }
  }
  throw new Error('qq_create_user_failed')
}

/**
 * 回调成功页：把会话写入 App 约定的 localStorage key（niangu.cloud.session.v1，
 * 格式 {token,user,at} 与前端一致），并 postMessage 给打开它的窗口。
 * 注意：与 App 不同源时 localStorage 不互通，App 需监听 postMessage 或在同一 WebView 内打开授权页。
 */
function qqResultPage(ok, message, payload) {
  const data = ok && payload ? JSON.stringify({ token: payload.token, user: payload.user, at: Date.now() }).replace(/</g, '\\u003c') : 'null'
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>念孤工具箱 · QQ 登录</title></head>
<body style="font-family:system-ui,sans-serif;text-align:center;padding:48px 20px">
<p style="font-size:17px">${message}</p>
<script>
(function(){var d=${data};
if(d){try{localStorage.setItem('niangu.cloud.session.v1',JSON.stringify(d))}catch(e){}
try{if(window.opener)window.opener.postMessage({type:'niangu-qq-login',session:d},'*')}catch(e){}}
setTimeout(function(){try{window.close()}catch(e){}},1200);})();
</script></body></html>`
}

function publicUser(u, p) {
  return {
    id: u.id, username: u.username, email: u.email, emailVerified: u.email_verified,
    qqBound: !!u.qq_openid, qqNickname: u.qq_nickname || '',
    status: u.status, statusReason: u.status_reason || '',
    createdAt: u.created_at, lastLoginAt: u.last_login_at,
    nickname: p?.nickname || u.username, avatar: p?.avatar || u.avatar_url || '', avatarUrl: u.avatar_url || p?.avatar || '', bio: p?.bio || '',
  }
}
function favOut(r) { return { itemId: r.item_id, kind: r.kind, payload: r.payload, deleted: r.deleted, clientUpdatedAt: r.client_updated_at, serverUpdatedAt: r.server_updated_at } }
function histOut(r) { return { contentId: r.content_id, kind: r.kind, payload: r.payload, deleted: r.deleted, clientUpdatedAt: r.client_updated_at, serverUpdatedAt: r.server_updated_at } }
