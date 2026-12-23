/**
 * 第二十一轮 · 第二期 · 数据源智能调度
 *
 * - 定时巡检 source_configs（enabled=true 且 !manual_disabled）：HTTP 请求（超时上限 timeout_ms），记录响应时间
 * - 连续失败达到 fail_threshold → 自动暂时禁用（enabled=false, auto_disabled=true），写 dispatch 日志
 * - 后续巡检仍探测自动禁用的源，连续成功达到 recover_threshold → 自动恢复 enabled=true（不恢复 manual_disabled）
 * - 人工禁用优先级最高：manual_disabled=true 的源永不被自动启用
 * - 调度任务有内存锁防重复运行；并发受限 max_concurrency；不把配置读取成功当播放成功（只测 HTTP 可达）
 */
import { query, one } from './db.mjs'

let running = false
let timer = null
let schedulerStartedAt = 0
let tickBusy = false

export async function getDispatchSettings() {
  const s = await one('select * from dispatch_settings where id = 1')
  return s || { enabled: true, interval_seconds: 1800, timeout_ms: 8000, fail_threshold: 3, recover_threshold: 2, max_concurrency: 2 }
}

/** 第二十四轮：探测目标优先用 api_url（第二十三轮新增的源地址字段）；没有则退回 internal_key（旧数据） */
export function probeTargetOf(src) {
  const a = String(src?.api_url || '').trim()
  if (/^https?:\/\//i.test(a)) return a
  const k = String(src?.internal_key || '').trim()
  return /^https?:\/\//i.test(k) ? k : ''
}
export function isProbeable(src) { return !!probeTargetOf(src) }

/** 第三十一轮 · 云端来源配置版本号（任何会改变 /api/v1/sources 输出的操作都 +1） */
export async function getSourceConfigVersion() {
  try {
    const r = await one('select config_version from source_config_meta where id = 1')
    return Number(r?.config_version) || 1
  } catch { return 1 }
}
export async function bumpSourceConfigVersion() {
  try {
    const r = await one('update source_config_meta set config_version = config_version + 1, updated_at = now() where id = 1 returning config_version')
    if (r) return Number(r.config_version)
    await query('insert into source_config_meta (id) values (1) on conflict (id) do nothing')
    const r2 = await one('update source_config_meta set config_version = config_version + 1, updated_at = now() where id = 1 returning config_version')
    return Number(r2?.config_version) || 1
  } catch { return 0 }
}

/* ---------- 第三十一轮 · 来源真实三阶段检测（连接 → 内容 → 播放） ----------
 * 1) 连接检测：来源地址 HTTP 可访问（2xx/3xx）
 * 2) 内容检测：真实拿到分类（ac=list 的 class 数组）与列表（ac=videolist 的 list）；直播数 #EXTINF；音乐 Trending 有 data
 * 3) 播放检测：从真实列表里取一条播放地址，实际请求确认是有效媒体（m3u8 文本 / 视频/音频 content-type）
 * 绝不用「连接成功」冒充「播放成功」：三阶段结果分别落库（conn_status / content_status / play_status）。
 */
function isHttpUrl(u) { return /^https?:\/\//i.test(String(u || '').trim()) }
function withParam(api, k, v) { try { const u = new URL(api); u.searchParams.set(k, v); return u.toString() } catch { return '' } }

async function httpFetchText(url, timeoutMs, maxBytes = 400000, maxWaitMs = 15000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), Math.min(maxWaitMs, Math.max(1000, timeoutMs)))
  const t0 = Date.now()
  try {
    const res = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'follow' })
    const text = await res.text()
    return { ok: res.status >= 200 && res.status < 400, status: res.status, ms: Date.now() - t0, text: text.slice(0, maxBytes), contentType: String(res.headers.get('content-type') || ''), finalUrl: res.url || url }
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, text: '', contentType: '', error: e?.name === 'AbortError' ? 'timeout' : 'network_error' }
  } finally { clearTimeout(t) }
}
function parseJsonText(s) { try { return JSON.parse(s) } catch { return null } }

