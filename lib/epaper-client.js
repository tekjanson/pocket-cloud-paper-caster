"use strict";

const crypto = require("crypto");
const { FB_BYTES, validateFrameBuffer } = require("./framebuffer");

function buildMultipartFrame(epd4Buf, fieldName = "frame", filename = "frame.epd4") {
  const boundary = `----PaperCaster${crypto.randomBytes(8).toString("hex")}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    body: Buffer.concat([head, epd4Buf, tail]),
  };
}

function normalizeHost(host) {
  const clean = String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  if (!clean) return "";
  if (!/^[a-zA-Z0-9._:\[\]-]+$/.test(clean)) {
    throw Object.assign(new Error("Invalid e-paper host"), { statusCode: 400 });
  }
  return clean;
}

function createEpaperClient({
  defaultHost = process.env.EPAPER_HOST || "pocket-epaper.local",
  fallbackIp = process.env.EPAPER_FALLBACK_IP || "",
  fetchFn = null,
} = {}) {
  const doFetch = fetchFn || globalThis.fetch;

  function candidateHosts(overrideHost) {
    const primary = normalizeHost(overrideHost || defaultHost);
    const fallback = normalizeHost(fallbackIp);
    const list = [];
    if (primary) list.push(primary);
    if (fallback && fallback !== primary) list.push(fallback);
    return list;
  }

  async function requestWithFallback(overrideHost, reqPath, initFactory, timeoutMs = 15000) {
    const hosts = candidateHosts(overrideHost);
    let lastErr = null;
    for (const host of hosts) {
      const url = `http://${host}${reqPath}`;
      try {
        const res = await doFetch(url, {
          ...(typeof initFactory === "function" ? initFactory() : initFactory),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return { host, url, res };
      } catch (err) {
        lastErr = err;
      }
    }
    throw Object.assign(
      new Error(`E-Paper display unreachable (${hosts.join(" / ")}): ${lastErr ? lastErr.message : "timeout"}`),
      { statusCode: 504 }
    );
  }

  async function getHealth(host) {
    const { host: resolvedHost, res } = await requestWithFallback(host, "/health", { method: "GET" }, 3500);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(`Health check HTTP ${res.status}`), { statusCode: 502 });
    }
    return { ...data, resolvedHost };
  }

  async function pushFrame(host, epd4Buf, { clear = true } = {}) {
    validateFrameBuffer(epd4Buf);
    const startedAt = Date.now();
    const q = clear ? "1" : "0";
    const { host: resolvedHost, res } = await requestWithFallback(
      host,
      `/api/frame?clear=${q}`,
      () => {
        const mp = buildMultipartFrame(epd4Buf);
        return {
          method: "POST",
          headers: {
            "Content-Type": `multipart/form-data; boundary=${mp.boundary}`,
            "Content-Length": String(mp.body.length),
          },
          body: mp.body,
        };
      },
      25000
    );
    const txt = await res.text().catch(() => "");
    let json = null;
    try {
      json = JSON.parse(txt);
    } catch {}
    if (!res.ok) {
      throw Object.assign(
        new Error(`E-Paper /api/frame HTTP ${res.status}: ${(json && json.error) || txt.slice(0, 200)}`),
        { statusCode: 502 }
      );
    }
    return {
      ok: true,
      host: resolvedHost,
      bytes: FB_BYTES,
      cleared: Boolean(clear),
      durationMs: Date.now() - startedAt,
      device: json || { ok: true },
    };
  }

  async function fetchCurrentFrame(host) {
    const { host: resolvedHost, res } = await requestWithFallback(host, "/api/frame.raw", { method: "GET" }, 12000);
    if (!res.ok) {
      throw Object.assign(new Error(`E-Paper /api/frame.raw HTTP ${res.status}`), { statusCode: 502 });
    }
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    validateFrameBuffer(buf);
    return { host: resolvedHost, buffer: buf };
  }

  async function setMode(host, mode) {
    const cleanMode = String(mode || "").toLowerCase() === "dashboard" ? "dashboard" : "custom";
    const { host: resolvedHost, res } = await requestWithFallback(
      host,
      "/api/mode",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: cleanMode }),
      },
      6000
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `E-Paper /api/mode HTTP ${res.status}`), { statusCode: 502 });
    }
    return { ok: true, host: resolvedHost, ...data };
  }

  async function pushMessage(host, { title = "", body = "", clear = false } = {}) {
    const { host: resolvedHost, res } = await requestWithFallback(
      host,
      "/api/message",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, body, clear: Boolean(clear) }),
      },
      6000
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `E-Paper /api/message HTTP ${res.status}`), { statusCode: 502 });
    }
    return { ok: true, host: resolvedHost, ...data };
  }

  async function triggerRefresh(host) {
    const { host: resolvedHost, res } = await requestWithFallback(host, "/api/refresh", { method: "POST" }, 5000);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `E-Paper /api/refresh HTTP ${res.status}`), { statusCode: 502 });
    }
    return { ok: true, host: resolvedHost, ...data };
  }

  return {
    getHealth,
    pushFrame,
    fetchCurrentFrame,
    setMode,
    pushMessage,
    triggerRefresh,
  };
}

module.exports = {
  createEpaperClient,
  buildMultipartFrame,
};
