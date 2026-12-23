/**
 * 第三十轮 · 云端自动更新 · 接口测试
 * 覆盖：/api/v1/version 返回 sha256/fileSize/channel/checkIntervalHours/retryCount；channel 过滤；
 *       /api/admin/versions/upload-apk（multipart，校验 ZIP 头）→ /downloads/:file 可下载 + 下载统计；
 *       普通更新/强制更新/暂停/下线；上传非 APK 400；未登录 401；版本信息接口只读（POST 404/405）。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = (process.env.TMPDIR || '/tmp') + '/niangu-r30-' + Date.now()
const DL = (process.env.TMPDIR || '/tmp') + '/niangu-r30-dl-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8980', ADMIN = 'http://127.0.0.1:8981'

const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, DOWNLOAD_DIR: DL, API_PORT: '8980', ADMIN_PORT: '8981', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', DISPATCH_AUTOSTART: '0' }, stdio: ['ignore', 'pipe', 'pipe'] })
for (let i = 0; i < 80; i++) { try { if ((await fetch(API + '/api/health')).ok) break } catch {} await wait(300) }

const j = async (m, u, b, tok) => { const h = { 'content-type': 'application/json' }; if (tok) h.authorization = 'Bearer ' + tok; const r = await fetch(u, { method: m, headers: h, body: b === undefined ? undefined : JSON.stringify(b) }); let d = null; try { d = await r.json() } catch {} return { status: r.status, data: d } }

// 用真实的已签名 APK（release/念孤工具箱-v0.1.1-内测版.apk）作为上传样本
const REAL_APK = path.resolve(__dirname, '..', '..', 'release', '念孤工具箱-v0.1.1-内测版.apk')
const apk = fs.existsSync(REAL_APK) ? fs.readFileSync(REAL_APK) : null

try {
  const aTok = (await j('POST', ADMIN + '/api/admin/login', { username: 'admin', password: 'Admin@2026#Init' })).data.token
  rec('0. 管理员登录', !!aTok)

  // 1) 版本信息接口（无版本时）
  const v0 = await j('GET', API + '/api/v1/version')
  rec('1. GET /api/v1/version 200 且返回 sha256/fileSize/checkIntervalHours/retryCount 字段', v0.status === 200 && 'sha256' in v0.data && 'fileSize' in v0.data && typeof v0.data.checkIntervalHours === 'number' && typeof v0.data.retryCount === 'number')
  rec('1. 版本信息接口只读（POST /api/v1/version → 404）', (await j('POST', API + '/api/v1/version', { version: '9.9.9' })).status === 404)

  // 2) 上传 APK（multipart）
  rec('2. 测试用真实已签名 APK 存在', !!apk && apk.length > 1000000, apk ? String(apk.length) : 'missing')
  const fd = new FormData(); fd.append('file', new Blob([apk]), 'niangu-app-test.apk')
  const up = await fetch(ADMIN + '/api/admin/versions/upload-apk', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fd })
  const upd = await up.json()
  rec('2. POST /api/admin/versions/upload-apk → 200 filename/url/size/sha256', up.status === 200 && !!upd.filename && String(upd.url).startsWith('/downloads/') && upd.size === apk.length && /^[0-9a-f]{64}$/.test(upd.sha256), JSON.stringify(upd).slice(0, 160))
  rec('2. 上传响应带证书指纹 certSha256（签名校验通过）', /^[0-9A-F:]{90,}$/.test(String(upd.certSha256 || '')), String(upd.certSha256 || '').slice(0, 30))
  rec('2. 未登录上传 → 401', (await fetch(ADMIN + '/api/admin/versions/upload-apk', { method: 'POST' })).status === 401)
  const fdB = new FormData(); fdB.append('file', new Blob([Buffer.from('not a zip')]), 'bad.apk')
  const upB = await fetch(ADMIN + '/api/admin/versions/upload-apk', { method: 'POST', headers: { authorization: 'Bearer ' + aTok }, body: fdB })
  rec('2. 非 APK 文件 → 400', upB.status === 400)

  // 3) 发布版本（引用上传的 downloadUrl）
  const dlUrl = (await j('GET', ADMIN + '/api/admin/versions', undefined, aTok)).data.items.length
  const v1 = await j('POST', ADMIN + '/api/admin/versions', { version: '0.1.2', downloadUrl: 'https://ilsmom-jcvc.go.altare.global' + upd.url, releaseNotes: '测试更新日志', forceUpdate: false, status: 'published', channel: 'test', sha256: upd.sha256, fileSize: upd.size }, aTok)
  rec('3. 发布版本（含 sha256/fileSize/channel）201', v1.status === 201 && v1.data.item.sha256 === upd.sha256 && Number(v1.data.item.file_size) === upd.size && v1.data.item.channel === 'test')
  const vv = await j('GET', API + '/api/v1/version?channel=test')
  rec('3. /api/v1/version?channel=test 返回 0.1.2 + sha256 + fileSize', vv.data.latestVersion === '0.1.2' && vv.data.sha256 === upd.sha256 && vv.data.fileSize === upd.size, JSON.stringify(vv.data).slice(0, 200))
  rec('3. 其它渠道不发 test 版本（?channel=qa → 空）', (await j('GET', API + '/api/v1/version?channel=qa')).data.latestVersion === '')

  // 4) 下载 + 统计
  const df = await fetch(API + upd.url)
  const dbuf = Buffer.from(await df.arrayBuffer())
  rec('4. GET /downloads/:file → 200 APK 字节一致', df.status === 200 && dbuf.equals(apk))
  const dls = await j('GET', ADMIN + '/api/admin/versions/downloads', undefined, aTok)
  rec('4. 下载统计：total ≥ 1 且版本 0.1.2 有计数', dls.data.total >= 1 && dls.data.items.some((x) => x.version === '0.1.2' && x.count >= 1), JSON.stringify(dls.data.items).slice(0, 120))
  rec('4. 未登记文件名 404 / 非法文件名 400', (await fetch(API + '/downloads/..%2Fetc%2Fpasswd')).status >= 400)

  // 5) 状态：暂停 / 强制 / 下线
  await j('PATCH', ADMIN + '/api/admin/versions/' + v1.data.item.id, { status: 'paused' }, aTok)
  rec('5. 暂停发布 → /api/v1/version 不再返回 0.1.2', (await j('GET', API + '/api/v1/version')).data.latestVersion === '')
  await j('PATCH', ADMIN + '/api/admin/versions/' + v1.data.item.id, { status: 'published', forceUpdate: true }, aTok)
  const vf = await j('GET', API + '/api/v1/version')
  rec('5. 恢复发布 + 强制更新 → forceUpdate true', vf.data.latestVersion === '0.1.2' && vf.data.forceUpdate === true)
  await j('PATCH', ADMIN + '/api/admin/versions/' + v1.data.item.id, { status: 'withdrawn' }, aTok)
  rec('5. 下线 → 不再返回', (await j('GET', API + '/api/v1/version')).data.latestVersion === '')

  // 6) 更新设置（检查间隔 / 重试）
  const st = await j('PUT', ADMIN + '/api/admin/versions/settings', { checkIntervalHours: 3, retryCount: 1 }, aTok)
  rec('6. PUT /api/admin/versions/settings → 保存 3h / 1 次', st.status === 200 && st.data.settings.check_interval_hours === 3 && st.data.settings.retry_count === 1)
  rec('6. /api/v1/version 返回 checkIntervalHours=3 retryCount=1', (await j('GET', API + '/api/v1/version')).data.checkIntervalHours === 3 && (await j('GET', API + '/api/v1/version')).data.retryCount === 1)

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
} catch (e) { console.log('TEST ERROR', (e && e.stack) || e); console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length + ' (aborted)') } finally { proc.kill('SIGTERM'); await wait(400); try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}; try { fs.rmSync(DL, { recursive: true, force: true }) } catch {} }