/** 第二阶段：内容检测 */
async function probeContent(src, timeoutMs) {
  const type = String(src.source_type || 'vod').toLowerCase()
  const api = probeTargetOf(src)
  if (!api) return { ok: false, skipped: true, error: 'no_probe_target', count: 0, sample: null }
  if (type === 'tvbox') return { ok: false, skipped: true, error: 'tvbox_unsupported', count: 0, sample: null }
  if (type === 'music') {
    const r = await httpFetchText(api.replace(/\/+$/, '') + '/tracks/trending?limit=1&app_name=niangu', timeoutMs)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
    const j = parseJsonText(r.text); const arr = j && Array.isArray(j.data) ? j.data : null
    if (!arr || !arr.length) return { ok: false, error: 'music_api_no_tracks', count: 0, sample: null }
    return { ok: true, count: arr.length, sample: arr[0], error: '' }
  }
  if (type === 'live') {
    const r = await httpFetchText(api, timeoutMs)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
    const lines = r.text.split(/\r?\n/)
    let count = 0; let sample = ''
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('#EXTINF')) { count++; if (!sample) sample = lines[i + 1] || '' }
    }
    if (!count) return { ok: false, error: 'no_channels', count: 0, sample: null }
    return { ok: true, count, sample, error: '' }
  }
  if (type === 'novel') {
    // Gutendex 公开图书 API 协议：{api}/books?page=1 → count + results[].formats(文本)
    const r = await httpFetchText(api.replace(/\/+$/, '') + '/books?page=1', Math.max(timeoutMs, 30000), 400000, 30000)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
    const j = parseJsonText(r.text); const arr = j && Array.isArray(j.results) ? j.results : null
    if (!arr || !arr.length) return { ok: false, error: 'novel_no_books', count: 0, sample: null }
    const b0 = arr[0]; const fmt = (b0 && b0.formats) || {}
    const textUrl = fmt['text/plain; charset=utf-8'] || fmt['text/plain; charset=us-ascii'] || fmt['text/html'] || ''
    return { ok: true, count: Number(j.count) || arr.length, sample: { ...b0, _textUrl: textUrl }, error: '' }
  }
  if (type === 'comic') {
    // xkcd 公开漫画 API：{api}/info.0.json → num / title / img
    const r = await httpFetchText(api.replace(/\/+$/, '') + '/info.0.json', timeoutMs)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
    const j = parseJsonText(r.text)
    if (!j || !j.num || !j.img) return { ok: false, error: 'comic_no_data', count: 0, sample: null }
    return { ok: true, count: Number(j.num) || 1, sample: j, error: '' }
  }
  if (type === 'wallpaper') {
    if (/haowallpaper\.com/i.test(api)) {
      // 哲风壁纸 haowallpaper.com：HTML 页面 JSON-LD ItemList（12 条/页）
      const r = await httpFetchText(api.replace(/\/+$/, '') + '/?page=1', 30000, 400000, 30000)
      if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
      const m = /"itemListElement"\s*:\s*(\[[\s\S]*?\])\s*\}/.exec(r.text)
      let arr = null; try { arr = m ? JSON.parse(m[1]) : null } catch { arr = null }
      if (!arr || !arr.length) return { ok: false, error: 'wallpaper_no_list', count: 0, sample: null }
      return { ok: true, count: arr.length, sample: { ...arr[0], _haowall: true }, error: '' }
    }
    // Lorem Picsum 公开图片 API：{api}/v2/list?page=1&limit=30 → 数组（id/author/download_url）
    const r = await httpFetchText(api.replace(/\/+$/, '') + '/v2/list?page=1&limit=30', timeoutMs)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status), count: 0, sample: null }
    const j = parseJsonText(r.text); const arr = Array.isArray(j) ? j : null
    if (!arr || !arr.length) return { ok: false, error: 'wallpaper_no_list', count: 0, sample: null }
    return { ok: true, count: arr.length, sample: arr[0], error: '' }
  }
  // vod / shortdrama / anime → 标准 VOD API（ac=list → ac=videolist）
  const c = await httpFetchText(withParam(api, 'ac', 'list'), timeoutMs)
  if (!c.ok) return { ok: false, error: c.error || ('HTTP ' + c.status), count: 0, sample: null }
  const cj = parseJsonText(c.text); const classes = cj && Array.isArray(cj.class) ? cj.class : null
  if (!classes || !classes.length) return { ok: false, error: 'no_class', count: 0, sample: null }
  const l = await httpFetchText(withParam(withParam(api, 'ac', 'videolist'), 'pg', '1'), timeoutMs)
  if (!l.ok) return { ok: false, error: l.error || ('HTTP ' + l.status), count: 0, sample: null }
  const lj = parseJsonText(l.text); const list = lj && Array.isArray(lj.list) ? lj.list : null
  if (!list || !list.length) return { ok: false, error: 'no_list', count: 0, sample: null }
  return { ok: true, count: Number(lj.total) || list.length, sample: list[0], error: '' }
}

