# DiskWala APK 27.8 — resolver endpoint findings

Source: user-supplied Play Store split APKs, `com.diskwalaapp` v27.8 (versionCode 373).
`base.apk` SHA-256 `0072dbc7e611b565185d8114b8565d62c6af104b2001d34314e57271c52d1d00`
(from the bundle `manifest.json`). Native Kotlin/Compose app; app code in
`classes2.dex`/`classes3.dex`, decompiled with jadx 1.5.7 (classes obfuscated by R8,
original Kotlin names survive in coroutine debug metadata).

Short version: **there is no unauthenticated `{url}`/`?id=` endpoint that returns a
playable link.** The APK-era API is attestation-gated. The old web `temp_info`
endpoint answers without auth but returns metadata only — no URL, no thumbnail.

## 1. Endpoint that returns the playable URL (APK, v2)

```
POST https://api.diskwala.com/api/v2/android/np_lelo    (non-premium session)
POST https://api.diskwala.com/api/v2/android/pp_lelo    (premium session)
```

`MediaRepository.getFileInfo(id)` in the APK. The path is chosen by session
premium state (`pp_` if premium, else `np_`); `s:false` in the body mirrors the
non-premium state for `np_lelo`.

Request (exact body built by the app):

```json
{
  "id": "67a6be79b822b800044eaf81",
  "t": "2026-12-07T12:00:00.000Z",
  "c_i": {},
  "user": {},
  "s": false,
  "dID": "<deviceId>"
}
```

- `t` format: `yyyy-MM-dd'T'HH:mm:ss.SSS'Z'` in UTC.
- `dID`: the app's device-id provider value (unknown derivation in this pass; the
  server presumably binds the session/attested key to it).

Headers:

| Header | Value |
|---|---|
| `X-App-Version` | `27.8` (hard-coded in `ApiClient`) |
| `Authorization` | `Bearer <access>` — session token from `attest/verify` |
| `X-DW-Kid` | base64url-no-pad of SHA-256(SPKI DER of the attested EC key) |
| `X-DW-Ts` | epoch milliseconds |
| `X-DW-Nonce` | base64url-no-pad of 16 random bytes |
| `X-DW-Sig` | base64 standard of DER ECDSA-SHA256 signature (see signing below) |
| `Content-Type` | the OkHttp body media type used by `ApiClient` (JSON) |

Live probe 2026-12-07 (no session/signature): `401 {"error":"missing_token"}`.
With a fake Bearer + fake `X-DW-*`: `401 {"error":"invalid_token"}`.

### Signing (only for paths in the app's signed set)

Signed paths (`ApiClient` set): `np_lelo`, `pp_lelo`, `np_dedo`, `pp_dedo`,
`premium`, `billing/config`, `billing/verify`, `billing/sync`, `billing/events`.

Canonical string:

```
DW1
POST
https://api.diskwala.com/api/v2/android/np_lelo
<Ts epoch ms>
<Nonce>
<lowercase hex SHA-256 of the raw request body>
```

Signed with `SHA256withECDSA` by the AndroidKeyStore EC secp256r1 private key
(alias `com.diskwalaapp.attest.ec.v1`); signature is DER, base64 standard.
Kid = base64url-no-pad(SHA-256(public key SPKI encoding)).

In app code the signer is best-effort: if no attested-key alias is stored, it
sends the request unsigned. `403 device_not_trusted` triggers a fresh attestation
ceremony and one retry (observed in `ApiClient`).

### Session bootstrap (required before the above works)

1. `POST https://api.diskwala.com/api/v2/android/attest/challenge` body `{}` →
   `{"challenge":"..."}` (verified live, 200; it is POST, GET returns 404).
2. Generate the EC key in AndroidKeyStore with
   `setAttestationChallenge(challenge)` (StrongBox attempted).
3. Play Integrity token with the challenge as request hash/nonce (10 s timeout).
4. `POST .../attest/verify`:
   ```json
   {
     "keyId": "<kid above>",
     "chain": ["<base64 DER cert>", "..."],
     "challenge": "<challenge>",
     "deviceId": "<deviceId>",
     "integrityToken": "<Play Integrity token>",   // or "integrityError": "<reason>"
     "env": {}
   }
   ```
   Response: `{access, refresh, tier, integrityStale?}`.
5. Refresh: `POST .../token/refresh` body
   `{refresh, keyId, assertion, challenge}`, where `assertion` is base64 DER
   `SHA256withECDSA` over `SHA-256(challenge UTF-8)` (note: over the digest,
   unlike request signing). Returns new `{access, refresh, tier}`.

