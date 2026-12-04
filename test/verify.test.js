"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");

const {
  EPD_WIDTH,
  EPD_HEIGHT,
  PIXEL_COUNT,
  FB_BYTES,
  packGrayscaleToEpd4,
  unpackEpd4ToGrayscale,
  createSolidFrame,
} = require("../lib/framebuffer");
const { createPaperCasterApp } = require("../server");

test("framebuffer packs LilyGo-EPD47 nibbles (even->low, odd->high) and round-trips", () => {
  const gray = Buffer.alloc(PIXEL_COUNT, 0xff);
  // Pixel 0 = 0x00 (black -> nibble 0), Pixel 1 = 0xF0 (white -> nibble 15)
  gray[0] = 0x00;
  gray[1] = 0xff;
  const packed = packGrayscaleToEpd4(gray);
  assert.strictEqual(packed.length, FB_BYTES);
  assert.strictEqual(packed[0], 0xf0); // low=0, high=0xF

  const unpacked = unpackEpd4ToGrayscale(packed);
  assert.strictEqual(unpacked[0], 0);
  assert.strictEqual(unpacked[1], 255);
  assert.strictEqual(EPD_WIDTH * EPD_HEIGHT, PIXEL_COUNT);
});

test("Paper Caster HTTP API casts frames, saves/casts/deletes scenes, and switches modes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "paper-caster-test-"));
  const pushedFrames = [];
  const modesSet = [];

  const mockEpaper = {
    async getHealth() {
      return { ok: true, version: "1.1.0", rssi: -30, resolvedHost: "pocket-epaper.local" };
    },
    async pushFrame(host, buf, opts) {
      pushedFrames.push({ host, len: buf.length, clear: opts.clear });
      return { ok: true, host, bytes: buf.length, cleared: opts.clear, durationMs: 12 };
    },
    async setMode(host, mode) {
      modesSet.push({ host, mode });
      return { ok: true, host, mode };
    },
    async pushMessage(host, msg) {
      return { ok: true, host, ...msg };
    },
  };

  const mockTelemetry = {
    async collect() {
      return {
        clockStr: "Thu Dec 3, 6:20 PM",
        timeBig: "06:20",
        ampm: "PM",
        dateLong: "Thursday, December 3, 2026",
        printer: { reachable: true, gcode_state: "RUNNING", isPrinting: true, mc_percent: 42, subtask_name: "case" },
        cluster: { reachable: true, nodeId: "workstation-1", cpuLoadPct: 10, cores: 14 },
        home: { reachable: false },
        weather: { ok: false },
      };
    },
  };

  const app = createPaperCasterApp({
    port: 0,
    disableMqtt: true,
    disableScheduler: true,
    dataDir: tmpDir,
    epaperClient: mockEpaper,
    telemetryCollector: mockTelemetry,
  });
  const info = await app.start();
  const baseUrl = `http://127.0.0.1:${info.port}${info.basePath}`;

  try {
    const hRes = await fetch(`${baseUrl}/api/health`);
    assert.strictEqual(hRes.status, 200);
    const hJson = await hRes.json();
    assert.strictEqual(hJson.ok, true);
    assert.strictEqual(hJson.app, "paper-caster");

    // Cast raw frame + save to gallery
    const frameBuf = createSolidFrame(0x88);
    const pngStub = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const castRes = await fetch(`${baseUrl}/api/cast/frame`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        frameBase64: frameBuf.toString("base64"),
        pngDataUrl: pngStub,
        name: "Test Poster",
        kind: "note",
        saveToGallery: true,
      }),
    });
    assert.strictEqual(castRes.status, 200);
    const castJson = await castRes.json();
    assert.strictEqual(castJson.ok, true);
    assert.ok(castJson.scene && castJson.scene.id);
    assert.strictEqual(pushedFrames.length, 1);
    assert.strictEqual(pushedFrames[0].len, FB_BYTES);

    // Latest PNG endpoint
    const latestRes = await fetch(`${baseUrl}/api/latest.png`);
    assert.strictEqual(latestRes.status, 200);

    // Cast saved scene by ID
    const scId = castJson.scene.id;
    const scCastRes = await fetch(`${baseUrl}/api/scenes/${encodeURIComponent(scId)}/cast`, { method: "POST" });
    assert.strictEqual(scCastRes.status, 200);
    assert.strictEqual(pushedFrames.length, 2);

    // Cast live widget
    const wRes = await fetch(`${baseUrl}/api/cast/widget`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preset: "split-board", enableAuto: true }),
    });
    assert.strictEqual(wRes.status, 200);
    assert.strictEqual(pushedFrames.length, 3);

    // Switch back to standalone dashboard
    const dRes = await fetch(`${baseUrl}/api/cast/dashboard`, { method: "POST" });
    assert.strictEqual(dRes.status, 200);
    assert.deepStrictEqual(modesSet[0], { host: "pocket-epaper.local", mode: "dashboard" });

    // Delete scene
    const delRes = await fetch(`${baseUrl}/api/scenes/${encodeURIComponent(scId)}`, { method: "DELETE" });
    assert.strictEqual(delRes.status, 200);
  } finally {
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
