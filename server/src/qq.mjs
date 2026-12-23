/**
 * 念孤工具箱 · QQ 互联 OAuth2 客户端（服务端）
 *
 * 凭据只从环境变量读：QQ_APP_ID / QQ_APP_KEY / QQ_REDIRECT_URI。
 * QQ_APP_KEY 与 access_token 绝不写入日志或响应。
 * QQ_GRAPH_BASE 仅供测试 mock，生产不要设置（默认 https://graph.qq.com）。
 */

export function qqConfig() {
  const appId = String(process.env.QQ_APP_ID || '').trim()
  const appKey = String(process.env.QQ_APP_KEY || '').trim()
  const redirectUri = String(process.env.QQ_REDIRECT_URI || '').trim()
  return { appId, appKey, redirectUri, configured: !!(appId && appKey && redirectUri) }
}

function graphBase() {
  return String(process.env.QQ_GRAPH_BASE || 'https://graph.qq.com').replace(/\/+$/, '')
}

export function qqAuthorizeUrl(cfg, state) {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.appId,
    redirect_uri: cfg.redirectUri,
    state,
    scope: 'get_user_info',
  })
  return `${graphBase()}/oauth2.0/authorize?${p.toString()}`
}

async function graphGet(pathname, params) {
  const url = `${graphBase()}${pathname}?${new URLSearchParams(params).toString()}`
  let r
  try {
    r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { accept: 'application/json' } })
  } catch {
    throw new Error('qq_upstream_unreachable')
  }
  const text = await r.text().catch(() => '')
  if (!r.ok) throw new Error('qq_upstream_http_' + r.status)
  return text
}

/** QQ 接口可能返回 JSON，也可能返回 callback({...}); 的 JSONP 包装 */
export function parseQqPayload(text) {
  const t = String(text || '').trim()
  const m = t.match(/^callback\s*\(([\s\S]*)\)\s*;?$/)
  const body = m ? m[1] : t
  try { return JSON.parse(body) } catch { return null }
}

/**
 * 用授权 code 换取 QQ 用户身份。
 * 返回 { openid, unionid, nickname, avatar }；失败抛 Error（message 为内部错误码，不含凭据）。
 */
export async function fetchQqIdentity(cfg, code) {
  // 1) code -> access_token（fmt=json 要求 JSON 返回）
  const tokenText = await graphGet('/oauth2.0/token', {
    grant_type: 'authorization_code',
    client_id: cfg.appId,
    client_secret: cfg.appKey,
    code,
    redirect_uri: cfg.redirectUri,
    fmt: 'json',
  })
  const token = parseQqPayload(tokenText)
  if (!token || token.error || !token.access_token) throw new Error('qq_token_failed')
  const accessToken = String(token.access_token)

  // 2) access_token -> openid / unionid
  const meText = await graphGet('/oauth2.0/me', { access_token: accessToken, unionid: '1', fmt: 'json' })
  const me = parseQqPayload(meText)
  if (!me || me.error || !me.openid) throw new Error('qq_openid_failed')
  const openid = String(me.openid)
  const unionid = me.unionid ? String(me.unionid) : ''

  // 3) 用户资料（昵称/头像）；失败不阻断登录，昵称留空
  let nickname = ''
  let avatar = ''
  try {
    const infoText = await graphGet('/user/get_user_info', {
      access_token: accessToken,
      oauth_consumer_key: cfg.appId,
      openid,
      fmt: 'json',
    })
    const info = parseQqPayload(infoText)
    if (info && Number(info.ret) === 0) {
      nickname = String(info.nickname || '').slice(0, 60)
      avatar = String(info.figureurl_qq_2 || info.figureurl_qq_1 || info.figureurl_2 || info.figureurl_1 || '').slice(0, 500)
    }
  } catch { /* 资料拉取失败不影响登录 */ }

  return { openid, unionid, nickname, avatar }
}