Probe with a software-generated EC key + self-signed cert chain:
`attest/verify` → `400 {"error":"attestation_failed","reason":"unsupported"}`.
So a server-side software key cannot mint a session; the chain must be a real
AndroidKeyStore attestation chain (and presumably a Play Integrity verdict for
`com.diskwalaapp` — server-side check not observable from static code alone).

## 2. Response shape (the fields you asked for)

Response headers include `auth-token` (per-file token, later sent as body field
`t` to `pp_dedo`/`np_dedo` record-view calls).

Response body:

```json
{
  "fileInfo": "<OpenSSL Salted__ base64>",
  "uploader": { "...": "..." }
}
```

`fileInfo` decrypts (OpenSSL EVP_BytesToKey with MD5, AES-256-CBC, 48 derived
bytes = key 32 + IV 16, password **`play_info`**) to:

```json
{
  "_id": "67a6be79b822b800044eaf81",
  "name": "real-file-name.mp4",
  "url": "<OpenSSL Salted__ base64 — the playable/downloadable URL>",
  "thumb": "https://.../thumb.jpg",
  "type": "video/mp4",
  "extension": "mp4",
  "size": 25718449,
  "views": 12345,
  "createdAt": "2026-...",
  "u_id": "<uploader id>",
  "timeStamp": 1796640000000
}
```

`url` decrypts with password **`play_info<timeStamp>diskwalaapp`**
(same OpenSSL Salted scheme) to the single media URL. That one URL is used as
both the player `src` and the download URL (`FileInfo.url`); there are no
separate `stream_url` / `download_url` / `hls_url` fields in the APK protocol.
`size` is bytes. `thumb` may be null.

Decryption port verified in isolation (Node): round-trip of both layers +
wrong-password rejection, using the exact `r5/c` derivation (MD5 EVP chain,
AES-256-CBC).

CDN headers for the decrypted URL: none found in the app's player/download
paths searched (no custom `Referer`/`User-Agent`/`Cookie` is set when fetching
`FileInfo.url`; downloads read `Content-Range`/206 for resume). **Unknown until
a real attested session yields a live URL to test** — treat "no special headers"
as unproven, not confirmed.

## 3. Public web endpoint (metadata only — not the APK path)

```
POST https://udapi.diskwala.com/api/v1/file/temp_info   {"id": "<24-hex id>"}
```

No auth. Needs a browser-like `User-Agent` (Cloudflare `403 error code: 1010`
otherwise) plus `Origin`/`Referer: https://www.diskwala.com/`.
Live result for `67a6be79b822b800044eaf81`:

```json
{"fileInfo":{"_id":"67a6be79b822b800044eaf81","extension":"mp4","name":"*0**-*0-*3-*3**4**4.m**","size":25718449,"type":"video/mp4"},"uploader":{"_id":"671fb3477376ecff899492ce","name":"_2_4_6_8","p_p":""}}
```

Missing id → `404 File Not Found` (plain text). The `name` is masked and the
mask changes between calls — do not cache it as the real name. No `url`, no
`thumb` in this response. (Sibling host `ddudapidd.diskwala.com` answers
`400 Missing Appicrypt header`; that header/flow is not present in APK 27.8 or
in the current web bundle.)

## Feasibility for a Render backend

- A pure server-side resolver **cannot** complete `attest/verify` (real
  AndroidKeyStore attestation chain + Play Integrity bound to
  `com.diskwalaapp` are required; software keys are rejected, probed above),
  and the attested private key is non-exportable from AndroidKeyStore.
- Therefore `Authorization: Bearer <access>` + `X-DW-*` cannot be minted on
  Render alone. Options that remain:
  1. On-device implementation inside a real Android app that itself passes
     Play Integrity (package-name check on the server is unknown — needs a
     device test), or
  2. a real device/emulator running DiskWala acting as signer/session oracle,
     or proxying captured attested sessions (short-lived, device-bound), or
  3. accept metadata-only `temp_info` (name masked, size, type, extension,
     uploader) with no playback.
- Next verification step (cheapest): on a real Android device/emulator with
  Play services, run DiskWala 27.8, open a known `/app/<id>` link, and capture
  the `np_lelo` request/response (mitmproxy + pinning bypass). That confirms
  whether the session token alone suffices or `X-DW-Sig` is enforced, and
  whether the decrypted CDN URL needs any headers.

## Update 2026-12-07: on-device signer probe (other package) — rejected

Done via ADB wireless debugging to a stock moto g57 power (Android 17,
verified-boot `green`, bootloader locked, `user` build, no `su`). DiskWala
27.8 (Play-installed, installer `com.android.vending`) opened a sample
`/app/<id>` deep link and played it — so on this device its own attestation
session works.