/** 从 VOD 列表项的 vod_play_url 里取第一个 http(s) 播放地址（第1集$url#第2集$url → url） */
function firstPlayUrlFromVod(item) {
  const raw = String(item?.vod_play_url || item?.vod_play_url_1 || '')
  for (const seg of raw.split('#')) {
    const i = seg.indexOf('$')
    const u = i >= 0 ? seg.slice(i + 1) : seg
    if (isHttpUrl(u)) return u.trim()
  }
  return ''
}

/** 第三阶段：播放检测（实际请求播放地址，验证是有效媒体） */
async function probePlay(src, sample, timeoutMs) {
  const type = String(src.source_type || 'vod').toLowerCase()
  if (type === 'tvbox') return { ok: false, skipped: true, error: 'tvbox_unsupported' }
  if (type === 'novel') {
    // 实际阅读检测：取书的 text/plain 前 2000 字确认是真实正文
    const tu = String(sample?._textUrl || sample?.formats?.['text/plain; charset=utf-8'] || sample?.formats?.['text/plain; charset=us-ascii'] || '')
    if (!isHttpUrl(tu)) return { ok: false, skipped: true, error: 'novel_no_text_url' }
    const r = await httpFetchText(tu, timeoutMs, 4000)
    if (!r.ok || r.text.length < 200) return { ok: false, error: r.error || 'novel_text_empty' }
    return { ok: true, error: '' }
  }
  if (type === 'comic') {
    // 实际章节+图片加载检测：取 img 确认返回图片字节
    const iu = String(sample?.img || '')
    if (!isHttpUrl(iu)) return { ok: false, skipped: true, error: 'comic_no_image' }
    const r = await httpFetchText(iu, timeoutMs, 2000)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status) }
    if (/image\//.test(r.contentType) || r.text.length > 1000) return { ok: true, error: '' }
    return { ok: false, error: 'comic_image_invalid' }
  }
  if (type === 'wallpaper') {
    if (sample && sample._haowall) {
      // 哲风壁纸：抓详情页 JSON-LD ImageObject contentUrl 原图 → 请求原图确认是图片
      const pageUrl = String(sample.url || '')
      if (!isHttpUrl(pageUrl)) return { ok: false, skipped: true, error: 'wallpaper_no_page' }
      const ph = await httpFetchText(pageUrl, 30000, 400000, 30000)
      if (!ph.ok) return { ok: false, error: ph.error || ('HTTP ' + ph.status) }
      const blocks = ph.text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || []
      let cu = ''
      for (const bl of blocks) {
        if (!bl.includes('ImageObject')) continue
        try { const j = JSON.parse(bl.replace(/^<script[^>]*>/, '').replace(/<\/script>$/, '')); if (j && j.contentUrl) { cu = String(j.contentUrl); break } } catch { /* try next */ }
      }
      if (!isHttpUrl(cu)) return { ok: false, error: 'wallpaper_no_image' }
      const ir = await httpFetchText(cu, 30000, 2000, 30000)
      if (!ir.ok) return { ok: false, error: ir.error || ('HTTP ' + ir.status) }
      if (/image\//.test(ir.contentType) || ir.text.length > 500) return { ok: true, error: '' }
      return { ok: false, error: 'wallpaper_image_invalid' }
    }
    // 实际图片加载+下载检测：download_url 可下载
    const du = String(sample?.download_url || '')
    if (!isHttpUrl(du)) return { ok: false, skipped: true, error: 'wallpaper_no_image' }
    const r = await httpFetchText(du, timeoutMs, 2000)
    if (!r.ok) return { ok: false, error: r.error || ('HTTP ' + r.status) }
    if (/image\//.test(r.contentType) || r.text.length > 1000) return { ok: true, error: '' }
    return { ok: false, error: 'wallpaper_image_invalid' }
  }
  let url = ''
  if (type === 'live') url = String(sample || '').trim()
  else if (type === 'music') {
    const id = String(sample?.id || sample?.track_id || '')
    if (!id) return { ok: false, skipped: true, error: 'no_track_id' }
    url = probeTargetOf(src).replace(/\/+$/, '') + '/tracks/' + encodeURIComponent(id) + '/stream?app_name=niangu'
  } else url = firstPlayUrlFromVod(sample)
  if (!isHttpUrl(url)) return { ok: false, skipped: true, error: 'no_play_url' }
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), Math.min(15000, Math.max(1000, timeoutMs)))
  try {
    const res = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'follow' })
    const ct = String(res.headers.get('content-type') || '').toLowerCase()
    const head = await res.text().catch(() => '')
    if (!(res.status >= 200 && res.status < 400)) return { ok: false, error: 'HTTP ' + res.status }
    if (head.includes('#EXTM3U')) return { ok: true, error: '' }
    if (/video\/|audio\//.test(ct) || /\.(mp4|m4a|mp3|aac|flv)(\?|$)/i.test(url)) return { ok: true, error: '' }
    return { ok: false, error: 'not_media' }
  } catch (e) {
    return { ok: false, error: e?.name === 'AbortError' ? 'timeout' : 'network_error' }
  } finally { clearTimeout(t) }
}

