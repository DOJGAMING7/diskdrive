import { describe, it, expect, vi, afterEach } from 'vitest'
import { isTeraboxUrl, extractTeraboxLinks, normalizeTeraboxCookie, resolveTeraboxLink } from '../lib/terabox.js'
import { isDiskwalaUrl, extractDiskwalaLinks, parseDiskwalaId, resolveDiskwalaLink } from '../lib/diskwala.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Terabox helpers', () => {
  it('validates and extracts Terabox URLs', () => {
    expect(isTeraboxUrl('https://1024terabox.com/s/1FRAQs6aTUfWgj0UHdH-EjA')).toBe(true)
    expect(isTeraboxUrl('https://example.com/video.mp4')).toBe(false)
    const links = extractTeraboxLinks('Check this https://1024terabox.com/s/1FRAQs6aTUfWgj0UHdH-EjA and https://diskwala.com/app/abc123')
    expect(links).toEqual(['https://1024terabox.com/s/1FRAQs6aTUfWgj0UHdH-EjA'])
  })

  it('normalizes NDUS and cookie strings', () => {
    expect(normalizeTeraboxCookie('')).toBe('')
    expect(normalizeTeraboxCookie('abc123')).toBe('lang=en; ndus=abc123')
    expect(normalizeTeraboxCookie('ndus=xyz; csrf=1')).toBe('lang=en; ndus=xyz; csrf=1')
  })

  it('falls back to public proxy when no cookie is provided', async () => {
    const mockFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        list: [{ server_filename: 'clip.mp4', size: 1048576, dlink: 'https://cdn.terabox.com/clip.mp4' }]
      }),
    })
    const res = await resolveTeraboxLink('https://1024terabox.com/s/1FRAQs6aTUfWgj0UHdH-EjA')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(res.provider).toBe('TERABOX')
    expect(res.directUrl).toBe('https://cdn.terabox.com/clip.mp4')
    expect(res.name).toBe('clip.mp4')
  })
})

describe('DiskWala helpers', () => {
  it('validates, extracts, and parses DiskWala URLs', () => {
    expect(isDiskwalaUrl('https://www.diskwala.com/app/6789abcd')).toBe(true)
    expect(isDiskwalaUrl('https://1024terabox.com/s/123')).toBe(false)
    expect(parseDiskwalaId('https://www.diskwala.com/app/6789abcd')).toBe('6789abcd')
    expect(extractDiskwalaLinks('Watch https://diskwala.com/app/6789abcd now!')).toEqual(['https://diskwala.com/app/6789abcd'])
  })

  it('resolves defensively if a future temp_info payload carries a url', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        fileInfo: {
          _id: '6789abcd',
          name: 'demo-video.mp4',
          size: 2097152,
          type: 'video/mp4',
          extension: 'mp4',
          url: 'https://cdn.diskwala.com/demo-video.mp4',
          thumb: 'https://cdn.diskwala.com/thumb.jpg',
        },
      }),
    })
    const res = await resolveDiskwalaLink('https://www.diskwala.com/app/6789abcd')
    expect(res.provider).toBe('DISKWALA')
    expect(res.src).toBe('https://cdn.diskwala.com/demo-video.mp4')
    expect(res.downloadUrl).toBe('https://cdn.diskwala.com/demo-video.mp4')
    expect(res.title).toBe('demo-video')
    expect(res.sizeHuman).toBe('2.00 MB')
  })

  it('resolves via configured server (APIPanel-backed) first', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        provider: 'diskwala',
        name: 'server-video.mp4',
        size: 10485760,
        sizeHuman: '10.00 MB',
        thumb: 'https://cdn.example.com/server-thumb.jpg',
        streamUrl: 'https://cdn.example.com/server-video.m3u8',
        downloadUrl: 'https://cdn.example.com/server-video.mp4?dl=1',
        directUrl: 'https://cdn.example.com/server-video.mp4?dl=1',
        src: 'https://cdn.example.com/server-video.m3u8',
        note: 'Resolved via APIPanel DiskWala API (pre-signed links expire, re-resolve for fresh ones)',
      }),
    })
    const res = await resolveDiskwalaLink('https://www.diskwala.com/app/6789abcd', { serverUrl: 'https://resolver.example.com/', resolverKey: 'test-key' })
    expect(res.src).toBe('https://cdn.example.com/server-video.m3u8')
    expect(res.downloadUrl).toBe('https://cdn.example.com/server-video.mp4?dl=1')
    expect(res.name).toBe('server-video.mp4')
    expect(res.sizeHuman).toBe('10.00 MB')
    expect(String(fetchMock.mock.calls[0][0])).toContain('/v1/diskwala/resolve')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls through to temp_info when server resolve fails', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      text: async () => JSON.stringify({ ok: false, error: 'upstream_unavailable', message: 'DiskWala API deployment disabled (402)' }),
    }).mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        fileInfo: {
          _id: '6789abcd', name: 'demo-video.mp4', size: 2097152, type: 'video/mp4', extension: 'mp4',
          url: 'https://cdn.diskwala.com/demo-video.mp4', thumb: 'https://cdn.diskwala.com/thumb.jpg',
        },
      }),
    })
    const res = await resolveDiskwalaLink('https://www.diskwala.com/app/6789abcd', { serverUrl: 'https://resolver.example.com', resolverKey: 'test-key' })
    expect(res.src).toBe('https://cdn.diskwala.com/demo-video.mp4')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns metadata-only item when DiskWala temp_info has no stream URL', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        fileInfo: {
          _id: '6a3dfa6769eabf8720f71ac5',
          extension: 'mp4',
          name: 'Dis*W***_sample',
          size: 144231972,
          type: 'video/mp4',
        },
        uploader: {
          name: 'Creator',
          p_p: 'https://tn1.diskwala.com/avatar.jpeg',
        },
      }),
    })
    const res = await resolveDiskwalaLink('https://www.diskwala.com/app/6a3dfa6769eabf8720f71ac5')
    expect(res.provider).toBe('DISKWALA')
    expect(res.metadataOnly).toBe(true)
    expect(res.name).toBe('Dis*W***_sample.mp4')
    expect(res.uploader).toBe('Creator')
    expect(res.thumb).toBe('https://tn1.diskwala.com/avatar.jpeg')
    expect(res.externalUrl).toBe('https://www.diskwala.com/app/6a3dfa6769eabf8720f71ac5')
  })

  it('throws clear error when DiskWala returns File Not Found', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => 'File Not Found',
    })
    await expect(resolveDiskwalaLink('https://www.diskwala.com/app/missing123')).rejects.toThrow(/not found/i)
  })
})
