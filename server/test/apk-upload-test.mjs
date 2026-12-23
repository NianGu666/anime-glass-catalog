/** APK 上传测试：伪 APK 上传/下载/Range/魔数/类型/超限/未登录 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = '/tmp/niangu-apk-pg-' + Date.now()
const DLDIR = '/tmp/niangu-apk-dl-' + Date.now()
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))
const API = 'http://127.0.0.1:8830', ADMIN = 'http://127.0.0.1:8831'
const proc = spawn(process.execPath, ['src/index-all.mjs'], { cwd: SERVER, env: { ...process.env, PGLITE_DIR: PGDIR, API_PORT: '8830', ADMIN_PORT: '8831', ADMIN_INITIAL_PASSWORD: 'Admin@2026#Init', APK_DOWNLOAD_DIR: DLDIR, APK_MAX_BYTES: String(1024 * 1024) }, stdio: ['ignore', 'pipe', 'pipe'] })
let bootLog = ''
proc.stdout.on('data', (d) => { bootLog += d }); proc.stderr.on('data', (d) => { bootLog += d })
for (let i = 0; i < 60; i++) { try { const r = await fetch(API + '/api/health'); if (r.ok) break } catch {} await wait(300) }
try {
  const al = await fetch(ADMIN + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'Admin@2026#Init' }) }).then((r) => r.json())
  const tok = al.token
  rec('管理员登录', !!tok, bootLog.slice(0, 100))
  const apk = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), crypto.randomBytes(5000)])
  const sha = crypto.createHash('sha256').update(apk).digest('hex')
  const up = (buf, name, token) => {
    const fd = new FormData(); fd.append('version', '0.2.0'); fd.append('file', new Blob([buf]), name)
    return fetch(ADMIN + '/api/admin/versions/upload-apk', { method: 'POST', headers: token ? { authorization: 'Bearer ' + token, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.test' } : {}, body: fd })
  }
  const noAuth = await up(apk, 'app.apk', null)
  rec('未登录上传 401', noAuth.status === 401, String(noAuth.status))
  const badExt = await up(apk, 'app.zip', tok)
  rec('非 .apk 拒绝 400', badExt.status === 400, String(badExt.status))
  const badMagic = await up(Buffer.from('not a zip at all........'), 'app.apk', tok)
  rec('魔数校验拒绝 400', badMagic.status === 400, String(badMagic.status))
  const big = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1100 * 1024)])
  const tooBig = await up(big, 'app.apk', tok)
  rec('超限拒绝 413', tooBig.status === 413, String(tooBig.status))
  const okRes = await up(apk, 'app.apk', tok)
  const okData = await okRes.json()
  rec('上传成功 201 + downloadUrl/size/sha256', okRes.status === 201 && okData.downloadUrl.startsWith('https://example.test/downloads/niangu-0.2.0-') && okData.size === apk.length && okData.sha256 === sha, JSON.stringify(okData))
  rec('文件落盘 downloads 目录', fs.existsSync(path.join(DLDIR, okData.fileName)))
  const dl = await fetch(ADMIN + '/downloads/' + okData.fileName)
  const dlBuf = Buffer.from(await dl.arrayBuffer())
  rec('下载 200 + 内容一致 + APK Content-Type', dl.status === 200 && dlBuf.equals(apk) && (dl.headers.get('content-type') || '').includes('android.package-archive'), dl.headers.get('content-type'))
  const range = await fetch(ADMIN + '/downloads/' + okData.fileName, { headers: { range: 'bytes=0-99' } })
  const rangeBuf = Buffer.from(await range.arrayBuffer())
  rec('Range 断点续传 206', range.status === 206 && rangeBuf.length === 100, String(range.status))
  const missing = await fetch(ADMIN + '/downloads/nope-404.apk')
  rec('不存在文件 404', missing.status === 404, String(missing.status))
  const traversal = await fetch(ADMIN + '/downloads/..%2f..%2f.env.apk')
  rec('路径穿越拒绝 404', traversal.status === 404, String(traversal.status))
  const create = await fetch(ADMIN + '/api/admin/versions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok }, body: JSON.stringify({ version: '0.2.0', downloadUrl: okData.downloadUrl, releaseNotes: 'test', fileSize: okData.size, fileSha256: okData.sha256, fileName: okData.fileName }) }).then((r) => r.json())
  rec('版本记录保存 file_size/sha256', create.ok && Number(create.item.file_size) === apk.length && create.item.file_sha256 === sha, JSON.stringify(create.item?.file_size))
  const ver = await fetch(API + '/api/v1/version').then((r) => r.json())
  rec('/api/v1/version 返回下载地址', ver.latestVersion === '0.2.0' && ver.downloadUrl === okData.downloadUrl, ver.downloadUrl)
} finally {
  proc.kill('SIGTERM')
  await wait(500)
  const pass = out.filter(Boolean).length
  console.log(`\n${pass}/${out.length} passed`)
  process.exit(pass === out.length ? 0 : 1)
}