A standalone probe app (`com.diskdrive.probe`, debug-signed) then replayed
the ceremony with its own key/integrity:

1. `attest/challenge` → 200.
2. AndroidKeyStore EC key: StrongBox unavailable on this device → TEE
   fallback worked, real Google attestation chain obtained (length 5).
3. Play Integrity (classic, nonce=challenge) → `-16` cloud-project-invalid
   (package not registered/linked in Play Console — expected).
4. `attest/verify` with `deviceId` = UUID → `400 device_id_missing`
   (server validates deviceId format).
5. `deviceId` corrected to `Settings.Secure.ANDROID_ID` (the APK's own
   derivation, `r5.e` → SSAID 16-hex) → got past device check, chain
   accepted as real, then:
   `400 {"error":"attestation_failed","reason":"modified_app"}`.

Conclusion: the server binds the attested key to the creating app
(package + signing identity, via the key-attestation extension and/or the
integrity verdict) — a signer in any other package/signature is rejected as
`modified_app`. An own-package signer inside DiskDrive therefore does **not**
work either (same mismatch class). Capture blockers on this stock device:
`network_security_config` trusts system CAs only, no root, `allowBackup=false`,
and the app loads PairIP (`libpairipcore.so`), so repack+re-sign trips
PairIP/signature checks before any new ceremony could run.

Remaining routes: (a) system-CA capture on a rooted emulator/device running
the *officially signed* app, (b) test whether an older patched build's
legacy flow is still accepted by the server, or (c) metadata-only
`temp_info`. The probe app was uninstalled after the test.

## Update 2026-12-07: old v20.5 (ElaMods premium mod) — legacy flow is retired

Static analysis of the supplied `Diskwala_20.5 (Premium) (Mod by ElaMods).apk`
(`com.diskwalaapp` 20.5/178, re-signed by ElaMods; MT SignatureKiller +
installer-spoof to `com.android.vending` in the patch dexes). v20.5 is a
React Native app; logic is in the Hermes bundle (`assets/index.android.bundle`,
disassembled after fixing the trailer SHA-1 in a working copy only).

Old protocol (all `POST`, plaintext JSON body
`{id, t, c_i:{}, user:{}, s, dID}` with `dID` = `getUniqueId()` SSAID added
by the client):

- Base URLs: `https://ddapidd.diskwala.com/api/v1/` (primary axios instance),
  fallback `https://api.diskwala.com/api/v1/`.
- File info: `/appuser/lelo4` (free), `/appuser/lelo5` (premium);
  login check `/appuser/ghusja4`, record view `/appuser/dedo4|dedo5`,
  ads id fetch `/appuser/ordikhao4`, version `/appuser/version`, help
  `/appuser/help`, logs `/appuser/logs`.
- Per-request headers on the primary instance:
  - `X-Nonce: base64(SHA-256(JSON.stringify(body)))`
  - `crypt: <Talsec SDK getCryptogram(nonce)>` (native module, one string arg)
  - `Authorization: CryptoJS-AES-encrypt(getRandomKey(), "goog_CXpjUASzKsPRTUMbDxGTMTukEoM")`
    where `getRandomKey()` returns `"<digit>$<one of 10 fixed strings>"`
    (e.g. `3$temp_key_dkjF8732hJD8732hjdsA`) — CryptoJS OpenSSL Salted format.
- Response handling/decryption is the same scheme as 27.8
  (`fileInfo` → `play_info`, `url` → `play_info<timeStamp>...`, `auth-token`
  response header copied to `data.token`).

Live checks 2026-12-07:

- `ddapidd.diskwala.com` no longer resolves (DNS NXDOMAIN from this network
  and from the device).
- `api.diskwala.com/api/v1/appuser/lelo4` → `404 Cannot POST ...` (retired).
- Successor gateway `ddudapidd.diskwala.com` rejects headerless calls with
  `400 Missing Appicrypt header` and dummy values with `403 Forbidden`
  (the Talsec cryptogram slot; a real cryptogram cannot be minted outside
  the genuine Talsec-registered app).
- Installing the mod on the test device and opening a sample link produced
  `AxiosError: Network Error` for the file-info calls and
  `404 Cannot POST /api/v1/appuser/logs` — the legacy flow is dead
  server-side today. (SignatureKiller note: `libSignatureKiller.so` load
  failed on Android 17, so even its local spoof is only partially active.)

Conclusion: the old patched build gives no working resolver path today. Its
`Authorization` construction is fully replicable from the APK, but the
`crypt`/`Appicrypt` cryptogram gate and the retired hosts/paths block it.
Official 27.8 was restored on the test device afterwards
(`install-multiple` of the Play splits).

