"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { loadShared } = require("./lib/shared-loader");
const { FB_BYTES, validateFrameBuffer } = require("./lib/framebuffer");
const { createEpaperClient } = require("./lib/epaper-client");
const { createSceneStore, decodePngDataUrl } = require("./lib/scene-store");
const { createTelemetryCollector } = require("./lib/telemetry");
const { renderWidgetFrame } = require("./lib/renderer");
const { createScheduler } = require("./lib/scheduler");

const appKit = loadShared("app-kit");
const eventBus = loadShared("event-bus");

const PUBLIC_DIR = path.join(__dirname, "public");
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version || "1.0.0";
  } catch {
    return "1.0.0";
  }
})();

function readRawBuffer(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function servePngFile(filePath, req, res) {
  if (!filePath || !fs.existsSync(filePath)) {
    return appKit.sendJson(res, 404, { ok: false, error: "Preview not found" }, { req });
  }
  const buf = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": "image/png",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  return res.end(req.method === "HEAD" ? undefined : buf);
}

function createPaperCasterApp(opts = {}) {
  const port = opts.port !== undefined ? opts.port : parseInt(process.env.PORT || "4000", 10) || 4000;
  const basePath = appKit.normalizeBasePath(
    opts.basePath !== undefined ? opts.basePath : process.env.BASE_PATH || "/paper-caster"
  );
  const nodeId = opts.nodeId || process.env.NODE_ID || os.hostname().replace(/\.local$/i, "");

  const disableMqtt = Boolean(opts.disableMqtt || process.env.DISABLE_MQTT === "1");
  const bus = disableMqtt
    ? null
    : opts.bus ||
      eventBus.createBusClient({
        app: "paper-caster",
        instanceId: nodeId,
        nodeId,
        version: PKG_VERSION,
        url: `http://127.0.0.1:${port}${basePath}/`,
        capabilities: ["paper-caster", "epaper-studio", "epaper-playlist"],
        primaryHost: process.env.MQTT_HOST || undefined,
        fallbackHost: process.env.MQTT_FALLBACK_HOST || undefined,
        port: parseInt(process.env.MQTT_PORT || "1883", 10) || 1883,
        clusterAgentUrl: opts.clusterAgentUrl || process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
        clusterToken: process.env.CLUSTER_TOKEN || "",
        autoDiscover: opts.autoDiscover !== false,
      });

  const store = opts.store || createSceneStore({ dataDir: opts.dataDir || null });
  const epaper = opts.epaperClient || createEpaperClient({ fetchFn: opts.fetchFn || null });
  const telemetry =
    opts.telemetryCollector ||
    createTelemetryCollector({
      fetchFn: opts.fetchFn || null,
    });
  const renderWidgetFn = opts.renderWidgetFn || renderWidgetFrame;

  const scheduler = createScheduler({
    store,
    epaper,
    telemetry,
    renderWidgetFn,
    onCast: (info) => {
      if (bus && typeof bus.publishEvent === "function") {
        bus.publishEvent("paper_caster.cast", info);
      }
    },
  });

  const handleStatic = appKit.createStaticHandler({
    publicDir: PUBLIC_DIR,
    appDir: __dirname,
    basePath,
    cacheControl: "no-cache",
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const rawPath = urlObj.pathname;

      if (basePath && (rawPath === "/" || rawPath === basePath)) {
        res.writeHead(302, { Location: `${basePath}/` });
        return res.end();
      }

      const p = appKit.stripBasePath(rawPath, basePath);

      if (p === "/api/health" && req.method === "GET") {
        const cfg = store.getConfig();
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            app: "paper-caster",
            version: PKG_VERSION,
            nodeId,
            epaperHost: cfg.epaperHost,
            activeMode: cfg.activeMode,
            mqttConnected: Boolean(bus && bus.getSnapshot && bus.getSnapshot().connected),
          },
          { req }
        );
      }

      if (p === "/api/state" && req.method === "GET") {
        const cfg = store.getConfig();
        const wc = cfg.widgetConfig || {};
        const [deviceRes, tel] = await Promise.all([
          epaper
            .getHealth(cfg.epaperHost)
            .then((d) => ({ online: true, ...d }))
            .catch((err) => ({ online: false, error: err.message })),
          telemetry.collect({
            weatherLat: wc.weatherLat,
            weatherLon: wc.weatherLon,
            weatherLabel: wc.weatherLabel,
          }),
        ]);
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            config: cfg,
            device: deviceRes,
            telemetry: tel,
            scenes: store.listScenes(),
            hasLatest: Boolean(store.getLatestPngPath() || store.getLatestEpdPath()),
          },
          { req }
        );
      }

      if (p === "/api/telemetry" && req.method === "GET") {
        const cfg = store.getConfig();
        const wc = cfg.widgetConfig || {};
        const tel = await telemetry.collect({
          weatherLat: wc.weatherLat,
          weatherLon: wc.weatherLon,
          weatherLabel: wc.weatherLabel,
        });
        return appKit.sendJson(res, 200, { ok: true, telemetry: tel }, { req });
      }

      if (p === "/api/config" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, 1024 * 1024);
        const updated = store.updateConfig(body || {});
        return appKit.sendJson(res, 200, { ok: true, config: updated }, { req });
      }

      if (p === "/api/cast/frame" && req.method === "POST") {
        const cfg = store.getConfig();
        const ctype = String(req.headers["content-type"] || "").toLowerCase();
        let epd4Buf = null;
        let pngBuf = null;
        let name = "Custom Cast";
        let kind = "custom";
        let saveToGallery = false;
        let clear = true;
        let keepMode = false;

        if (ctype.includes("application/octet-stream")) {
          epd4Buf = validateFrameBuffer(await readRawBuffer(req, FB_BYTES + 1024));
          clear = urlObj.searchParams.get("clear") !== "0";
          name = urlObj.searchParams.get("name") || name;
        } else {
          const body = await appKit.readJsonBody(req, 4 * 1024 * 1024);
          if (!body.frameBase64 || typeof body.frameBase64 !== "string") {
            throw Object.assign(new Error("Missing frameBase64 (259200-byte EPD4 frame)"), { statusCode: 400 });
          }
          epd4Buf = validateFrameBuffer(Buffer.from(body.frameBase64, "base64"));
          pngBuf = decodePngDataUrl(body.pngDataUrl);
          name = String(body.name || name).slice(0, 80);
          kind = String(body.kind || kind);
          saveToGallery = Boolean(body.saveToGallery);
          clear = body.clear !== false;
          keepMode = Boolean(body.keepMode);
        }

        const castRes = await epaper.pushFrame(cfg.epaperHost, epd4Buf, { clear });
        store.saveLatest(epd4Buf, pngBuf, name);
        if (!keepMode) {
          store.updateConfig({ activeMode: "manual" });
        }
        let savedScene = null;
        if (saveToGallery) {
          savedScene = store.saveScene({ name, kind, epd4Buf, pngBuf });
        }
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            cast: castRes,
            scene: savedScene,
            config: store.getConfig(),
          },
          { req }
        );
      }

      if (p === "/api/cast/widget" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, 1024 * 1024);
        const cur = store.getConfig();
        const nextWidget = {
          ...(cur.widgetConfig || {}),
          ...(body.widgetConfig && typeof body.widgetConfig === "object" ? body.widgetConfig : {}),
          ...(body.preset ? { preset: String(body.preset) } : {}),
          ...(body.noteTitle !== undefined ? { noteTitle: String(body.noteTitle) } : {}),
          ...(body.noteBody !== undefined ? { noteBody: String(body.noteBody) } : {}),
          ...(body.autoPrintTakeover !== undefined ? { autoPrintTakeover: Boolean(body.autoPrintTakeover) } : {}),
          ...(body.refreshSec !== undefined ? { refreshSec: Math.max(30, Number(body.refreshSec) || 120) } : {}),
        };
        const enableAuto = body.enableAuto !== false;
        const cfg = store.updateConfig({
          activeMode: enableAuto ? "widget" : cur.activeMode,
          widgetConfig: nextWidget,
        });
        const { res: castRes, tel } = await scheduler.renderAndCastPreset(cfg, nextWidget.preset);
        return appKit.sendJson(
          res,
          200,
          {
            ok: true,
            cast: castRes,
            telemetry: tel,
            config: store.getConfig(),
          },
          { req }
        );
      }

      if (p === "/api/cast/dashboard" && req.method === "POST") {
        const cfg = store.getConfig();
        const modeRes = await epaper.setMode(cfg.epaperHost, "dashboard");
        const updated = store.updateConfig({ activeMode: "dashboard" });
        return appKit.sendJson(res, 200, { ok: true, device: modeRes, config: updated }, { req });
      }

      if (p === "/api/cast/message" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, 256 * 1024);
        const cfg = store.getConfig();
        const msgRes = await epaper.pushMessage(cfg.epaperHost, {
          title: body.title || "",
          body: body.body || body.message || "",
          clear: Boolean(body.clear),
        });
        return appKit.sendJson(res, 200, { ok: true, result: msgRes }, { req });
      }

      if (p === "/api/scenes" && req.method === "GET") {
        return appKit.sendJson(res, 200, { ok: true, scenes: store.listScenes() }, { req });
      }

      if (p === "/api/scenes" && req.method === "POST") {
        const body = await appKit.readJsonBody(req, 4 * 1024 * 1024);
        if (!body.frameBase64 || typeof body.frameBase64 !== "string") {
          throw Object.assign(new Error("Missing frameBase64"), { statusCode: 400 });
        }
        const epd4Buf = validateFrameBuffer(Buffer.from(body.frameBase64, "base64"));
        const scene = store.saveScene({
          name: body.name || "Saved Scene",
          kind: body.kind || "custom",
          epd4Buf,
          pngDataUrl: body.pngDataUrl || null,
        });
        return appKit.sendJson(res, 201, { ok: true, scene }, { req });
      }

      const sceneCastMatch = p.match(/^\/api\/scenes\/([^/]+)\/cast$/);
      if (sceneCastMatch && req.method === "POST") {
        const sc = store.getScene(decodeURIComponent(sceneCastMatch[1]));
        if (!sc) {
          return appKit.sendJson(res, 404, { ok: false, error: "Scene not found" }, { req });
        }
        const cfg = store.getConfig();
        const buf = sc.readEpdBuffer();
        const pngBuf = sc.pngPath ? fs.readFileSync(sc.pngPath) : null;
        const castRes = await epaper.pushFrame(cfg.epaperHost, buf, { clear: true });
        store.saveLatest(buf, pngBuf, sc.meta.name);
        return appKit.sendJson(res, 200, { ok: true, scene: sc.meta, cast: castRes }, { req });
      }

      const scenePngMatch = p.match(/^\/api\/scenes\/([^/]+)\/preview\.png$/);
      if (scenePngMatch && (req.method === "GET" || req.method === "HEAD")) {
        const sc = store.getScene(decodeURIComponent(scenePngMatch[1]));
        return servePngFile(sc ? sc.pngPath : null, req, res);
      }

      const sceneDelMatch = p.match(/^\/api\/scenes\/([^/]+)$/);
      if (sceneDelMatch && req.method === "DELETE") {
        const ok = store.deleteScene(decodeURIComponent(sceneDelMatch[1]));
        return appKit.sendJson(res, ok ? 200 : 404, { ok }, { req });
      }

      if (p === "/api/latest.png" && (req.method === "GET" || req.method === "HEAD")) {
        return servePngFile(store.getLatestPngPath(), req, res);
      }

      if (req.method === "GET" || req.method === "HEAD") {
        return handleStatic(rawPath, req, res);
      }

      return appKit.sendJson(res, 404, { ok: false, error: "Not found" }, { req });
    } catch (err) {
      const code = err && err.statusCode ? err.statusCode : 500;
      return appKit.sendJson(
        res,
        code,
        { ok: false, error: err && err.message ? err.message : String(err) },
        { req }
      );
    }
  });

  async function start() {
    if (bus && typeof bus.start === "function") bus.start();
    if (!opts.disableScheduler) scheduler.start();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "0.0.0.0", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    return { port: addr ? addr.port : port, basePath };
  }

  async function stop() {
    scheduler.stop();
    if (bus && typeof bus.stop === "function") {
      try {
        await bus.stop();
      } catch {}
    }
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop, store, epaper, telemetry, scheduler };
}

if (require.main === module) {
  const app = createPaperCasterApp();
  app.start().then((info) => {
    console.log(`[paper-caster] listening on http://0.0.0.0:${info.port}${info.basePath}/`);
  });
}

module.exports = { createPaperCasterApp };