/** 三阶段检测整合（供 checkSourceById 调用）→ 返回 {conn, content, play} + 写 source_check_history / source_recovery_events */
async function runThreeStage(src, timeoutMs, connProbe) {
  const conn = { ok: !!connProbe?.ok, ms: connProbe?.latency ?? null, error: connProbe?.error || '' }
  let content = { ok: false, skipped: true, error: '', count: 0, sample: null }
  let play = { ok: false, skipped: true, error: '' }
  if (conn.ok) {
    try { content = await probeContent(src, timeoutMs) } catch { content = { ok: false, error: 'content_check_error', count: 0, sample: null } }
    if (content.ok) { try { play = await probePlay(src, content.sample, timeoutMs) } catch { play = { ok: false, error: 'play_check_error' } } }
  }
  return { conn, content, play }
}

/** 把三阶段结果落库 + 记录阶段变化（失败/恢复记录） */
async function saveThreeStageResults(src, st) {
  const prev = await one('select conn_status, content_status, play_status, play_sample from source_configs where id = $1', [src.id])
  let changed = false
  const cs = st.conn.ok ? 'ok' : 'fail'
  const cts = st.content.skipped ? 'unknown' : (st.content.ok ? 'ok' : 'fail')
  const ps = st.play.skipped ? 'unknown' : (st.play.ok ? 'ok' : 'fail')
  const sampleHost = (() => { try { return new URL(String(st.play.sampleUrl || st.content.sample?.vod_play_url || '')).host || '' } catch { return '' } })()
  await query(`update source_configs set conn_status=$2, conn_ms=$3, conn_checked_at=now(), conn_error=$4,
      content_status=$5, content_count=$6, content_checked_at=now(), content_error=$7,
      play_status=$8, play_checked_at=now(), play_error=$9, play_sample=$10,
      use_status=$8, use_checked_at=now(), use_error=$9, use_sample=$10, updated_at=now() where id=$1`,
    [src.id, cs, st.conn.ms, String(st.conn.error || '').slice(0, 200), cts, st.content.count || 0, String(st.content.error || '').slice(0, 200),
     ps, String(st.play.error || '').slice(0, 200), sampleHost])
  try { await query('insert into source_check_history (source_id, conn_ok, conn_ms, conn_error, content_ok, content_count, content_error, play_ok, play_error, play_sample) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [src.id, st.conn.ok, st.conn.ms, String(st.conn.error || '').slice(0, 200), !st.content.skipped && st.content.ok, st.content.count || 0, String(st.content.error || '').slice(0, 200), !st.play.skipped && st.play.ok, String(st.play.error || '').slice(0, 200), sampleHost]) } catch { /* ignore */ }
  // 阶段变化记录（fail → recover 单独记）
  const pairs = [['conn', prev?.conn_status, cs], ['content', prev?.content_status, cts], ['play', prev?.play_status, ps]]
  for (const [stage, oldV, newV] of pairs) {
    if (newV === 'unknown') continue
    if ((oldV || 'unknown') !== newV) changed = true
    if (newV === 'fail' && oldV !== 'fail') {
      try { await query('insert into source_recovery_events (source_id, source_name, kind, stage, reason) values ($1,$2,$3,$4,$5)', [src.id, src.name || '', 'fail', stage, String(st[stage]?.error || '').slice(0, 200)]) } catch { /* ignore */ }
    } else if (newV === 'ok' && (oldV === 'fail' || oldV === 'unknown') && stage !== 'conn') {
      // 只在「从失败恢复」时记 recover，首次检测成功不刷记录
      if (oldV === 'fail') { try { await query('insert into source_recovery_events (source_id, source_name, kind, stage, reason) values ($1,$2,$3,$4,$5)', [src.id, src.name || '', 'recover', stage, '检测通过']) } catch { /* ignore */ } }
    }
  }
  return changed
}

async function probeSource(src, timeoutMs) {
  // 只探测 http(s) 目标：非 URL 的内部标识不做网络请求（也不会被当作失败计数 → 不会误自动禁用）
  if (isProbeable(src)) {
    const url = probeTargetOf(src)
    // 超时必须有上限（1s ~ 15s，且不超过配置的 timeout_ms 上限 15s）
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), Math.min(15000, Math.max(1000, timeoutMs)))
    const t0 = Date.now()
    try {
      const res = await fetch(url, { method: 'GET', signal: ctl.signal, redirect: 'manual' })
      const latency = Date.now() - t0
      if (res.status >= 200 && res.status < 400) return { ok: true, latency, error: '' }
      return { ok: false, latency, error: 'HTTP ' + res.status }
    } catch (e) {
      return { ok: false, latency: Date.now() - t0, error: (e?.name === 'AbortError') ? 'timeout' : 'network_error' }
    } finally { clearTimeout(t) }
  }
  return { ok: false, latency: 0, error: 'no_probe_target', skipped: true }
}

