import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { withTimeout } from './async.js'

// DiskWala 27.8 (see diskdrive/diskwala-v27.8-findings.md):
// - POST udapi.diskwala.com/api/v1/file/temp_info {id} is public but returns
//   metadata only (masked name, size, type, extension) — no playable URL.
// - The first-party playable URL is only issued by the attestation-gated APK
//   endpoint POST api.diskwala.com/api/v2/android/np_lelo|pp_lelo (session
//   Bearer + X-DW-Kid/Ts/Nonce/Sig from an AndroidKeyStore attested key +
//   encrypted fileInfo/url) — it cannot be minted from a webview/server, and
//   other-package signers are rejected as modified_app (verified on-device).
// - Fallbacks (best-effort, third-party): diskwala-videodownloader.com
//   GET /api/resolve/{id} (metadata today; stream_url once their stream
//   endpoint unlocks), then the diskwaala.com web resolver
//   POST miniapp.diskwaala.com/api/wrequest {url}, polled until completed.
//   Both are unofficial and may break without notice.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const DISKWALA_API = 'https://udapi.diskwala.com/api/v1'
const DISKWALA_FALLBACK_API = 'https://miniapp.diskwaala.com/api/wrequest'
const DISKWALA_FALLBACK_BOT = '@DiskwaalaDownloaderBot'
// Second fallback: diskwala-videodownloader.com resolver (no key needed yet,
// 10 req/min/IP). Publicly documented at /docs; resolves metadata today and
// returns stream_url/download_url once their stream unlocks (currently 501).
const DISKWALA_VD_API = 'https://diskwala-videodownloader.com/api/resolve'
const DISKWALA_HOSTS = new Set(['diskwala.com', 'www.diskwala.com', 'm.diskwala.com', 'diskwala.in', 'www.diskwala.in'])

export function isDiskwalaUrl(url = '') {
  try {
    const h = new URL(String(url).trim()).hostname.toLowerCase()
    return DISKWALA_HOSTS.has(h) || h.endsWith('.diskwala.com')
  } catch {
    return false
  }
}

export function extractDiskwalaLinks(text = '') {
  const urls = String(text || '').match(/https?:\/\/[^\s<>"')\]]+/ig) || []
  return [...new Set(urls.map(u => u.replace(/[),.;!?]+$/g, '').trim()).filter(isDiskwalaUrl))]
}

export function parseDiskwalaId(url = '') {
  const u = new URL(String(url).trim())
  const q = (u.searchParams.get('id') || u.searchParams.get('file_id') || '').trim()
  if (q) return q
  const m = u.pathname.match(/\/(?:app|file|share|sharing|v|d)\/([A-Za-z0-9_-]+)/i)
  if (m) return m[1]
  const segs = u.pathname.split('/').filter(Boolean)
  if (segs.length === 1 && /^[A-Za-z0-9_-]{6,}$/.test(segs[0])) return segs[0]
  throw new Error('Could not extract DiskWala share ID from link')
}

function humanSize(size) {
  const n = Number(size)
  if (!Number.isFinite(n) || n <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  for (const unit of units) {
    if (v < 1024 || unit === 'TB') return unit === 'B' ? `${Math.round(v)} B` : `${v.toFixed(2)} ${unit}`
    v /= 1024
  }
  return `${n} B`
}

async function postJson(url, payload, { timeoutMs = 15000, signal, headers: extraHeaders, method = 'POST' } = {}) {
  if (signal?.aborted) throw new Error(signal?.reason?.message || 'Aborted')
  const headers = {
    'User-Agent': UA,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://www.diskwala.com',
    'Referer': 'https://www.diskwala.com/',
    ...(extraHeaders || {}),
  }
  const isNative = !!(Capacitor?.isNativePlatform?.() && CapacitorHttp?.request)
  if (isNative) {
    const res = await withTimeout(
      CapacitorHttp.request({
        url,
        method,
        headers,
        data: payload,
        connectTimeout: Math.max(5, Math.ceil(timeoutMs / 1000)),
        readTimeout: Math.max(5, Math.ceil(timeoutMs / 1000)),
      }),
      timeoutMs,
      'DiskWala request',
      { signal }
    )
    const raw = res?.data
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')
    let json = null
    try { json = typeof raw === 'string' ? JSON.parse(raw) : raw } catch {}
    return { status: res?.status || 0, text, json }
  }

  const res = await withTimeout(
    fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : JSON.stringify(payload),
      credentials: 'omit',
      signal,
    }),
    timeoutMs,
    'DiskWala request',
    { signal }
  )
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, text, json }
}

