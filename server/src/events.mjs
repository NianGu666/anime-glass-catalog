/**
 * 第二十一轮 · 第二期 · 事件埋点（白名单事件 + 去重 + 不记录敏感信息）
 */
import { query } from './db.mjs'

export const EVENT_TYPES = ['app_open', 'user_register', 'user_login', 'music_play', 'video_play', 'short_drama_play', 'live_play', 'favorite_add',
  // 线上既有事件类型（p22 白名单）保留，避免旧客户端上报被拒
  'play_start', 'play_complete', 'search', 'page_view', 'source_switch', 'feedback_submit']

export function sanitizeProps(props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return {}
  const out = {}
  let n = 0
  for (const [k, v] of Object.entries(props)) {
    if (n >= 12) break
    if (!/^[a-zA-Z0-9_.-]{1,32}$/.test(k)) continue
    if (/pass|token|secret|auth|cookie|session|email|phone|contact/i.test(k)) continue   // 敏感字段一律丢弃
    const key = k.slice(0, 32)
    if (typeof v === 'number' && Number.isFinite(v)) { out[key] = Math.round(v * 100) / 100; n++ }
    else if (typeof v === 'boolean') { out[key] = v; n++ }
    else if (typeof v === 'string') { out[key] = v.replace(/[\u0000-\u001f]/g, '').slice(0, 80); n++ }
  }
  return out
}

export async function recordEvent({ userId = null, eventType, module = '', deviceType = '', anonId = '', props = {}, dedupeKey = null }) {
  if (!EVENT_TYPES.includes(eventType)) return { ok: false, reason: 'unknown_event' }
  const clean = sanitizeProps(props)
  const anon = String(anonId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
  try {
    if (dedupeKey) {
      await query(`insert into events (user_id, event_type, module, device_type, anon_id, props, dedupe_key) values ($1,$2,$3,$4,$5,$6::jsonb,$7) on conflict (dedupe_key) where dedupe_key is not null do nothing`,
        [userId, eventType, String(module).slice(0, 40), String(deviceType).slice(0, 20), anon, JSON.stringify(clean), String(dedupeKey).slice(0, 120)])
    } else {
      await query(`insert into events (user_id, event_type, module, device_type, anon_id, props) values ($1,$2,$3,$4,$5,$6::jsonb)`,
        [userId, eventType, String(module).slice(0, 40), String(deviceType).slice(0, 20), anon, JSON.stringify(clean)])
    }
    return { ok: true }
  } catch { return { ok: false, reason: 'db_error' } }
}