async function ensureHealthRow(src) {
  let h = await one('select * from source_health where source_id = $1', [src.id])
  if (!h) {
    await query('insert into source_health (source_id) values ($1) on conflict (source_id) do nothing', [src.id])
    h = await one('select * from source_health where source_id = $1', [src.id])
  }
  return h
}

async function logDispatch(srcId, name, action, detail = {}) {
  try { await query('insert into source_dispatch_logs (source_id, source_name, action, detail) values ($1,$2,$3,$4::jsonb)', [srcId, name || '', action, JSON.stringify(detail)]) } catch { /* ignore */ }
}

/** 对单个数据源执行一次健康检查（含阈值判定 + 自动禁用/恢复） */
export async function checkSourceById(id, { manual = false } = {}) {
  const src = await one('select * from source_configs where id = $1', [id])
  if (!src) return null
  const s = await getDispatchSettings()
  let h = await ensureHealthRow(src)
  // 人工禁用优先级最高：处于人工禁用状态的来源不参与探测/自动恢复（必须由管理员手动启用）
  if (h.manual_disabled) return { sourceId: src.id, skipped: true, reason: 'manual_disabled', ok: false, latencyMs: null, health: h.health }
  const probe = await probeSource(src, Number(s.timeout_ms) || 8000)
  // 未配置可探测的 http(s) 目标：跳过（不计失败、不改健康度、不写日志），绝不把配置读取当成可用/不可用
  if (probe.skipped) {
    await query('update source_health set last_checked_at = now() where source_id = $1', [src.id])
    return { sourceId: src.id, skipped: true, reason: 'no_probe_target', ok: false, latencyMs: null, health: h.health }
  }
  // 第三十一轮 · 三阶段检测（连接 → 内容 → 播放），分别落库（绝不把连接成功当播放成功）
  let three = null; let threeChanged = false
  try { three = await runThreeStage(src, Number(s.timeout_ms) || 8000, probe); threeChanged = await saveThreeStageResults(src, three) } catch { /* 三阶段检测失败不影响健康判定 */ }
  let failed = Number(h.consecutive_failures) || 0
  let ok = Number(h.consecutive_successes) || 0
  let health = h.health; let autoDisabled = !!h.auto_disabled; let reason = h.auto_reason || ''
  let latency = h.last_latency_ms
  if (probe.ok) {
    ok += 1; failed = 0; latency = probe.latency
    if (autoDisabled && ok >= Number(s.recover_threshold || 2) && !h.manual_disabled) {
      autoDisabled = false; health = 'healthy'; reason = ''
      await query('update source_configs set enabled = true, updated_at = now() where id = $1 and not coalesce((select manual_disabled from source_health where source_id = $1), false)', [src.id])
      await logDispatch(src.id, src.name, 'auto_enable', { latencyMs: probe.latency, successes: ok })
    } else if (autoDisabled) { health = 'disabled_auto' }
    else if (failed === 0 && ok >= 1 && health !== 'healthy') { health = 'healthy'; reason = '' }
  } else {
    failed += 1; ok = 0
    if (failed >= Number(s.fail_threshold || 3) && !h.manual_disabled) {
      if (!autoDisabled) { await logDispatch(src.id, src.name, 'auto_disable', { failures: failed, error: probe.error }) }
      autoDisabled = true; health = 'disabled_auto'; reason = probe.error || 'unreachable'
      await query('update source_configs set enabled = false, updated_at = now() where id = $1 and not coalesce((select manual_disabled from source_health where source_id = $1), false)', [src.id])
    } else {
      health = failed >= 1 ? 'degraded' : health; if (health === 'disabled_auto' && !autoDisabled) health = 'degraded'
      if (!autoDisabled) reason = probe.error || ''
    }
  }
  await query(`update source_health set last_ok_at = case when $2 then now() else last_ok_at end,
      last_fail_at = case when $2 then last_fail_at else now() end,
      last_latency_ms = $3, consecutive_failures = $4, consecutive_successes = $5, health = $6,
      auto_disabled = $7, auto_disabled_at = case when $7 and not auto_disabled then now() when not $7 then null else auto_disabled_at end,
      auto_reason = $8, last_checked_at = now(), updated_at = now() where source_id = $1`,
    [src.id, probe.ok, latency, failed, ok, health, autoDisabled, reason])
  await logDispatch(src.id, src.name, probe.ok ? 'check_ok' : 'check_fail', { latencyMs: probe.latency, error: probe.error, health, failures: failed })
  // 第三十一轮：三阶段检测阶段变化时 bump 配置版本（App 可感知来源可用性变化）
  const tOut = three ? { conn: three.conn.ok, content: three.content.ok && !three.content.skipped, play: three.play.ok && !three.play.skipped, contentCount: three.content.count || 0, playError: three.play.error || '', contentError: three.content.error || '' } : null
  if (threeChanged) { try { await bumpSourceConfigVersion() } catch { /* ignore */ } }
  return { sourceId: src.id, ok: probe.ok, latencyMs: probe.latency, error: probe.error, health, failures: failed, three: tOut }
}