function pickUrl(obj, keys) {
  for (const k of keys) {
    const v = String(obj?.[k] || '').trim()
    if (/^https?:\/\//i.test(v)) return v
  }
  return ''
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Third-party fallback (diskwaala.com web player protocol):
// POST {url} -> {status:'processing'} ... -> {status:'completed', data:{...}}
async function resolveViaDiskwaalaFallback(inputUrl, { signal, timeoutMs = 15000, pollIntervalMs = 2000, deadlineMs = 60000 } = {}) {
  const deadline = Date.now() + Math.max(1000, deadlineMs)
  let lastError = 'timed out waiting for diskwaala fallback'
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error(signal?.reason?.message || 'Aborted')
    let res
    try {
      res = await postJson(DISKWALA_FALLBACK_API, { url: inputUrl }, {
        timeoutMs: Math.min(timeoutMs, Math.max(1000, deadline - Date.now())),
        signal,
        headers: { Origin: 'https://diskwaala.com', Referer: 'https://diskwaala.com/' },
      })
    } catch (e) {
      if (signal?.aborted) throw e
      lastError = String(e?.message || e).slice(0, 160)
      break
    }
    if (res.status >= 400 || !res.json || typeof res.json !== 'object') {
      lastError = `HTTP ${res.status}`
      break
    }
    const payload = res.json
    if (payload.status === 'processing') {
      await sleep(pollIntervalMs)
      continue
    }
    const data = payload.data && typeof payload.data === 'object' ? payload.data : null
    if (!data) {
      lastError = String(payload.message || 'no data returned').slice(0, 160)
      break
    }
    const streamUrl = pickUrl(data, ['stream_url', 'video_url', 'play_url', 'download_url', 'url'])
    if (!streamUrl) {
      lastError = 'fallback returned no stream_url'
      break
    }
    return {
      streamUrl,
      downloadUrl: pickUrl(data, ['download_url', 'stream_url', 'video_url', 'play_url', 'url']) || streamUrl,
      name: String(data.name || '').trim(),
      size: Number(data.size || 0) || 0,
      thumb: pickUrl(data, ['thumb', 'thumbnail', 'poster', 'preview', 'cover']),
    }
  }
  throw new Error(lastError)
}

// Cacheable GET form: /api/resolve/{share_id} — same JSON as the POST form,
// with long-lived CDN caching on success. stream_url/download_url are null
// until their stream endpoint unlocks; metadata is still useful for errors/UI.
async function resolveViaVideoDownloader(shareId, { signal, timeoutMs = 15000 } = {}) {
  const res = await postJson(`${DISKWALA_VD_API}/${encodeURIComponent(shareId)}`, null, {
    method: 'GET',
    timeoutMs,
    signal,
    headers: { Origin: 'https://diskwala-videodownloader.com', Referer: 'https://diskwala-videodownloader.com/' },
  })
  if (res.status >= 400 || !res.json || typeof res.json !== 'object') {
    throw new Error(`HTTP ${res.status}`)
  }
  const data = res.json
  const uploader = data.uploader && typeof data.uploader === 'object' ? data.uploader : {}
  return {
    streamUrl: pickUrl(data, ['stream_url', 'download_url']),
    downloadUrl: pickUrl(data, ['download_url', 'stream_url']),
    name: String(data.title || '').trim(),
    size: Number(data.size || 0) || 0,
    sizeHuman: String(data.size_human || ''),
    mime: String(data.mime || ''),
    thumb: pickUrl(data, ['thumbnail', 'thumb', 'poster']),
    uploaderName: String(uploader.name || ''),
  }
}

async function resolveViaServerDiskwala(input, { serverUrl, resolverKey, signal, timeoutMs = 30000 } = {}) {
  const base = String(serverUrl || '').trim().replace(/\/+$/, '')
  const headers = { 'Content-Type': 'application/json' }
  if (resolverKey) headers['X-Resolver-Key'] = resolverKey
  const res = await withTimeout(
    fetch(`${base}/v1/diskwala/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: input }),
      credentials: 'omit',
      signal,
    }),
    Math.max(timeoutMs || 0, 30000),
    'DiskWala server resolve',
    { signal }
  )
  const text = await res.text().catch(() => '')
  let data = null
  try { data = JSON.parse(text) } catch { data = null }
  if (!res.ok || !data?.ok) {
    throw new Error(data?.message || data?.error || `Server HTTP ${res.status}`)
  }
  const streamUrl = String(data.src || data.streamUrl || data.stream_url || data.directUrl || '').trim()
  const downloadUrl = String(data.downloadUrl || data.download_url || data.directUrl || streamUrl).trim()
  if (!streamUrl && !downloadUrl) throw new Error('Server returned no playable URL')
  const name = String(data.name || data.file_name || 'DiskWala video').trim()
  const size = Number(data.sizebytes || data.size || 0) || 0
  return {
    provider: 'DISKWALA',
    kind: 'remote',
    title: name.replace(/\.[^.]+$/, ''),
    name,
    src: streamUrl || downloadUrl,
    directUrl: downloadUrl || streamUrl,
    downloadUrl: downloadUrl || streamUrl,
    proxyDownloadUrl: String(data.proxyDownloadUrl || ''),
    proxyStreamUrl: String(data.proxyStreamUrl || ''),
    sourceUrl: input,
    size,
    sizeHuman: String(data.sizeHuman || data.size_human || humanSize(size)),
    thumb: String(data.thumb || data.thumb_url || data.thumbnail || ''),
    date: String(data.date || ''),
    uploader: String(data.uploader || data.uploaderName || ''),
    note: String(data.note || 'Resolved via server (APIPanel)'),
    resolvedAt: Date.now(),
  }
}

export async function resolveDiskwalaLink(url, { signal, timeoutMs = 15000, fallbackPollIntervalMs = 2000, fallbackDeadlineMs = 60000, serverUrl = '', resolverKey = '' } = {}) {
  const input = String(url || '').trim()
  if (!isDiskwalaUrl(input)) throw new Error('Not a valid DiskWala link.')
  const id = parseDiskwalaId(input)

  let serverError = ''
  const serverBase = String(serverUrl || '').trim().replace(/\/+$/, '')
  if (serverBase) {
    try {
      return await resolveViaServerDiskwala(input, { serverUrl: serverBase, resolverKey, signal, timeoutMs })
    } catch (e) {
      if (signal?.aborted) throw e
      serverError = String(e?.message || e).slice(0, 160)
    }
  }

  const res = await postJson(`${DISKWALA_API}/file/temp_info`, { id }, { timeoutMs, signal })
  if (!res.json || typeof res.json !== 'object') {
    const msg = String(res.text || '').trim()
    if (/not found/i.test(msg)) throw new Error('DiskWala file not found or link expired.')
    throw new Error(msg ? `DiskWala error: ${msg.slice(0, 120)}` : `DiskWala HTTP ${res.status}`)
  }

  const root = res.json
  // Real temp_info shape: { fileInfo: {_id,name(masked),size,type,extension}, uploader }
  const file = (root.fileInfo && typeof root.fileInfo === 'object')
    ? root.fileInfo
    : (root.file && typeof root.file === 'object')
      ? root.file
      : (root.data && typeof root.data === 'object')
        ? root.data
        : root

  let streamUrl = pickUrl(file, ['stream_url', 'video_url', 'hls_url', 'm3u8_url', 'url', 'download_url', 'dlink', 'file_url', 's3_url', 'link'])
  let downloadUrl = pickUrl(file, ['download_url', 'dlink', 'file_url', 's3_url', 'url', 'stream_url', 'video_url', 'link'])
  let fallback = null
  let fallbackError = ''
  let vd = null
  let vdError = ''

  if (!streamUrl && !downloadUrl) {
    try {
      vd = await resolveViaVideoDownloader(id, { signal, timeoutMs })
      if (vd.streamUrl || vd.downloadUrl) {
        fallback = { streamUrl: vd.streamUrl, downloadUrl: vd.downloadUrl, name: vd.name, size: vd.size, thumb: vd.thumb, uploaderName: vd.uploaderName, via: 'videodownloader' }
        streamUrl = vd.streamUrl
        downloadUrl = vd.downloadUrl
      }
    } catch (e) {
      vdError = String(e?.message || e).slice(0, 120)
    }
  }

  if (!streamUrl && !downloadUrl) {
    try {
      const mini = await resolveViaDiskwaalaFallback(input, { signal, timeoutMs, pollIntervalMs: fallbackPollIntervalMs, deadlineMs: fallbackDeadlineMs })
      fallback = { ...mini, via: 'diskwaala' }
      streamUrl = fallback.streamUrl
      downloadUrl = fallback.downloadUrl
    } catch (e) {
      fallbackError = String(e?.message || e).slice(0, 160)
    }
  }

  if (!streamUrl && !downloadUrl) {
    const meta = `name=${String(file.name || '?')}, size=${Number(file.size || 0) || 0}, type=${String(file.type || '?')}`
    const vdMeta = vd
      ? `resolver metadata: title=${vd.name || '?'}, size=${vd.sizeHuman || vd.size || '?'}, mime=${vd.mime || '?'}, uploader=${vd.uploaderName || '?'}`
      : (vdError ? `resolver unavailable (${vdError})` : '')
    throw new Error(`DiskWala playable URL requires app attestation (v2 np_lelo); temp_info returned metadata only (${meta})${vdMeta ? `; ${vdMeta}` : ''}${serverError ? `; server resolve failed (${serverError})` : ''}; diskwaala fallback failed (${fallbackError || 'no stream'}), try the Telegram bot ${DISKWALA_FALLBACK_BOT}`)
  }

  const name = String(fallback?.name || file.name || file.file_name || file.filename || file.title || `diskwala-${id}.mp4`).trim()
  const size = Number(fallback?.size || file.size || file.file_size || 0) || 0
  const uploaderObj = root.uploader && typeof root.uploader === 'object' ? root.uploader : null

  return {
    provider: 'DISKWALA',
    kind: 'remote',
    title: name.replace(/\.[^.]+$/, ''),
    name,
    src: streamUrl || downloadUrl,
    directUrl: downloadUrl || streamUrl,
    downloadUrl: downloadUrl || streamUrl,
    proxyDownloadUrl: '',
    proxyStreamUrl: '',
    sourceUrl: input,
    size,
    sizeHuman: humanSize(size),
    thumb: fallback?.thumb || pickUrl(file, ['thumbnail', 'thumb', 'poster', 'preview', 'cover']),
    date: String(file.created_at || file.createdAt || '').slice(0, 10),
    uploader: String(fallback?.uploaderName || uploaderObj?.name || uploaderObj?._id || file.creator_name || file.username || (typeof file.uploader === 'string' ? file.uploader : '') || ''),
    note: fallback?.via === 'videodownloader'
      ? 'Resolved via diskwala-videodownloader.com resolver (third-party service)'
      : fallback
        ? 'Resolved via diskwaala.com fallback (third-party service)'
        : 'Resolved via DiskWala API',
    resolvedAt: Date.now(),
  }
}
