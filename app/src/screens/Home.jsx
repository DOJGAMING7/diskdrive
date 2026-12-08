import React, { useRef } from 'react'
import { importLocalFile } from '../lib/files.js'
import { isTeraboxUrl, resolveTeraboxLink } from '../lib/terabox.js'
import { isDiskwalaUrl, resolveDiskwalaLink } from '../lib/diskwala.js'
import { uid } from '../lib/id.js'

function extractLinks(text='') {
  const raw = String(text || '')
  const urls = raw.match(/https?:\/\/[^\s<>"')\]]+/ig) || []
  const cleaned = urls.map(u => u.replace(/[),.;!?]+$/g, '').trim())
  return [...new Set(cleaned)]
}

function guessTitle(text, url) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const nonUrl = lines.find(l => !/^https?:\/\//i.test(l) && !l.includes(url))
  return nonUrl || ''
}

export default function Home({ state, save, showToast, openPlayer, setTab, addDownload, enqueueDownload, resolveState, setResolveState, homeMode='normal', onHomeModeChange }) {
  const provider = resolveState?.provider || 'AUTO'
  const link = resolveState?.link || ''
  const busy = !!resolveState?.busy
  const progress = resolveState?.progress || { active:false, total:0, done:0, current:'', errors:[] }
  const resolvedItems = resolveState?.resolvedItems || []
  const setProvider = (p) => {
    setResolveState?.(s => ({ ...s, provider: p }))
    if (p === 'DISKWALA') onHomeModeChange?.('diskwala')
    else onHomeModeChange?.('normal')
  }
  const setLink = (v) => setResolveState?.(s => ({ ...s, link: v }))
  const setBusy = (v) => setResolveState?.(s => ({ ...s, busy: typeof v === 'function' ? v(s.busy) : v }))
  const setProgress = (v) => setResolveState?.(s => ({ ...s, progress: typeof v === 'function' ? v(s.progress) : v }))
  const setResolvedItems = (v) => setResolveState?.(s => ({ ...s, resolvedItems: typeof v === 'function' ? v(s.resolvedItems) : v }))
  const fileRef = useRef()
  const resolveCancelRef = useRef({ cancelled: false })

  const cancelResolve = (silent=false) => {
    resolveCancelRef.current.cancelled = true
    try { resolveCancelRef.current.controller?.abort(new Error('Cancelled')) } catch {}
    setBusy(false)
    setProgress(p => ({ ...p, active:false, current: 'Cancelled' }))
    if (!silent) showToast('Resolve cancelled')
  }

  const onResolve = async () => {
    const text = link.trim()
    if (!text) return showToast(homeMode === 'diskwala' ? 'Please enter a valid DiskWala URL' : 'Paste a link or pick a local video')
    const links = extractLinks(text)
    if (!links.length) {
      if (/diskwala/i.test(text) || provider === 'DISKWALA' || homeMode === 'diskwala') return showToast('Coming soon')
      return showToast('No link found in your message')
    }

    const jobs = links.map(url => ({
      url,
      provider: isDiskwalaUrl(url) ? 'DISKWALA' : (isTeraboxUrl(url) ? 'TERABOX' : 'UNKNOWN'),
    }))
    const filtered = jobs.filter(j => {
      if (j.provider === 'UNKNOWN') return false
      if (provider === 'TERABOX') return j.provider === 'TERABOX'
      if (provider === 'DISKWALA' || homeMode === 'diskwala') return j.provider === 'DISKWALA'
      return true
    })
    const unknown = jobs.filter(j => j.provider === 'UNKNOWN')

    if (!filtered.length) {
      if (provider === 'DISKWALA' || homeMode === 'diskwala') return showToast('Please enter a valid DiskWala URL')
      if (provider === 'TERABOX') return showToast('Please enter a valid Terabox URL')
      return showToast('Unsupported link. Paste a Terabox or DiskWala URL.')
    }

    resolveCancelRef.current.cancelled = false
    resolveCancelRef.current.controller?.abort?.()
    const ctrl = new AbortController()
    resolveCancelRef.current.controller = ctrl
    setBusy(true)
    setProgress({ active:true, total: filtered.length, done:0, current: filtered.length===1 ? 'Fetching link…' : `Fetching ${filtered.length} links…`, errors: [] })
    const resolved = []
    const errors = []

    for (let i = 0; i < filtered.length; i++) {
      if (resolveCancelRef.current.cancelled || ctrl.signal.aborted) { setBusy(false); return }
      const job = filtered[i]
      const label = guessTitle(text, job.url) || job.url
      const pName = job.provider === 'DISKWALA' ? 'DiskWala' : 'Terabox'
      setProgress(p => ({ ...p, done: i, current: filtered.length===1 ? `Resolving ${pName} link…` : `Resolving ${i + 1}/${filtered.length}: ${label.slice(0, 45)}` }))
      try {
        const media = job.provider === 'DISKWALA'
          ? await resolveDiskwalaLink(job.url, { signal: ctrl.signal, timeoutMs: 15000, serverUrl: state.settings?.resolverUrl || state.settings?.serverUrl || '', resolverKey: state.settings?.resolverKey || '' })
          : await resolveTeraboxLink(job.url, {
              teraboxCookie: state.settings?.teraboxCookie || '',
              serverUrl: state.settings?.resolverUrl || state.settings?.serverUrl || '',
              resolverKey: state.settings?.resolverKey || '',
              resolverMode: (state.settings?.resolverUrl || state.settings?.teraboxResolverMode === 'server') ? 'server' : 'device',
              signal: ctrl.signal,
              timeoutMs: 30000,
            })
        if (resolveCancelRef.current.cancelled || ctrl.signal.aborted) { setBusy(false); return }
        setProgress(p => ({ ...p, current: filtered.length===1 ? 'Loading file info…' : `Loading ${i + 1}/${filtered.length} info…` }))
        const title = media.title || guessTitle(text, job.url) || media.name
        const item = { ...media, id: uid(), title, name: media.name || title, createdAt: Date.now() }
        resolved.push(item)
      } catch (e) {
        if (resolveCancelRef.current.cancelled || ctrl.signal.aborted) { setBusy(false); return }
        errors.push(`${job.url.slice(0, 50)}…: ${String(e?.message || e).slice(0, 140)}`)
      }
      setProgress(p => ({ ...p, done: i + 1, current: filtered.length===1 ? 'Done' : `Processed ${i + 1}/${filtered.length}` }))
    }

    if (resolveCancelRef.current.cancelled) { setBusy(false); return }
    if (unknown.length) errors.push(`${unknown.length} unsupported link(s) skipped`)
    setProgress({ active:false, total: filtered.length, done: filtered.length, current:'Done', errors })
    setBusy(false)

    setResolvedItems(resolved)
    if (resolved.length) {
      showToast(resolved.length > 1 ? `${resolved.length} videos ready` : `${resolved[0].provider === 'DISKWALA' ? 'DiskWala' : 'Terabox'} video ready`)
    } else {
      showToast(errors[0] || 'Could not resolve link')
    }
  }

  const onLocal = async (e) => {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    if (!files.length) return
    try {
      const medias = []
      for (const file of files) medias.push({ ...(await importLocalFile(file)), createdAt: Date.now() })
      const downloads = [...medias, ...(state.downloads || [])]
      await save({ downloads })
      if (medias.length === 1) openPlayer(medias[0], [medias[0]])
      else { setResolvedItems(medias); showToast(`${medias.length} local videos added as playlist`) }
    } catch { showToast('Could not open file(s)') }
  }

  const downloadOne = async (item) => {
    try {
      if (item?.nativePath || item?.stored === 'app-private' || item?.stored === 'native-external') {
        const { saveToPhone } = await import('../lib/export.js')
        const res = await saveToPhone(item, state.settings?.downloadDir || 'Download', { allowRemoteFetch:false })
        showToast(res?.status==='already' ? 'Already saved locally' : 'Saved to device')
        return
      }
      if (enqueueDownload) { enqueueDownload(item); return }
      showToast('Downloading…')
      const { saveToPhone } = await import('../lib/export.js')
      const res = await saveToPhone(item, state.settings?.downloadDir || 'Download')
      showToast(res?.status==='opened'?'Opened in browser':'Download saved')
    } catch (e) {
      showToast('Download failed')
    }
  }

  const downloadAll = async () => {
    if (!resolvedItems.length) return
    showToast(`Starting ${resolvedItems.length} downloads`)
    for (const item of resolvedItems) {
      await downloadOne(item)
      await new Promise(r => setTimeout(r, 350))
    }
  }

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0
  const diskwala = homeMode === 'diskwala'

  return <div className={`screen home-screen ${diskwala ? 'diskwala-home' : ''}`}>
    <div className="home-provider-row">
      <div className="chips">
        {['TERABOX', 'DISKWALA', 'AUTO'].map(p => <button key={p} className={`chip ${provider === p ? 'active' : ''}`} onClick={() => setProvider(p)}>{p === 'AUTO' ? 'AUTO DETECT' : p}</button>)}
      </div>
    </div>

    {diskwala ? (
      <div className="dw-hero card">
        <div className="dw-hero-inner">
          <h1 className="dw-title"><span>Paste a link.</span><span>Access it instantly.</span></h1>
          <p className="dw-sub">WHY DISKWALA</p>
          <div className="dw-input-wrap">
            <input className="input dw-input" value={link} onChange={e => setLink(e.target.value)} placeholder="Paste DiskWala URL" />
          </div>
          <div className="row" style={{ marginTop: 12 }}>
            <button className="btn" onClick={onResolve} disabled={busy}>{busy ? 'Resolving…' : 'Add / Resolve'}</button>
            <button className="btn ghost" onClick={() => { if (busy) { cancelResolve(); return } setLink(''); setResolvedItems([]); setProgress({ active:false,total:0,done:0,current:'',errors:[] }) }}>{busy ? 'Cancel' : 'Clear'}</button>
          </div>
          {(busy || progress.total > 0) && <div style={{ marginTop: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>
              <span>{progress.current || 'Ready'}</span><span>{progress.done}/{progress.total}</span>
            </div>
            <div className="progress"><div className="bar" style={{ width: `${pct}%` }} /></div>
            {progress.errors?.length > 0 && <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>{progress.errors.slice(-3).join('\n')}</div>}
          </div>}
        </div>
      </div>
    ) : (
      <>
        <h1>Play anything. Keep it private.</h1>
        <p className="lead">Play local videos, Terabox, and DiskWala links.</p>
        <div className="card">
          <textarea className="input" style={{ minHeight: 96, resize: 'vertical' }} value={link} onChange={e => setLink(e.target.value)} placeholder={'Paste Terabox link(s) or message text.\nExample:\nDhurandhar 2026 Hindi\nhttps://1024terabox.com/s/...'} />
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn" onClick={onResolve} disabled={busy} style={{ minWidth: 120 }}>{busy ? 'Resolving…' : 'Add / Resolve'}</button>
            <button className="btn ghost" onClick={() => { if (busy) { cancelResolve(); return } setLink(''); setResolvedItems([]); setProgress({ active:false,total:0,done:0,current:'',errors:[] }) }}>{busy ? 'Cancel resolve' : 'Clear'}</button>
          </div>
          <div className="small" style={{ marginTop: 10 }}>Supports multiple Terabox and DiskWala links in one message. Terabox resolves via your Render backend configured in Settings.</div>
          {(busy || progress.total > 0) && <div style={{ marginTop: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>
              <span>{progress.current || 'Ready'}</span><span>{progress.done}/{progress.total}</span>
            </div>
            <div className="progress"><div className="bar" style={{ width: `${pct}%` }} /></div>
            {progress.errors?.length > 0 && <div style={{ marginTop: 10, fontSize: 12, color: 'var(--muted)', whiteSpace: 'pre-wrap' }}>{progress.errors.slice(-3).join('\n')}</div>}
          </div>}
        </div>
      </>
    )}

    {resolvedItems.length > 0 && (() => {
      const playable = resolvedItems.filter(it => !it.metadataOnly && (it.directUrl || it.src))
      const first = resolvedItems[0]
      const openExternal = (it) => window.open(it.externalUrl || it.sourceUrl || it.directUrl || it.src, '_blank', 'noopener,noreferrer')
      return <div className="card">
        <div className="section-title">{resolvedItems.length > 1 ? `Playlist ready (${resolvedItems.length})` : 'File ready'}</div>
        <p className="small" style={{marginTop:0}}>{playable.length > 1 ? 'Play all in DiskDrive player, or download files one by one.' : (first?.metadataOnly ? (first.note || 'Metadata loaded. Open in DiskWala app to play.') : 'Choose how you want to open or download this file.')}</p>
        <div className="row" style={{marginBottom:12}}>
          {playable.length > 1 ? <button className="btn" onClick={()=>openPlayer(playable[0], playable)}>Play playlist</button>
            : playable.length === 1 ? <button className="btn" onClick={()=>openPlayer(playable[0], playable)}>View in player</button>
            : <button className="btn" onClick={()=>openExternal(first)}>Open in DiskWala</button>}
          {resolvedItems.length === 1 && playable.length === 1 && <button className="btn ghost" onClick={()=>window.open(first.directUrl || first.src, '_blank', 'noopener,noreferrer')}>Open in other player</button>}
          {playable.length === 1 ? <button className="btn ghost" onClick={()=>downloadOne(playable[0])}>Download</button> : playable.length > 1 ? <button className="btn ghost" onClick={downloadAll}>Download all (single files)</button> : null}
        </div>
        <div className="list">
          {resolvedItems.map((item, i) => <div className="item" key={item.id || i}>
            <div className="thumb" style={{width:88,height:52,borderRadius:10,overflow:'hidden',background:'#111',flex:'0 0 auto',display:'grid',placeItems:'center'}}>{item.thumb && !String(item.thumb).startsWith('blob:') ? <img src={item.thumb} alt="" style={{width:'100%',height:'100%',objectFit:'cover'}}/> : <span style={{fontSize:11,color:'#777'}}>VID</span>}</div>
            <div className="meta">
              <div className="title" style={{whiteSpace:'normal'}}>{item.title || item.name}</div>
              <div className="sub">{[item.sizeHuman, item.date, item.uploader, item.metadataOnly ? 'DiskWala App' : ''].filter(Boolean).join(' • ') || item.provider || 'Terabox'}</div>
            </div>
            {resolvedItems.length > 1 && <div className="row" style={{gap:8}}>
              {item.metadataOnly || !(item.directUrl || item.src)
                ? <button className="btn ghost" onClick={()=>openExternal(item)}>Open</button>
                : <><button className="btn ghost" onClick={()=>openPlayer(item, playable)}>Play</button><button className="btn ghost" onClick={()=>downloadOne(item)}>Download</button></>}
            </div>}
          </div>)}
        </div>
      </div>
    })()}

    <div className="card dw-local-card">
      <div className="section-title">{diskwala ? 'Your downloads' : 'Local video'}</div>
      <p className="lead" style={{ marginBottom: 14 }}>{diskwala ? 'Play a local video' : 'Play a video from your device in the DiskDrive player.'}</p>
      <input ref={fileRef} type="file" accept="video/*" multiple hidden onChange={onLocal} />
      <div className="row">
        <button className="btn" onClick={() => fileRef.current?.click()}>Play a local video</button>
        <button className="btn ghost" onClick={() => setTab('download')}>Your downloads</button>
      </div>
    </div>
  </div>
}