/** 全量巡检（带并发限制 + 防重复运行锁） */
export async function runDispatchOnce({ force = false, sourceIds = null, trigger = 'manual' } = {}) {
  if (running && !force) return { skipped: true, reason: 'already_running' }
  running = true
  const t0 = Date.now()
  try {
    const s = await getDispatchSettings()
    let list = []
    if (sourceIds && sourceIds.length) list = sourceIds
    else {
      // 只巡检：可探测（internal_key 为 http(s) 地址）、未人工禁用、且处于启用或自动禁用（待恢复探测）状态的来源
      const rows = await query(`select c.id from source_configs c left join source_health h on h.source_id = c.id
        where (coalesce(c.api_url, '') ~* '^https?://' or c.internal_key ~* '^https?://') and coalesce(h.manual_disabled, false) = false and (c.enabled = true or coalesce(h.auto_disabled, false) = true) order by c.id`)
      list = rows.map((r) => r.id)
    }
    const results = []
    const conc = Math.min(5, Math.max(1, Number(s.max_concurrency) || 2))
    let idx = 0
    async function worker() { while (idx < list.length) { const my = list[idx++]; try { results.push(await checkSourceById(my)) } catch { /* ignore */ } } }
    await Promise.all(Array.from({ length: conc }, () => worker()))
    const okCount = results.filter((r) => r && r.ok).length
    // 第二十四轮：调度运行记录（dispatch_runs）—— 每次运行一条，供「调度状态」与重启恢复用
    try { await query('insert into dispatch_runs (trigger, finished_at, duration_ms, checked, ok_count, fail_count) values ($1, now(), $2, $3, $4, $5)', [String(trigger).slice(0, 20), Date.now() - t0, results.length, okCount, results.length - okCount]) } catch { /* ignore */ }
    return { skipped: false, checked: results.length, okCount, results }
  } finally { running = false }
}

