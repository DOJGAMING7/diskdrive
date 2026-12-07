import { isTeraboxUrl, resolveTerabox } from "./terabox.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "*";
  const allowed = String(env.ALLOWED_ORIGINS || "*").trim();
  const allowOrigin = allowed === "*" ? "*" : allowed.split(",").map(s => s.trim()).filter(Boolean).includes(origin) ? origin : allowed.split(",")[0].trim() || "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Resolver-Key,Range",
    "Access-Control-Expose-Headers": "Content-Length,Content-Range,Accept-Ranges,Content-Type,Content-Disposition",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status = 200, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...corsHeaders(request, env) },
  });
}

function getConfig(env, body = {}) {
  return {
    teraboxNdus: String(body?.ndus || env.TERABOX_NDUS || "").trim(),
    teraboxCookie: String(body?.cookie || env.TERABOX_COOKIE || "").trim(),
    resolverSecret: String(env.RESOLVER_SECRET || "").trim(),
  };
}

function unauthorized(request, env) {
  return json({ ok: false, error: "unauthorized", message: "Invalid resolver key" }, 401, request, env);
}

async function parseBody(request) {
  const ct = request.headers.get("content-type") || "";
  if (ct.includes("application/json")) return await request.json().catch(() => ({}));
  const text = await request.text();
  try { return JSON.parse(text); } catch { return { url: text.trim() }; }
}

