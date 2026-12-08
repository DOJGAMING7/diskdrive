import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { withTimeout } from './async.js'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const DISKWALA_API = 'https://udapi.diskwala.com/api/v1'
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

async function postJson(url, payload, { headers: extraHeaders = {}, timeoutMs = 15000, signal } = {}) {
  if (signal?.aborted) throw new Error(signal?.reason?.message || 'Aborted')
  const headers = {
    'User-Agent': UA,
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    ...extraHeaders,
  }
  const isNative = !!(Capacitor?.isNativePlatform?.() && CapacitorHttp?.request)
  if (isNative) {
    const res = await withTimeout(
      CapacitorHttp.request({
        url,
        method: 'POST',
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
    fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), credentials: 'omit', signal }),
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

export async function resolveDiskwalaLink(url, { serverUrl = '', resolverKey = '', signal, timeoutMs = 15000 } = {}) {
  const input = String(url || '').trim()
  if (!isDiskwalaUrl(input)) throw new Error('Not a valid DiskWala link.')
  const id = parseDiskwalaId(input)
  const externalUrl = `https://www.diskwala.com/app/${id}`

  const base = String(serverUrl || '').trim().replace(/\/+$/, '')
  if (base) {
    try {
      const headers = resolverKey ? { 'X-Resolver-Key': resolverKey } : {}
      const srv = await postJson(`${base}/v1/diskwala/resolve`, { url: input, id }, { headers, timeoutMs, signal })
      const d = srv.json
      if (d?.ok && (d.streamUrl || d.directUrl || d.downloadUrl)) {
        const name = String(d.name || d.title || `diskwala-${id}.mp4`).trim()
        const src = String(d.streamUrl || d.directUrl || d.downloadUrl).trim()
        return {
          provider: 'DISKWALA',
          kind: 'remote',
          metadataOnly: false,
          title: name.replace(/\.[^.]+$/, ''),
          name,
          src,
          directUrl: String(d.directUrl || d.downloadUrl || src).trim(),
          downloadUrl: String(d.downloadUrl || d.directUrl || src).trim(),
          proxyDownloadUrl: '',
          proxyStreamUrl: '',
          sourceUrl: input,
          externalUrl,
          size: Number(d.size) || 0,
          sizeHuman: String(d.sizeHuman || humanSize(d.size)),
          thumb: String(d.thumb || ''),
          date: String(d.date || ''),
          uploader: String(d.uploader || ''),
          note: String(d.note || 'Resolved via backend'),
          resolvedAt: Date.now(),
        }
      }
    } catch {
      // Fall back to public temp_info metadata endpoint
    }
  }

  const res = await postJson(
    `${DISKWALA_API}/file/temp_info`,
    { id },
    { headers: { Origin: 'https://www.diskwala.com', Referer: 'https://www.diskwala.com/' }, timeoutMs, signal }
  )
  if (!res.json || typeof res.json !== 'object') {
    const msg = String(res.text || '').trim()
    if (/not found/i.test(msg)) throw new Error('DiskWala file not found or link expired.')
    throw new Error(msg ? `DiskWala error: ${msg.slice(0, 120)}` : `DiskWala HTTP ${res.status}`)
  }

  const root = res.json
  const file = (root.fileInfo && typeof root.fileInfo === 'object')
    ? root.fileInfo
    : (root.file && typeof root.file === 'object')
      ? root.file
      : (root.data && typeof root.data === 'object')
        ? root.data
        : root
  const uploaderObj = (root.uploader && typeof root.uploader === 'object') ? root.uploader : {}

  const streamUrl = pickUrl(file, ['stream_url', 'video_url', 'hls_url', 'm3u8_url', 'url', 'download_url', 'dlink', 'file_url', 's3_url', 'link'])
  const downloadUrl = pickUrl(file, ['download_url', 'dlink', 'file_url', 's3_url', 'url', 'stream_url', 'video_url', 'link'])
  const primary = streamUrl || downloadUrl

  const ext = String(file.extension || 'mp4').replace(/^\./, '') || 'mp4'
  const rawName = String(file.name || file.file_name || file.filename || file.title || `diskwala-${id}.${ext}`).trim()
  const name = rawName.includes('.') ? rawName : `${rawName}.${ext}`
  const size = Number(file.size || file.file_size || 0) || 0
  const thumb = pickUrl(file, ['thumbnail', 'thumb', 'poster', 'preview', 'cover']) || pickUrl(uploaderObj, ['p_p', 'avatar', 'photo'])
  const uploader = String(uploaderObj.name || file.creator_name || file.username || file.uploader || '').trim()

  if (!primary) {
    return {
      provider: 'DISKWALA',
      kind: 'external',
      metadataOnly: true,
      title: rawName.replace(/\.[^.]+$/, ''),
      name,
      src: '',
      directUrl: '',
      downloadUrl: '',
      proxyDownloadUrl: '',
      proxyStreamUrl: '',
      sourceUrl: input,
      externalUrl,
      size,
      sizeHuman: humanSize(size),
      thumb,
      date: String(file.created_at || file.createdAt || '').slice(0, 10),
      uploader,
      note: 'Metadata only — open in DiskWala app to play',
      resolvedAt: Date.now(),
    }
  }

  return {
    provider: 'DISKWALA',
    kind: 'remote',
    metadataOnly: false,
    title: rawName.replace(/\.[^.]+$/, ''),
    name,
    src: streamUrl || downloadUrl,
    directUrl: downloadUrl || streamUrl,
    downloadUrl: downloadUrl || streamUrl,
    proxyDownloadUrl: '',
    proxyStreamUrl: '',
    sourceUrl: input,
    externalUrl,
    size,
    sizeHuman: humanSize(size),
    thumb,
    date: String(file.created_at || file.createdAt || '').slice(0, 10),
    uploader,
    note: 'Resolved via DiskWala API',
    resolvedAt: Date.now(),
  }
}
