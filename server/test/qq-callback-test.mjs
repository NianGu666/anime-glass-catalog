/**
 * QQ 授权登录回调测试：本地 mock graph.qq.com，不真调腾讯。
 * 运行：node test/qq-callback-test.mjs
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.resolve(__dirname, '..')
const PGDIR = path.join(process.env.TMPDIR || '/tmp', 'niangu-qq-pg-' + Date.now())
const out = []
const rec = (n, ok, extra = '') => { out.push(!!ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' | ' + extra : '')) }
const wait = (ms = 300) => new Promise((r) => setTimeout(r, ms))

// ---- mock graph.qq.com ----
let mockMode = 'ok'
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  res.setHeader('content-type', 'application/json')
  if (u.pathname === '/oauth2.0/token') {
    if (mockMode === 'badcode' || u.searchParams.get('code') !== 'good-code') {
      return res.end(JSON.stringify({ error: 100020, error_description: 'code is reused' }))
    }
    if (u.searchParams.get('client_secret') !== 'test-app-key') return res.end(JSON.stringify({ error: 100021 }))
    return res.end(JSON.stringify({ access_token: 'mock-access-token', expires_in: 7776000, refresh_token: 'mock-refresh' }))
  }
  if (u.pathname === '/oauth2.0/me') {
    // 故意用 JSONP 包装，验证解析兼容
    return res.end('callback( {"client_id":"123456","openid":"OPENID_TEST_1","unionid":"UNIONID_TEST_1"} );')
  }
  if (u.pathname === '/user/get_user_info') {
    return res.end(JSON.stringify({ ret: 0, nickname: '测试QQ用户', figureurl_qq_2: 'https://example.com/a.png' }))
  }
  res.statusCode = 404; res.end('{}')
})
await new Promise((r) => mock.listen(0, '127.0.0.1', r))
const MOCK = `http://127.0.0.1:${mock.address().port}`

function startApi(env) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['src/index-api.mjs'], { cwd: SERVER, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    p.stdout.on('data', (d) => { buf += d; if (buf.includes('listening')) resolve(p) })
    p.stderr.on('data', (d) => { buf += d })
    p.on('exit', (code) => reject(new Error('api exited ' + code + ': ' + buf.slice(0, 500))))
    setTimeout(() => reject(new Error('api start timeout: ' + buf.slice(0, 500))), 15000)
  })
}

const API = 'http://127.0.0.1:8820'
const baseEnv = { PGLITE_DIR: PGDIR, API_PORT: '8820', API_HOST: '127.0.0.1' }

// ---- 1) 未配置：start/callback 均 503 ----
let srv = await startApi({ ...baseEnv, QQ_APP_ID: '', QQ_APP_KEY: '', QQ_REDIRECT_URI: '' })
try {
  const s = await fetch(API + '/api/v1/auth/qq/start')
  const sj = await s.json()
  rec('未配置 qq/start → 503 qq_not_configured', s.status === 503 && sj.error.code === 'qq_not_configured')
  const c = await fetch(API + '/api/v1/auth/qq/callback?code=x&state=y&format=json')
  const cj = await c.json()
  rec('未配置 qq/callback → 503 qq_not_configured', c.status === 503 && cj.error.code === 'qq_not_configured')
  const partial = await fetch(API + '/api/health')
  rec('health 正常', partial.status === 200)
} finally { srv.kill('SIGTERM'); await wait(400) }

// ---- 2) 已配置（mock 腾讯）----
srv = await startApi({
  ...baseEnv,
  QQ_APP_ID: '123456',
  QQ_APP_KEY: 'test-app-key',
  QQ_REDIRECT_URI: API + '/api/v1/auth/qq/callback',
  QQ_GRAPH_BASE: MOCK,
})
try {
  async function startFlow() {
    const r = await fetch(API + '/api/v1/auth/qq/start')
    const j = await r.json()
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0]
    const state = new URL(j.url).searchParams.get('state')
    return { status: r.status, url: j.url, cookie, state }
  }

  const f1 = await startFlow()
  rec('已配置 qq/start 返回 authorize URL + state + cookie',
    f1.status === 200 && f1.url.includes('/oauth2.0/authorize') && f1.url.includes('client_id=123456') && !!f1.state && f1.cookie.startsWith('qq_oauth_state='))

  // state 不匹配（无 cookie）
  const bad1 = await fetch(`${API}/api/v1/auth/qq/callback?code=good-code&state=${f1.state}&format=json`)
  rec('callback 无 cookie → 400 state 校验失败', bad1.status === 400 && (await bad1.json()).error.code === 'qq_state_mismatch')

  // 错误 code（腾讯返回 error）→ 502，且不泄露 key/token
  const fBad = await startFlow()
  const bad2 = await fetch(`${API}/api/v1/auth/qq/callback?code=wrong&state=${fBad.state}&format=json`, { headers: { cookie: fBad.cookie } })
  const bad2Text = await bad2.text()
  rec('callback 错误 code → 502 且响应不含 APP_KEY/token', bad2.status === 502 && !bad2Text.includes('test-app-key') && !bad2Text.includes('mock-access-token'))

  // 正常回调：自动建号 + 发 token（与普通登录一致）
  const cb = await fetch(`${API}/api/v1/auth/qq/callback?code=good-code&state=${f1.state}&format=json`, { headers: { cookie: f1.cookie } })
  const cbj = await cb.json()
  rec('callback 成功建号发 token', cb.status === 200 && cbj.ok === true && cbj.isNew === true && String(cbj.token).startsWith('ngu_'), JSON.stringify(cbj.user || {}).slice(0, 140))
  rec('新用户 qqBound + 昵称同步', cbj.user.qqBound === true && cbj.user.qqNickname === '测试QQ用户' && cbj.user.nickname === '测试QQ用户')

  const me = await fetch(API + '/api/v1/me', { headers: { authorization: 'Bearer ' + cbj.token } })
  const mej = await me.json()
  rec('QQ token 可调用 /api/v1/me', me.status === 200 && mej.user.id === cbj.user.id)

  // state 一次性：重放同一 state 被拒
  const replay = await fetch(`${API}/api/v1/auth/qq/callback?code=good-code&state=${f1.state}&format=json`, { headers: { cookie: f1.cookie } })
  rec('state 重放被拒（一次性）', replay.status === 400)

  // 再次 QQ 登录：同一用户，isNew=false
  const f2 = await startFlow()
  const cb2 = await fetch(`${API}/api/v1/auth/qq/callback?code=good-code&state=${f2.state}&format=json`, { headers: { cookie: f2.cookie } })
  const cb2j = await cb2.json()
  rec('再次 QQ 登录匹配已有用户', cb2.status === 200 && cb2j.isNew === false && cb2j.user.id === cbj.user.id)

  // HTML 成功页：写入 App 约定 localStorage key
  const f3 = await startFlow()
  const cb3 = await fetch(`${API}/api/v1/auth/qq/callback?code=good-code&state=${f3.state}`, { headers: { cookie: f3.cookie, accept: 'text/html' } })
  const html = await cb3.text()
  rec('HTML 成功页写入 niangu.cloud.session.v1', cb3.status === 200 && html.includes('niangu.cloud.session.v1') && html.includes('QQ 登录成功'))

  console.log('SUMMARY', out.filter(Boolean).length + '/' + out.length)
  if (out.some((x) => !x)) process.exitCode = 1
} finally {
  srv.kill('SIGTERM'); mock.close(); await wait(300)
  try { fs.rmSync(PGDIR, { recursive: true, force: true }) } catch {}
}
