"use strict";

function createScheduler({
  store,
  epaper,
  telemetry,
  renderWidgetFn,
  onCast = null,
  pollIntervalMs = 20000,
} = {}) {
  let timer = null;
  let running = false;
  let lastWidgetCastAt = 0;
  let lastPlaylistCastAt = 0;
  let lastPrintTakeoverCastAt = 0;
  let wasPrinting = false;

  async function renderAndCastPreset(cfg, presetOverride = null, extraMeta = {}) {
    const wc = cfg.widgetConfig || {};
    const tel = await telemetry.collect({
      weatherLat: wc.weatherLat,
      weatherLon: wc.weatherLon,
      weatherLabel: wc.weatherLabel,
    });
    const preset = presetOverride || wc.preset || "split-board";
    const rendered = await renderWidgetFn({
      ...tel,
      preset,
      noteTitle: wc.noteTitle || "",
      noteBody: wc.noteBody || "",
      ...extraMeta,
    });
    const res = await epaper.pushFrame(cfg.epaperHost, rendered.epd4Buf, { clear: true });
    store.saveLatest(rendered.epd4Buf, rendered.pngBuf, `Live: ${preset}`);
    if (onCast) onCast({ kind: "widget", preset, result: res });
    return { res, tel, rendered };
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const cfg = store.getConfig();
      const now = Date.now();
      const wc = cfg.widgetConfig || {};
      const pl = cfg.playlist || {};
      const wantAutoPrint = Boolean(
        (cfg.activeMode === "widget" && wc.autoPrintTakeover) ||
          (cfg.activeMode === "playlist" && pl.autoPrintTakeover)
      );

      // Check Bambu P1S state when auto-takeover or live widget is active
      if (wantAutoPrint || cfg.activeMode === "widget") {
        const tel = await telemetry.collect({
          weatherLat: wc.weatherLat,
          weatherLon: wc.weatherLon,
          weatherLabel: wc.weatherLabel,
        });
        const printingNow = Boolean(tel.printer && tel.printer.isPrinting);

        if (wantAutoPrint && printingNow) {
          wasPrinting = true;
          if (now - lastPrintTakeoverCastAt >= 45000) {
            lastPrintTakeoverCastAt = now;
            const rendered = await renderWidgetFn({
              ...tel,
              preset: "printer-focus",
              noteTitle: wc.noteTitle || "",
              noteBody: wc.noteBody || "",
            });
            const res = await epaper.pushFrame(cfg.epaperHost, rendered.epd4Buf, { clear: true });
            store.saveLatest(rendered.epd4Buf, rendered.pngBuf, `Printing (${tel.printer.mc_percent}%)`);
            if (onCast) onCast({ kind: "print-takeover", result: res });
          }
          return;
        }

        if (wasPrinting && !printingNow) {
          wasPrinting = false;
          // Push one final 100%/FINISH update before returning to regular mode
          const rendered = await renderWidgetFn({
            ...tel,
            preset: "printer-focus",
            noteTitle: wc.noteTitle || "",
            noteBody: wc.noteBody || "",
          });
          await epaper.pushFrame(cfg.epaperHost, rendered.epd4Buf, { clear: true });
          store.saveLatest(rendered.epd4Buf, rendered.pngBuf, "Print Finished");
          lastWidgetCastAt = now;
          lastPlaylistCastAt = now;
          return;
        }
      }

      if (cfg.activeMode === "widget") {
        const periodMs = Math.max(30, Number(wc.refreshSec || 120)) * 1000;
        if (now - lastWidgetCastAt >= periodMs) {
          lastWidgetCastAt = now;
          await renderAndCastPreset(cfg);
        }
        return;
      }

      if (cfg.activeMode === "playlist" && pl.enabled && Array.isArray(pl.items) && pl.items.length > 0) {
        const periodMs = Math.max(30, Number(pl.intervalSec || 300)) * 1000;
        if (now - lastPlaylistCastAt >= periodMs) {
          lastPlaylistCastAt = now;
          const idx = Math.abs(Number(pl.cursor || 0)) % pl.items.length;
          const sceneId = pl.items[idx];
          const sc = store.getScene(sceneId);
          if (sc) {
            const buf = sc.readEpdBuffer();
            const pngBuf = sc.pngPath ? require("fs").readFileSync(sc.pngPath) : null;
            const res = await epaper.pushFrame(cfg.epaperHost, buf, { clear: true });
            store.saveLatest(buf, pngBuf, sc.meta.name);
            store.updateConfig({ playlist: { ...pl, cursor: (idx + 1) % pl.items.length } });
            if (onCast) onCast({ kind: "playlist", sceneId, result: res });
          }
        }
      }
    } catch {
      // Ignore transient LAN/e-paper errors during background tick
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(tick, pollIntervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    tick,
    renderAndCastPreset,
  };
}

module.exports = {
  createScheduler,
};
