import { resolveTeraboxDirect, verifyTeraboxCookie, isTeraboxUrl, extractTeraboxLinks, normalizeTeraboxCookie } from './teraboxDirect.js'

export { isTeraboxUrl, extractTeraboxLinks, normalizeTeraboxCookie, verifyTeraboxCookie }

async function resolveViaServer(url, { serverUrl, resolverKey, teraboxCookie, signal, timeoutMs = 15000 } = {}) {
  const base = String(serverUrl || '').trim().replace(/\/+$/, '')
  if (!base) throw new Error('Server URL not configured')
  const headers = { 'Content-Type': 'application/json' }
  if (resolverKey) headers['X-Resolver-Key'] = resolverKey
  const ctrl = new AbortController()
  const onAbort = () => ctrl.abort(signal?.reason || new Error('Aborted'))
  if (signal) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const t = setTimeout(() => ctrl.abort(new Error('Server resolve timeout')), timeoutMs)
  try {
    const res = await fetch(`${base}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url, cookie: normalizeTeraboxCookie(teraboxCookie) }),
      signal: ctrl.signal,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.ok) {
      throw new Error(data?.message || data?.error || `Server HTTP ${res.status}`)
    }
    const directUrl = String(data.directUrl || data.streamUrl || '').trim()
    const proxyStreamUrl = String(data.proxyStreamUrl || '').trim()
    const proxyDownloadUrl = String(data.proxyDownloadUrl || '').trim()
    const name = String(data.name || 'Terabox video')
    return {
      provider: 'TERABOX',
      kind: 'remote',
      title: name.replace(/\.[^.]+$/, ''),
      name,
      src: proxyStreamUrl || directUrl,
      directUrl: directUrl || proxyStreamUrl,
      downloadUrl: directUrl || proxyDownloadUrl,
      proxyDownloadUrl,
      proxyStreamUrl,
      sourceUrl: url,
      size: Number(data.size) || 0,
      sizeHuman: String(data.sizeHuman || ''),
      thumb: String(data.thumb || ''),
      date: String(data.date || ''),
      uploader: String(data.uploader || ''),
      note: String(data.note || 'Resolved via server'),
      resolvedAt: Date.now(),
    }
  } finally {
    clearTimeout(t)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

export async function resolveTeraboxLink(url, { teraboxCookie, ndus, serverUrl, resolverMode = 'device', resolverKey, signal, timeoutMs } = {}) {
  const input = String(url || '').trim()
  if (!isTeraboxUrl(input)) throw new Error('Not a valid Terabox link.')

  const cookie = normalizeTeraboxCookie(teraboxCookie || ndus)
  if (resolverMode === 'server' && serverUrl) {
    try {
      return await resolveViaServer(input, { serverUrl, resolverKey, teraboxCookie: cookie, signal, timeoutMs })
    } catch {
      // Fall back to on-device resolution if configured server is unreachable
    }
  }
  return resolveTeraboxDirect(input, { cookie, signal, timeoutMs })
}