/** 第二十四轮：调度器运行状态（供后台「调度状态」显示） */
export async function getSchedulerStatus() {
  let lastRun = null
  try { lastRun = await one('select id, trigger, started_at, finished_at, duration_ms, checked, ok_count, fail_count from dispatch_runs order by id desc limit 1') } catch { /* ignore */ }
  let s = null
  try { s = await getDispatchSettings() } catch { /* ignore */ }
  const intervalSec = Number(s?.interval_seconds) || 1800
  const lastAt = lastRun ? new Date(lastRun.started_at).getTime() : 0
  const nextRunAt = lastAt ? new Date(lastAt + intervalSec * 1000).toISOString() : null
  return { running: !!timer, startedAt: schedulerStartedAt || null, intervalSeconds: intervalSec, enabled: !!s?.enabled, lastRun, nextRunAt, now: new Date().toISOString() }
}

export function startScheduler() {
  if (timer) return
  schedulerStartedAt = Date.now()
  // 第二十四轮：真正按 interval_seconds 调度（默认 1800 秒 = 30 分钟）。
  // —— 每 30 秒检查一次「距上次 scheduler 运行是否已到间隔」；上次运行时间读 dispatch_runs（落库 → 进程重启后恢复节奏）。
  const tick = async () => {
    if (tickBusy) return
    tickBusy = true
    try {
      const s = await getDispatchSettings()
      if (!s.enabled) return
      const last = await one("select started_at from dispatch_runs where trigger = 'scheduler' order by id desc limit 1")
      const intervalMs = Math.max(30, Number(s.interval_seconds) || 1800) * 1000
      const lastAt = last ? new Date(last.started_at).getTime() : 0
      if (!lastAt || Date.now() - lastAt >= intervalMs) await runDispatchOnce({ trigger: 'scheduler' })
    } catch { /* ignore */ } finally { tickBusy = false }
  }
  setTimeout(() => { void tick() }, 10000).unref?.()
  timer = setInterval(() => { void tick() }, 30 * 1000)
  timer.unref?.()
}
export function stopScheduler() { if (timer) clearInterval(timer); timer = null; schedulerStartedAt = 0 }

