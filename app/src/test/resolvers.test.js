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

  it('resolves DiskWala file/temp_info payload', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        file: {
          name: 'demo-video.mp4',
          size: 2097152,
          stream_url: 'https://cdn.diskwala.com/demo-video.mp4',
          download_url: 'https://cdn.diskwala.com/demo-video.mp4?dl=1',
          thumbnail: 'https://cdn.diskwala.com/thumb.jpg',
        },
      }),
    })
    const res = await resolveDiskwalaLink('https://www.diskwala.com/app/6789abcd')
    expect(res.provider).toBe('DISKWALA')
    expect(res.src).toBe('https://cdn.diskwala.com/demo-video.mp4')
    expect(res.downloadUrl).toBe('https://cdn.diskwala.com/demo-video.mp4?dl=1')
    expect(res.title).toBe('demo-video')
    expect(res.sizeHuman).toBe('2.00 MB')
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