function isAllowedUpstream(target) {
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return /terabox|1024tera|4funbox|mirrobox|nephobox|momerybox|tibibox/.test(h);
  } catch { return false; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
      return json({ ok: true, service: "diskdrive-terabox-resolver" }, 200, request, env);
    }

    if (request.method === "GET" && url.pathname === "/stream") {
      const requiredSecret = String(env.RESOLVER_SECRET || "").trim();
      if (requiredSecret) {
        const got = String(url.searchParams.get("key") || request.headers.get("x-resolver-key") || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "").trim();
        if (got !== requiredSecret) return unauthorized(request, env);
      }
      const target = String(url.searchParams.get("url") || "").trim();
      if (!target) return json({ ok: false, error: "missing_url" }, 400, request, env);
      if (!isAllowedUpstream(target)) return json({ ok: false, error: "invalid_upstream" }, 400, request, env);
      try {
        const headers = { "User-Agent": UA, Accept: "*/*", Referer: "https://www.terabox.com/" };
        const cookie = String(env.TERABOX_COOKIE || (env.TERABOX_NDUS ? `ndus=${env.TERABOX_NDUS}` : "")).trim();
        if (cookie) headers.Cookie = cookie;
        const range = request.headers.get("Range");
        if (range) headers.Range = range;
        const upstream = await fetch(target, { headers, redirect: "follow" });
        const outHeaders = new Headers(corsHeaders(request, env));
        for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"]) {
          const v = upstream.headers.get(h);
          if (v) outHeaders.set(h, v);
        }
        if (!outHeaders.has("accept-ranges")) outHeaders.set("accept-ranges", "bytes");
        const name = String(url.searchParams.get("name") || "").trim();
        if (name) {
          const disp = url.searchParams.get("download") === "1" ? "attachment" : "inline";
          outHeaders.set("content-disposition", `${disp}; filename*=UTF-8''${encodeURIComponent(name)}`);
        }
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      } catch (e) {
        return json({ ok: false, error: "stream_failed", message: String(e?.message || e).slice(0, 300) }, 502, request, env);
      }
    }

    if (request.method === "POST" && (url.pathname === "/resolve" || url.pathname === "/v1/terabox/resolve")) {
      const body = await parseBody(request);
      const config = getConfig(env, body);
      const requiredSecret = config.resolverSecret;
      if (requiredSecret) {
        const got = String(request.headers.get("x-resolver-key") || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "").trim();
        if (got !== requiredSecret) return unauthorized(request, env);
      }

      const inputUrl = String(body.url || body.link || "").trim();
      if (!inputUrl) return json({ ok: false, error: "missing_url", message: "Missing url" }, 400, request, env);
      if (!isTeraboxUrl(inputUrl)) return json({ ok: false, error: "invalid_link", message: "Not a Terabox link" }, 400, request, env);

      try {
        const result = await resolveTerabox(inputUrl, config);
        const directUrl = String(result.directUrl || result.streamUrl || "").trim();
        if (!directUrl) {
          return json({ ok: false, error: "no_dlink", message: result.note || "No direct link available", provider: "terabox", name: result.name || "", size: result.size || null, sizeHuman: result.sizeHuman || "", sourceUrl: result.sourceUrl || inputUrl }, 502, request, env);
        }
        const keyParam = requiredSecret ? `&key=${encodeURIComponent(requiredSecret)}` : "";
        const nameParam = `&name=${encodeURIComponent(result.name || "video.mp4")}`;
        const proxyStreamUrl = `${url.origin}/stream?url=${encodeURIComponent(directUrl)}${nameParam}${keyParam}`;
        const proxyDownloadUrl = `${proxyStreamUrl}&download=1`;
        return json({
          ok: true,
          provider: "terabox",
          name: result.name || "Terabox file",
          size: result.size || null,
          sizeHuman: result.sizeHuman || "",
          date: result.date || "",
          thumb: result.thumb || "",
          directUrl,
          streamUrl: String(result.streamUrl || directUrl),
          proxyStreamUrl,
          proxyDownloadUrl,
          sourceUrl: result.sourceUrl || inputUrl,
          note: result.note || "",
        }, 200, request, env);
      } catch (e) {
        const msg = String(e?.message || e || "Resolve failed");
        const lower = msg.toLowerCase();
        const code = lower.includes("auth") || lower.includes("ndus") ? "auth_failed"
          : lower.includes("not found") || lower.includes("no files") ? "not_found"
          : lower.includes("extract terabox share id") ? "invalid_link"
          : "resolve_failed";
        const status = code === "invalid_link" ? 400 : code === "not_found" ? 404 : 502;
        return json({ ok: false, error: code, message: msg.slice(0, 500) }, status, request, env);
      }
    }

    if (request.method === "POST" && (url.pathname === "/v1/diskwala/resolve" || url.pathname === "/diskwala/resolve")) {
      const body = await parseBody(request);
      const requiredSecret = String(env.RESOLVER_SECRET || "").trim();
      if (requiredSecret) {
        const got = String(request.headers.get("x-resolver-key") || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "").trim();
        if (got !== requiredSecret) return unauthorized(request, env);
      }
      const inputUrl = String(body.url || body.link || "").trim();
      if (!inputUrl) return json({ ok: false, error: "missing_url", message: "Missing url" }, 400, request, env);
      let isDiskwala = false;
      try {
        const h = new URL(inputUrl).hostname.toLowerCase();
        isDiskwala = h.endsWith("diskwala.com") || h.endsWith("diskwala.in");
      } catch { isDiskwala = false; }
      if (!isDiskwala) return json({ ok: false, error: "invalid_link", message: "Not a DiskWala link" }, 400, request, env);
      const apiToken = String(env.DISKWALA_API_TOKEN || "").trim();
      if (!apiToken) return json({ ok: false, error: "resolver_not_configured", message: "DISKWALA_API_TOKEN secret missing." }, 500, request, env);
      const apiBase = String(env.DISKWALA_API_BASE || "https://disk-api.apipanel.in").trim().replace(/\/+$/, "");
      try {
        const upstream = await fetch(`${apiBase}/?url=${encodeURIComponent(inputUrl)}`, {
          headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
          signal: AbortSignal.timeout(90000),
        });
        const text = await upstream.text();
        let data = null;
        try { data = JSON.parse(text); } catch { data = null; }
        const upstreamMsg = String(data?.message || data?.error?.message || data?.detail || (typeof data === "string" ? data : "") || text || "").trim().slice(0, 300);
        if (!upstream.ok) {
          if (upstream.status === 402) return json({ ok: false, error: "upstream_unavailable", message: `DiskWala API deployment disabled (402): ${upstreamMsg.slice(0, 160)}` }, 503, request, env);
          if (upstream.status === 401 || upstream.status === 403) return json({ ok: false, error: "upstream_auth_failed", message: `DiskWala API token rejected (HTTP ${upstream.status})` }, 502, request, env);
          if (upstream.status === 429) return json({ ok: false, error: "rate_limited", message: upstreamMsg || "DiskWala API rate limited" }, 429, request, env);
          if (upstream.status === 404) return json({ ok: false, error: "not_found", message: upstreamMsg || "No downloadable files for this link" }, 404, request, env);
          return json({ ok: false, error: "resolve_failed", message: upstreamMsg || `DiskWala API HTTP ${upstream.status}` }, 502, request, env);
        }
        const files = Array.isArray(data) ? data : (Array.isArray(data?.files) ? data.files : []);
        const file = files.find((f) => f?.stream_url || f?.download_url) || files[0] || null;
        if (!file) return json({ ok: false, error: "not_found", message: "No downloadable files for this link" }, 404, request, env);
        const streamUrl = String(file.stream_url || "").trim();
        const downloadUrl = String(file.download_url || "").trim();
        const name = String(file.file_name || file.name || "DiskWala file").trim();
        return json({
          ok: true,
          provider: "diskwala",
          name,
          title: name.replace(/\.[^.]+$/, ""),
          size: Number(file.sizebytes || file.sizeBytes || 0) || 0,
          sizeHuman: String(file.size || ""),
          mime: String(file.file_type || file.mime || ""),
          extension: String(file.extension || ""),
          thumb: String(file.thumb_url || file.thumbnail || ""),
          streamUrl,
          downloadUrl,
          directUrl: downloadUrl || streamUrl,
          src: streamUrl || downloadUrl,
          sourceUrl: inputUrl,
          note: "Resolved via APIPanel DiskWala API (pre-signed links expire, re-resolve for fresh ones)",
        }, 200, request, env);
      } catch (e) {
        return json({ ok: false, error: "resolve_failed", message: String(e?.message || e).slice(0, 500) }, 502, request, env);
      }
    }

    return json({ ok: false, error: "not_found" }, 404, request, env);
  },
};
