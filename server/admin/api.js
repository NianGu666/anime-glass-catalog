/* 念孤工具箱 · 运营管理后台 前端公共 API 客户端（独立网址，非 App 页面） */
window.NA = (function () {
  const TOKEN_KEY = 'niangu_admin_token'
  function token() { return sessionStorage.getItem(TOKEN_KEY) || '' }
  function setToken(t) { if (t) sessionStorage.setItem(TOKEN_KEY, t); else sessionStorage.removeItem(TOKEN_KEY) }
  async function api(method, path, body) {
    const headers = { 'content-type': 'application/json' }
    const t = token(); if (t) headers.authorization = 'Bearer ' + t
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    let data = null
    try { data = await res.json() } catch { data = { ok: false, error: { message: '响应不是 JSON' } } }
    if (res.status === 401 && !location.pathname.endsWith('/login.html')) { location.href = '/login.html'; throw new Error('未登录') }
    if (!res.ok) { const e = new Error(data && data.error ? data.error.message : ('HTTP ' + res.status)); e.data = data; e.status = res.status; throw e }
    return data
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }
  function fmt(ts) { if (!ts) return '—'; const d = new Date(ts); return isNaN(d) ? String(ts) : d.toLocaleString('zh-CN', { hour12: false }) }
  function bytes(n) { n = Number(n || 0); if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'; return (n / 1073741824).toFixed(2) + ' GB' }
  async function download(path) {
    const headers = {}
    const t = token(); if (t) headers.authorization = 'Bearer ' + t
    const res = await fetch(path, { headers })
    if (res.status === 401) { location.href = '/login.html'; throw new Error('未登录') }
    if (!res.ok) { let m = 'HTTP ' + res.status; try { const d = await res.json(); m = d?.error?.message || m } catch {} throw new Error(m) }
    const blob = await res.blob()
    const cd = res.headers.get('content-disposition') || ''
    const mm = /filename="?([^";]+)"?/.exec(cd)
    const name = mm ? mm[1] : 'export.csv'
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 3000)
  }
  /** 第二十四轮：multipart 文件上传（fetch + FormData；带 Bearer） */
  async function upload(path, file) {
    const fd = new FormData(); fd.append('file', file)
    const headers = {}
    const t = token(); if (t) headers.authorization = 'Bearer ' + t
    const res = await fetch(path, { method: 'POST', headers, body: fd })
    let data = null
    try { data = await res.json() } catch { data = { ok: false, error: { message: '响应不是 JSON' } } }
    if (res.status === 401 && !location.pathname.endsWith('/login.html')) { location.href = '/login.html'; throw new Error('未登录') }
    if (!res.ok) { const e = new Error(data && data.error ? data.error.message : ('HTTP ' + res.status)); e.data = data; e.status = res.status; throw e }
    return data
  }
  return { api, token, setToken, esc, fmt, bytes, download, upload }
})()
