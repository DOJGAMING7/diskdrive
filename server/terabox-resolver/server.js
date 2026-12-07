import http from "node:http";
import { Readable } from "node:stream";
import { resolveTerabox, isTeraboxUrl } from "./src/terabox.js";

const PORT = Number(process.env.PORT || 8787);
const RESOLVER_SECRET = String(process.env.RESOLVER_SECRET || "").trim();
const TERABOX_NDUS = String(process.env.TERABOX_NDUS || "").trim();
const TERABOX_COOKIE = String(process.env.TERABOX_COOKIE || "").trim();
const DISKWALA_API_TOKEN = String(process.env.DISKWALA_API_TOKEN || "").trim();
const DISKWALA_API_BASE = String(process.env.DISKWALA_API_BASE || "https://disk-api.apipanel.in").trim().replace(/\/+$/, "");
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "*").trim();

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS === "*" ? "*" : (ALLOWED_ORIGINS.split(",").map(s => s.trim()).filter(Boolean).includes(origin) ? origin : ALLOWED_ORIGINS.split(",")[0]?.trim() || "*");
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Resolver-Key,X-Resolver-Secret,Range",
    "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges,Content-Type,Content-Disposition",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(res, status, body, origin = "*") {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(origin) });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { return { _raw: raw }; }
}

function getProvidedKey(req, body) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return String(req.headers["x-resolver-key"] || req.headers["x-resolver-secret"] || bearer || body?.key || body?.resolverKey || body?.secret || "").trim();
}

