"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { FB_BYTES, validateFrameBuffer } = require("./framebuffer");

const DEFAULT_CONFIG = Object.freeze({
  epaperHost: process.env.EPAPER_HOST || "pocket-epaper.local",
  activeMode: "manual", // "manual" | "widget" | "playlist" | "dashboard"
  lastCastAt: null,
  lastCastName: null,
  widgetConfig: {
    preset: "split-board",
    autoPrintTakeover: true,
    refreshSec: 120,
    noteTitle: "",
    noteBody: "",
    weatherLat: 38.9072,
    weatherLon: -77.0369,
    weatherLabel: "Local",
    showClock: true,
    showWeather: true,
    showPrinter: true,
    showHome: true,
  },
  playlist: {
    enabled: false,
    intervalSec: 300,
    autoPrintTakeover: true,
    cursor: 0,
    items: [],
  },
});

function mergeDefaults(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  return {
    epaperHost: String(cfg.epaperHost || DEFAULT_CONFIG.epaperHost).trim() || DEFAULT_CONFIG.epaperHost,
    activeMode: ["manual", "widget", "playlist", "dashboard"].includes(cfg.activeMode)
      ? cfg.activeMode
      : DEFAULT_CONFIG.activeMode,
    lastCastAt: cfg.lastCastAt || null,
    lastCastName: cfg.lastCastName || null,
    widgetConfig: {
      ...DEFAULT_CONFIG.widgetConfig,
      ...(cfg.widgetConfig && typeof cfg.widgetConfig === "object" ? cfg.widgetConfig : {}),
    },
    playlist: {
      ...DEFAULT_CONFIG.playlist,
      ...(cfg.playlist && typeof cfg.playlist === "object" ? cfg.playlist : {}),
      items: Array.isArray(cfg.playlist && cfg.playlist.items)
        ? cfg.playlist.items.map((x) => String(x)).filter(Boolean)
        : [],
    },
  };
}

function decodePngDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const m = dataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  return Buffer.from(m[1], "base64");
}

function createSceneStore({ dataDir = null } = {}) {
  const rootDir = dataDir || path.join(os.homedir(), ".cluster", "paper-caster");
  const scenesDir = path.join(rootDir, "scenes");
  const configPath = path.join(rootDir, "config.json");
  const latestEpdPath = path.join(rootDir, "latest.epd4");
  const latestPngPath = path.join(rootDir, "latest.png");

  fs.mkdirSync(scenesDir, { recursive: true });

  function getConfig() {
    if (!fs.existsSync(configPath)) {
      return mergeDefaults({});
    }
    try {
      return mergeDefaults(JSON.parse(fs.readFileSync(configPath, "utf8")));
    } catch {
      return mergeDefaults({});
    }
  }

  function updateConfig(patch = {}) {
    const cur = getConfig();
    const next = mergeDefaults({
      ...cur,
      ...patch,
      widgetConfig: {
        ...cur.widgetConfig,
        ...(patch.widgetConfig && typeof patch.widgetConfig === "object" ? patch.widgetConfig : {}),
      },
      playlist: {
        ...cur.playlist,
        ...(patch.playlist && typeof patch.playlist === "object" ? patch.playlist : {}),
      },
    });
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2));
    return next;
  }

  function saveLatest(epd4Buf, pngBuf = null, name = null) {
    validateFrameBuffer(epd4Buf);
    fs.writeFileSync(latestEpdPath, epd4Buf);
    if (Buffer.isBuffer(pngBuf) && pngBuf.length > 0) {
      fs.writeFileSync(latestPngPath, pngBuf);
    }
    return updateConfig({
      lastCastAt: new Date().toISOString(),
      lastCastName: name || getConfig().lastCastName || "Custom Frame",
    });
  }

  function getLatestPngPath() {
    return fs.existsSync(latestPngPath) ? latestPngPath : null;
  }

  function getLatestEpdPath() {
    return fs.existsSync(latestEpdPath) ? latestEpdPath : null;
  }

  function sanitizeId(rawId) {
    return String(rawId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  }

  function listScenes() {
    if (!fs.existsSync(scenesDir)) return [];
    const items = [];
    for (const ent of fs.readdirSync(scenesDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(scenesDir, ent.name), "utf8"));
        if (meta && meta.id) items.push(meta);
      } catch {}
    }
    items.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return items;
  }

  function getScene(id) {
    const clean = sanitizeId(id);
    if (!clean) return null;
    const metaPath = path.join(scenesDir, `${clean}.json`);
    const epdPath = path.join(scenesDir, `${clean}.epd4`);
    const pngPath = path.join(scenesDir, `${clean}.png`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(epdPath)) return null;
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    return {
      meta,
      epdPath,
      pngPath: fs.existsSync(pngPath) ? pngPath : null,
      readEpdBuffer: () => fs.readFileSync(epdPath),
    };
  }

  function saveScene({ name = "Untitled Scene", kind = "custom", epd4Buf, pngDataUrl = null, pngBuf = null, meta = {} }) {
    validateFrameBuffer(epd4Buf);
    const id = `sc_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const cleanName = String(name || "Untitled Scene").trim().slice(0, 80) || "Untitled Scene";
    const resolvedPng = Buffer.isBuffer(pngBuf) ? pngBuf : decodePngDataUrl(pngDataUrl);

    const record = {
      id,
      name: cleanName,
      kind: String(kind || "custom"),
      bytes: FB_BYTES,
      hasPreview: Boolean(resolvedPng && resolvedPng.length > 0),
      createdAt: new Date().toISOString(),
      meta: meta && typeof meta === "object" ? meta : {},
    };

    fs.writeFileSync(path.join(scenesDir, `${id}.epd4`), epd4Buf);
    if (resolvedPng && resolvedPng.length > 0) {
      fs.writeFileSync(path.join(scenesDir, `${id}.png`), resolvedPng);
    }
    fs.writeFileSync(path.join(scenesDir, `${id}.json`), JSON.stringify(record, null, 2));
    return record;
  }

  function deleteScene(id) {
    const clean = sanitizeId(id);
    if (!clean) return false;
    const files = [`${clean}.json`, `${clean}.epd4`, `${clean}.png`];
    let removed = false;
    for (const f of files) {
      const fp = path.join(scenesDir, f);
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        removed = true;
      }
    }
    const cur = getConfig();
    if (cur.playlist.items.includes(clean)) {
      updateConfig({
        playlist: {
          ...cur.playlist,
          items: cur.playlist.items.filter((x) => x !== clean),
        },
      });
    }
    return removed;
  }

  return {
    rootDir,
    getConfig,
    updateConfig,
    saveLatest,
    getLatestPngPath,
    getLatestEpdPath,
    listScenes,
    getScene,
    saveScene,
    deleteScene,
    decodePngDataUrl,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  createSceneStore,
  decodePngDataUrl,
};