/** 健康来源排序（App 用）：人工启用且非自动禁用；健康在前、响应快在前 */
export async function listHealthySourcesForApp() {
  // 第二十三轮 v3：在「只下发 enabled=true 且健康可用来源」的基础上，补充 App 需要的真实源地址字段：
  // name / type(source_type) / api_url / category / sort_order；不暴露 internal_key / config_status / error 等后台字段。
  const rows = await query(`select c.id, c.name, c.internal_key, c.compat, c.enabled, coalesce(h.health,'unknown') as health, coalesce(h.last_latency_ms, c.response_ms) as last_latency_ms,
      coalesce(h.manual_disabled,false) as manual_disabled, coalesce(h.auto_disabled,false) as auto_disabled,
      c.api_url, c.source_type, c.category, c.sort_order,
      coalesce(h.consecutive_successes,0) as consecutive_successes, coalesce(h.consecutive_failures,0) as consecutive_failures,
      c.conn_status, c.content_status, c.play_status, c.content_count, c.conn_checked_at, c.content_checked_at, c.play_checked_at
    from source_configs c left join source_health h on h.source_id = c.id
    where c.enabled = true and coalesce(h.auto_disabled, false) = false and coalesce(h.manual_disabled, false) = false
      and coalesce(h.health, 'unknown') in ('healthy', 'unknown', 'degraded')`)
  // 第二十四轮：按 response_ms（last_latency_ms）升序下发；未测速的排后面，再按 sort_order / id
  // 第三十一轮 · 智能调度排序：内容/播放检测通过的优先，其次成功率，再响应速度，再 sort_order / id
  const score = (r) => {
    const play = r.play_status === 'ok' ? 2 : (r.content_status === 'ok' ? 1 : 0)
    const cs = Number(r.consecutive_successes) || 0, cf = Number(r.consecutive_failures) || 0
    const rate = cs + cf > 0 ? cs / (cs + cf) : 0.5
    return { play, rate }
  }
  return rows.sort((a, b) => {
    const sa = score(a), sb = score(b)
    if (sa.play !== sb.play) return sb.play - sa.play
    if (Math.abs(sa.rate - sb.rate) > 0.05) return sb.rate - sa.rate
    const la = a.last_latency_ms, lb = b.last_latency_ms
    if (la === null || la === undefined) { if (lb !== null && lb !== undefined) return 1 } else if (lb === null || lb === undefined) return -1
    else if (la !== lb) return la - lb
    const oa = Number(a.sort_order) || 0, ob = Number(b.sort_order) || 0
    if (oa !== ob) return oa - ob
    return Number(a.id) - Number(b.id)
  }).map((r) => ({
    id: Number(r.id), name: r.name, health: r.health, latencyMs: r.last_latency_ms ?? null,
    type: r.source_type || 'vod', apiUrl: r.api_url || '', category: r.category || '', sortOrder: Number(r.sort_order) || 0,
    contentStatus: r.content_status || 'unknown', playStatus: r.play_status || 'unknown', contentCount: Number(r.content_count) || 0,
    successRate: (() => { const s = Number(r.consecutive_successes) || 0, f = Number(r.consecutive_failures) || 0; return s + f > 0 ? Math.round((s / (s + f)) * 100) / 100 : null })(),
  }))
}