function isAllowedUpstream(target) {
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return h.endsWith("terabox.com") || h.endsWith("terabox.app") || h.endsWith("1024terabox.com") || h.endsWith("4funbox.com") || h.endsWith("mirrobox.com") || h.endsWith("nephobox.com") || h.endsWith("teraboxlink.com") || h.endsWith("teraboxshare.com") || h.endsWith("terasharelink.com") || h.endsWith("terafileshare.com");
  } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  const origin = String(req.headers.origin || "*");
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }

  if (req.method === "GET" && (path === "/" || path === "/health")) {
    return json(res, 200, { ok: true, service: "diskdrive-terabox-resolver" }, origin);
  }

  if (req.method === "GET" && path === "/stream") {
    if (RESOLVER_SECRET) {
      const provided = String(url.searchParams.get("key") || getProvidedKey(req, {}) || "").trim();
      if (provided !== RESOLVER_SECRET) return json(res, 401, { ok: false, error: "unauthorized" }, origin);
    }
    const target = String(url.searchParams.get("url") || "").trim();
    if (!target) return json(res, 400, { ok: false, error: "missing_url" }, origin);
    if (!isAllowedUpstream(target)) return json(res, 400, { ok: false, error: "invalid_upstream" }, origin);
    try {
      const headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Referer": "https://www.terabox.com/",
      };
      const cookie = TERABOX_COOKIE || (TERABOX_NDUS ? `ndus=${TERABOX_NDUS}` : "");
      if (cookie) headers.Cookie = cookie;
      if (req.headers.range) headers.Range = req.headers.range;
      const upstream = await fetch(target, { headers, redirect: "follow" });
      const outHeaders = { ...corsHeaders(origin) };
      const pass = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];
      for (const h of pass) { const v = upstream.headers.get(h); if (v) outHeaders[h] = v; }
      if (!outHeaders["accept-ranges"]) outHeaders["accept-ranges"] = "bytes";
      const name = String(url.searchParams.get("name") || "").trim();
      if (name) {
        const disp = url.searchParams.get("download") === "1" ? "attachment" : "inline";
        outHeaders["content-disposition"] = `${disp}; filename*=UTF-8''${encodeURIComponent(name)}`;
      }
      res.writeHead(upstream.status, outHeaders);
      if (!upstream.body) return res.end();
      Readable.fromWeb(upstream.body).pipe(res);
      return;
    } catch (e) {
      return json(res, 502, { ok: false, error: "stream_failed", message: String(e?.message || e).slice(0, 300) }, origin);
    }
  }

  if (req.method === "POST" && (path === "/resolve" || path === "/v1/terabox/resolve")) {
    if (RESOLVER_SECRET) {
      const bodyPeek = await readBody(req);
      const provided = getProvidedKey(req, bodyPeek);
      if (provided !== RESOLVER_SECRET) return json(res, 401, { ok: false, error: "unauthorized" }, origin);
      req._body = bodyPeek;
    }
    const body = req._body || await readBody(req);
    const input = String(body?.url || body?.link || body?.surl || "").trim();
    if (!input) return json(res, 400, { ok: false, error: "missing_url" }, origin);
    if (!isTeraboxUrl(input)) return json(res, 400, { ok: false, error: "invalid_link", message: "Not a Terabox link" }, origin);
    const ndus = TERABOX_NDUS || String(body?.ndus || "").trim();
    const cookie = TERABOX_COOKIE || String(body?.cookie || "").trim();
    if (!ndus && !cookie) return json(res, 500, { ok: false, error: "resolver_not_configured", message: "TERABOX_NDUS or TERABOX_COOKIE secret missing." }, origin);
    try {
      const result = await resolveTerabox(input, { teraboxNdus: ndus, teraboxCookie: cookie });
      const proto = String(req.headers["x-forwarded-proto"] || url.protocol || "https:").replace(/:$/,'');
      const base = `${proto}://${req.headers["x-forwarded-host"] || url.host}`;
      const key = RESOLVER_SECRET ? `&key=${encodeURIComponent(RESOLVER_SECRET)}` : "";
      if (result.directUrl) {
        const prox = `${base}/stream?url=${encodeURIComponent(result.directUrl)}&name=${encodeURIComponent(result.name || "video")}${key}`;
        result.proxyStreamUrl = prox;
        result.proxyDownloadUrl = `${prox}&download=1`;
        result.streamUrl = prox;
      }
      return json(res, 200, { ok: true, ...result }, origin);
    } catch (e) {
      return json(res, 502, { ok: false, error: "resolve_failed", message: String(e?.message || e).slice(0, 500) }, origin);
    }
  }

  if (req.method === "POST" && (path === "/v1/diskwala/resolve" || path === "/diskwala/resolve")) {
    if (RESOLVER_SECRET) {
      const bodyPeek = await readBody(req);
      const provided = getProvidedKey(req, bodyPeek);
      if (provided !== RESOLVER_SECRET) return json(res, 401, { ok: false, error: "unauthorized" }, origin);
      req._body = bodyPeek;
    }
    const body = req._body || await readBody(req);
    const input = String(body?.url || body?.link || "").trim();
    if (!input) return json(res, 400, { ok: false, error: "missing_url" }, origin);
    let isDiskwala = false;
    try {
      const h = new URL(input).hostname.toLowerCase();
      isDiskwala = h.endsWith("diskwala.com") || h.endsWith("diskwala.in");
    } catch { isDiskwala = false; }
    if (!isDiskwala) return json(res, 400, { ok: false, error: "invalid_link", message: "Not a DiskWala link" }, origin);
    if (!DISKWALA_API_TOKEN) return json(res, 500, { ok: false, error: "resolver_not_configured", message: "DISKWALA_API_TOKEN secret missing." }, origin);
    try {
      const upstream = await fetch(`${DISKWALA_API_BASE}/?url=${encodeURIComponent(input)}`, {
        headers: { Authorization: `Bearer ${DISKWALA_API_TOKEN}`, Accept: "application/json" },
        signal: AbortSignal.timeout(90000),
      });
      const text = await upstream.text();
      let data = null;
      try { data = JSON.parse(text); } catch { data = null; }
      const upstreamMsg = String(data?.message || data?.error?.message || data?.detail || (typeof data === "string" ? data : "") || text || "").trim().slice(0, 300);
      if (!upstream.ok) {
        if (upstream.status === 402) {
          return json(res, 503, { ok: false, error: "upstream_unavailable", message: `DiskWala API deployment disabled (402): ${upstreamMsg.slice(0, 160)}` }, origin);
        }
        if (upstream.status === 401 || upstream.status === 403) {
          return json(res, 502, { ok: false, error: "upstream_auth_failed", message: `DiskWala API token rejected (HTTP ${upstream.status})` }, origin);
        }
        if (upstream.status === 429) {
          return json(res, 429, { ok: false, error: "rate_limited", message: upstreamMsg || "DiskWala API rate limited" }, origin);
        }
        if (upstream.status === 404) {
          return json(res, 404, { ok: false, error: "not_found", message: upstreamMsg || "No downloadable files for this link" }, origin);
        }
        return json(res, 502, { ok: false, error: "resolve_failed", message: upstreamMsg || `DiskWala API HTTP ${upstream.status}` }, origin);
      }
      const files = Array.isArray(data) ? data : (Array.isArray(data?.files) ? data.files : []);
      const file = files.find((f) => f?.stream_url || f?.download_url) || files[0] || null;
      if (!file) return json(res, 404, { ok: false, error: "not_found", message: "No downloadable files for this link" }, origin);
      const streamUrl = String(file.stream_url || "").trim();
      const downloadUrl = String(file.download_url || "").trim();
      const name = String(file.file_name || file.name || "DiskWala file").trim();
      const sizeBytes = Number(file.sizebytes || file.sizeBytes || 0) || 0;
      return json(res, 200, {
        ok: true,
        provider: "diskwala",
        name,
        title: name.replace(/\.[^.]+$/, ""),
        size: sizeBytes,
        sizeHuman: String(file.size || ""),
        mime: String(file.file_type || file.mime || ""),
        extension: String(file.extension || ""),
        thumb: String(file.thumb_url || file.thumbnail || ""),
        streamUrl,
        downloadUrl,
        directUrl: downloadUrl || streamUrl,
        src: streamUrl || downloadUrl,
        sourceUrl: input,
        files: files.map((f) => ({
          name: String(f?.file_name || f?.name || ""),
          size: Number(f?.sizebytes || f?.sizeBytes || 0) || 0,
          sizeHuman: String(f?.size || ""),
          streamUrl: String(f?.stream_url || ""),
          downloadUrl: String(f?.download_url || ""),
          thumb: String(f?.thumb_url || f?.thumbnail || ""),
        })),
        note: "Resolved via APIPanel DiskWala API (pre-signed links expire, re-resolve for fresh ones)",
      }, origin);
    } catch (e) {
      return json(res, 502, { ok: false, error: "resolve_failed", message: String(e?.message || e).slice(0, 500) }, origin);
    }
  }

  return json(res, 404, { ok: false, error: "not_found" }, origin);
});

server.listen(PORT, () => {
  console.log(`terabox resolver listening on ${PORT}`);
});