## Update 2026-12-07: Boltz Engine VM — guest launches after fixes, server still rejects

Patched the user's Boltz Engine source (github.com/DOJGAMING7/Boltz-Engine,
clone in `projects/Boltz-Engine` with the fixes applied uncommitted):

1. `MainActivity.refreshImportedStates`: iterate a snapshot copy — fixes the
   `ConcurrentModificationException` host crash.
2. New `ILocaleManagerProxy` (`BinderInvocationStub` for the `locale`
   service, registered in `HookManager` for API 33+): answers
   `getApplicationLocales()` with `LocaleList.getDefault()` and accepts
   `setApplicationLocales()` as a no-op — fixes the guest
   `SecurityException: READ_APP_SPECIFIC_LOCALES` makeApplication crash on
   Android 17.

Built `:app:assembleDebug` successfully on-device (ARM aapt2/aidl overrides),
installed, and DiskWala 27.8 guest now launches past `makeApplication` into
its PairIP `LicenseActivity`. It then fails there, with logcat evidence:

- PairIP `LicenseClient`: `Unexpected response code 4` — the Play licensing
  service rejects the call because the caller uid is the Boltz host uid, not
  DiskWala's (`Package name com.diskwalaapp does not match UID ...` in
  Finsky logs).
- DiskWala's own device check: `device check failed:
  {code=attestation_failed, reason=modified_app, status=400,
  integrity_error=no_play_services}` — inside the VM, Play Integrity is
  unreachable for the guest and the attested key is bound to the host
  identity, so the server rejects the ceremony exactly like the standalone
  signer probe.

Conclusion: a BlackBox-style VM cannot present a genuine app identity to
PairIP/Play Integrity/the DiskWala server. Remaining capture route is a
rooted emulator/device with a system CA running the *untouched* official
app; otherwise DiskDrive stays metadata-only for DiskWala links.

## Update 2026-12-07: DiskDrive fallback via diskwaala.com web resolver

`app/src/lib/diskwala.js` now falls back, when `temp_info` returns metadata
only, to the third-party web resolver used by diskwaala.com's player page:
`POST https://miniapp.diskwaala.com/api/wrequest {"url": "<diskwala url>"}`,
polled every 2s (60s deadline, 30 attempts max — same constants as their
page) until `status:"completed"`, reading
`data.{stream_url|video_url|play_url|download_url, thumb, name, size}`.
On any fallback failure the thrown error keeps the attestation explanation
and points to the Telegram bot `@DiskwaalaDownloaderBot`. Verified by unit
tests (processing→completed poll, HTTP-530 fallback-down error); the live
miniapp origin currently answers Cloudflare 530 (origin DNS), so in
practice the bot fallback message is what users will see until it returns.

Third path wired 2026-12-07 (paid, currently down): APIPanel DiskWala API
(`GET https://disk-api.apipanel.in/?url={url}`, `Authorization: Bearer
<token_id.secret>`, returns pre-signed `download_url` + HLS `stream_url`
per file; Trial ₹49/100 reqs, PRO ₹1,999.99/30k reqs per 30 days). Live
check: the API deployment itself is disabled (`402 DEPLOYMENT_DISABLED`
even on `/health`). Implemented anyway, env-gated so it lights up when
they re-enable: Render/CF `POST /v1/diskwala/resolve {url}` (same
`RESOLVER_SECRET` auth as TeraBox) reading server env
`DISKWALA_API_TOKEN`, mapping upstream 402→503, 401/403→502, 429, 404;
DiskDrive tries the configured server resolver first when
`resolverUrl` is set in settings, then falls through to the free
fallbacks below. The 6-hour monitor now also watches APIPanel `/health`.

Second fallback wired 2026-12-07: `diskwala-videodownloader.com` resolver
(`GET /api/resolve/{share_id}`, no key needed yet, 10 req/min/IP, CDN-cached).
Live-verified: health ok (signing oracle ready, session active), resolve
returns metadata (masked title, size, mime, uploader) with
`stream_url`/`download_url` still `null`; their `/api/stream/{id}` returns
501 ("stream locked behind PairIP VM DRM"). DiskDrive tries this API first
(cacheable GET) and auto-uses its stream fields the moment they unlock,
then the miniapp poll above. A 6-hour automation monitors
`/api/resolve/67a6be79b822b800044eaf81` and alerts this chat when a
non-null stream appears. (The similar `rishi058/TeraBox-Video-Downloader`
repo is only a client for a paid proxy of the same shape — no resolver
code to reuse.)
