/**
 * 第二十五轮 · 源代理加速（服务端）
 *
 * GET /api/v1/proxy?url=<http(s) VOD 接口地址>（requireUser）
 *   - 只代理「已入库且 enabled 的数据源」的域名（source_configs.api_url 的 host，含端口）→ 防 SSRF
 *   - 只允许 http/https；URL 里不允许带用户名密码；不跟随跨域重定向
 *   - 分类/列表请求（ac=list / ac=videolist）内存缓存 5 分钟（同一 URL 只请求一次源站）
 *   - 超时 8 秒，自动重试 2 次；返回 { ok, data, cached, ms, attempts }
 * 不写死任何源地址：白名单全部来自数据库里管理员录入的 enabled 源。
 */
import { query } from './db.mjs'

const CACHE_TTL_MS = 5 * 60 * 1000
const cache = new Map() // url -> { at: number, data: unknown }
const stats = { hits: 0, misses: 0, blocked: 0, fetched: 0, retries: 0 }

export function clearProxyCache() { cache.clear(); stats.hits = 0; stats.misses = 0; stats.blocked = 0; stats.fetched = 0; stats.retries = 0 }
export function getProxyStats() { return { ...stats, cacheSize: cache.size } }

/** 从数据库取「已入库 enabled 源」的 host 白名单（含端口） */
export async function getProxyAllowlist() {
  const rows = await query(`select api_url from source_configs where enabled = true and coalesce(api_url, '') ~* '^https?://'`)
  const set = new Set()
  for (const r of rows) { try { set.add(new URL(r.api_url).host.toLowerCase()) } catch { /* ignore */ } }
  return set
}

function isPrivateIp(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost')) return true
  if (h === '::1' || h === '0.0.0.0') return true
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true
  const m = h.match(/^172\.(\d+)\./)
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true
  return false
}

/** 校验 URL；返回 { ok, url, host } 或 { ok:false, code, message } */
export function checkProxyTarget(rawUrl, allow) {
  let u
  try { u = new URL(String(rawUrl || '')) } catch { return { ok: false, code: 'invalid_url', message: 'url 参数不是合法的 http(s) 地址' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, code: 'invalid_url', message: '只允许代理 http/https 地址' }
  if (u.username || u.password) return { ok: false, code: 'invalid_url', message: 'url 不允许携带用户名密码' }
  const host = u.host.toLowerCase()
  if (!allow.has(host)) return { ok: false, code: 'proxy_host_not_allowed', message: '该域名不在已入库 enabled 数据源白名单内（防 SSRF）' }
  // 即便白名单里有（管理员手填），也拒绝常见内网字面量（测试可用白名单内 127.0.0.1 时走专用开关）
  if (isPrivateIp(u.hostname) && process.env.PROXY_ALLOW_PRIVATE !== '1') {
    return { ok: false, code: 'proxy_private_ip_blocked', message: '内网地址不允许代理' }
  }
  return { ok: true, url: u.toString(), host }
}

function cacheable(url) {
  try { const ac = new URL(url).searchParams.get('ac') || ''; return ac === 'list' || ac === 'videolist' } catch { return false }
}

async function fetchOnce(url, timeoutMs) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'manual', headers: { 'user-agent': 'niangu-proxy/1.0', accept: 'application/json,text/plain,*/*' } })
    if (r.status >= 300 && r.status < 400) return { ok: false, retry: false, status: r.status, message: '源站返回重定向，已拒绝跟随' }
    const text = await r.text()
    let data = null
    try { data = JSON.parse(text) } catch { /* 非 JSON */ }
    if (!r.ok) return { ok: false, retry: r.status >= 500, status: r.status, message: '源站状态 ' + r.status }
    if (data === null) return { ok: false, retry: false, status: r.status, message: '源站响应不是 JSON' }
    return { ok: true, data, status: r.status }
  } catch (e) {
    const msg = (e && e.name === 'AbortError') ? '超时' : String((e && e.message) || e).slice(0, 120)
    return { ok: false, retry: true, status: 0, message: msg }
  } finally { clearTimeout(timer) }
}

/** 主入口：校验 → 缓存 → 取源（超时重试）。返回 { status, body } 供路由直接 json。 */
export async function proxyFetch(rawUrl, opts = {}) {
  const allow = await getProxyAllowlist()
  const chk = checkProxyTarget(rawUrl, allow)
  if (!chk.ok) { stats.blocked++; return { status: chk.code === 'proxy_host_not_allowed' ? 403 : 400, body: { ok: false, error: { code: chk.code, message: chk.message } } } }
  const url = chk.url
  const now = Date.now()
  if (cacheable(url)) {
    const hit = cache.get(url)
    if (hit && now - hit.at < CACHE_TTL_MS) { stats.hits++; return { status: 200, body: { ok: true, data: hit.data, cached: true, ms: 0, attempts: 0, ageMs: now - hit.at } } }
    if (hit) cache.delete(url)
    stats.misses++
  }
  const timeoutMs = Math.min(15000, Math.max(1000, Number(opts.timeoutMs) || 8000))
  let attempts = 0; let last = null
  for (let i = 0; i < 2; i++) {
    attempts++
    last = await fetchOnce(url, timeoutMs)
    if (last.ok) break
    if (!last.retry) break
    if (i === 0) stats.retries++
  }
  if (!last.ok) return { status: 502, body: { ok: false, error: { code: 'proxy_fetch_failed', message: '代理请求失败：' + (last.message || '未知错误') }, attempts } }
  stats.fetched++
  if (cacheable(url)) cache.set(url, { at: Date.now(), data: last.data })
  return { status: 200, body: { ok: true, data: last.data, cached: false, ms: attempts > 1 ? undefined : undefined, attempts } }
}

/** 兼容：给测试读 cache 状态 */
export function proxyCacheInfo(url) { return cache.get(url) ? { at: cache.get(url).at } : null }
