"use strict";

(function () {
  const EPD_W = 960;
  const EPD_H = 540;
  const FB_BYTES = (EPD_W * EPD_H) / 2;
  const esc = (window.PocketUI && window.PocketUI.esc) || ((s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" }[c])));

  const canvas = document.getElementById("epdCanvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });

  const state = {
    activeTab: "widgets",
    config: null,
    device: null,
    telemetry: null,
    scenes: [],
    uploadedImage: null,
    activeArtPreset: null,
    sketchTool: "pen",
    sketchHistory: [],
    drawing: false,
    startX: 0,
    startY: 0,
    snapshotBeforeShape: null,
  };

  function apiUrl(rel) {
    const base = location.pathname.endsWith("/") ? location.pathname : `${location.pathname}/`;
    return `${base}${rel.replace(/^\/+/, "")}`;
  }

  function setStatus(msg) {
    document.getElementById("castStatus").textContent = msg;
  }

  async function fetchJson(rel, opts = {}) {
    const res = await fetch(apiUrl(rel), opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  // --- Quantization & LilyGo-EPD47 4-bit Packing ---

  function quantizeCanvasToPreviewAndEpd4() {
    const imgData = ctx.getImageData(0, 0, EPD_W, EPD_H);
    const d = imgData.data;
    const dither = document.getElementById("selDither").value;
    const invert = document.getElementById("chkInvert").checked;

    const lum = new Float32Array(EPD_W * EPD_H);
    for (let i = 0; i < lum.length; i += 1) {
      const idx = i * 4;
      let g = 0.299 * d[idx] + 0.587 * d[idx + 1] + 0.114 * d[idx + 2];
      if (invert) g = 255 - g;
      lum[i] = g;
    }

    const q = new Uint8Array(EPD_W * EPD_H);
    if (dither === "bw") {
      for (let i = 0; i < lum.length; i += 1) {
        q[i] = lum[i] < 135 ? 0 : 255;
      }
    } else if (dither === "floyd" || dither === "atkinson") {
      const levels = dither === "atkinson" ? 1 : 15;
      for (let y = 0; y < EPD_H; y += 1) {
        for (let x = 0; x < EPD_W; x += 1) {
          const i = y * EPD_W + x;
          const oldVal = Math.max(0, Math.min(255, lum[i]));
          const newVal = Math.round((oldVal / 255) * levels) * (255 / levels);
          q[i] = Math.round(newVal);
          const err = oldVal - newVal;
          if (dither === "floyd") {
            if (x + 1 < EPD_W) lum[i + 1] += (err * 7) / 16;
            if (y + 1 < EPD_H) {
              if (x > 0) lum[i + EPD_W - 1] += (err * 3) / 16;
              lum[i + EPD_W] += (err * 5) / 16;
              if (x + 1 < EPD_W) lum[i + EPD_W + 1] += (err * 1) / 16;
            }
          } else {
            const e = err / 8;
            if (x + 1 < EPD_W) lum[i + 1] += e;
            if (x + 2 < EPD_W) lum[i + 2] += e;
            if (y + 1 < EPD_H) {
              if (x > 0) lum[i + EPD_W - 1] += e;
              lum[i + EPD_W] += e;
              if (x + 1 < EPD_W) lum[i + EPD_W + 1] += e;
            }
            if (y + 2 < EPD_H) lum[i + EPD_W * 2] += e;
          }
        }
      }
    } else {
      for (let i = 0; i < lum.length; i += 1) {
        const nib = Math.max(0, Math.min(15, Math.round((lum[i] / 255) * 15)));
        q[i] = nib * 17;
      }
    }

    // Pack into 259,200 bytes matching epd_draw_pixel(): even x -> low nibble, odd x -> high nibble
    const packed = new Uint8Array(FB_BYTES);
    for (let i = 0; i < FB_BYTES; i += 1) {
      const p0 = (q[i * 2] >> 4) & 0x0f;
      const p1 = (q[i * 2 + 1] >> 4) & 0x0f;
      packed[i] = p0 | (p1 << 4);
    }

    // Also produce a dithered PNG preview canvas so saved thumbnails match real e-paper output
    const prevCanvas = document.createElement("canvas");
    prevCanvas.width = EPD_W;
    prevCanvas.height = EPD_H;
    const pCtx = prevCanvas.getContext("2d");
    const pImg = pCtx.createImageData(EPD_W, EPD_H);
    for (let i = 0; i < q.length; i += 1) {
      const v = q[i];
      const o = i * 4;
      pImg.data[o] = v;
      pImg.data[o + 1] = v;
      pImg.data[o + 2] = v;
      pImg.data[o + 3] = 255;
    }
    pCtx.putImageData(pImg, 0, 0);

    let bin = "";
    const chunk = 8192;
    for (let i = 0; i < packed.length; i += chunk) {
      bin += String.fromCharCode(...packed.subarray(i, i + chunk));
    }
    return {
      frameBase64: btoa(bin),
      pngDataUrl: prevCanvas.toDataURL("image/png"),
    };
  }

  // --- Renderers for Interactive Browser Canvas ---

  function drawRoundedRect(x, y, w, h, r, fill, stroke, lineW = 3) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lineW;
      ctx.stroke();
    }
  }

  function wrapLines(text, maxWidth) {
    const words = String(text || "").split(/\s+/);
    const lines = [];
    let cur = "";
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width > maxWidth && cur) {
        lines.push(cur);
        cur = w;
      } else {
        cur = test;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }

  function renderWidgetPreview() {
    const preset = document.getElementById("selPreset").value;
    const noteTitle = document.getElementById("inpWidgetNoteTitle").value.trim();
    const noteBody = document.getElementById("inpWidgetNoteBody").value.trim();
    const tel = state.telemetry || {};
    const p = tel.printer || {};
    const c = tel.cluster || {};
    const h = tel.home || {};
    const w = tel.weather || {};
    const clk = tel.clockStr || new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, EPD_W, EPD_H);

    if (preset === "sticky-note") {
      ctx.fillStyle = "#f2f2f2";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      drawRoundedRect(28, 28, 904, 484, 16, "#ffffff", "#111111", 5);
      ctx.fillStyle = "#111111";
      ctx.fillRect(30, 30, 900, 78);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 30px system-ui, sans-serif";
      ctx.fillText(noteTitle || "HOUSE NOTE", 54, 79);
      ctx.fillStyle = "#111111";
      ctx.font = "bold 42px system-ui, sans-serif";
      const lines = wrapLines(noteBody || "Set your pinned note above and tap Cast!", 820);
      lines.slice(0, 6).forEach((ln, idx) => ctx.fillText(ln, 54, 174 + idx * 56));
      return;
    }

    if (preset === "clock-weather") {
      drawRoundedRect(24, 24, 912, 400, 18, "#ffffff", "#111111", 4);
      ctx.fillStyle = "#555555";
      ctx.font = "bold 22px system-ui, sans-serif";
      ctx.fillText((tel.dateLong || new Date().toDateString()).toUpperCase(), 56, 72);
      ctx.fillStyle = "#000000";
      ctx.font = "bold 136px system-ui, sans-serif";
      const tb = tel.timeBig || "12:00";
      ctx.fillText(tb, 52, 226);
      const tw = ctx.measureText(tb).width;
      ctx.fillStyle = "#444444";
      ctx.font = "bold 42px system-ui, sans-serif";
      ctx.fillText(tel.ampm || "", 68 + tw, 175);

      ctx.strokeStyle = "#cccccc";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(56, 294);
      ctx.lineTo(904, 294);
      ctx.stroke();

      ctx.fillStyle = "#111111";
      ctx.font = "bold 44px system-ui, sans-serif";
      if (w.ok) {
        ctx.fillText(`${w.tempF}°F`, 56, 368);
        ctx.font = "bold 24px system-ui, sans-serif";
        ctx.fillText(`${w.condition} · Feels ${w.feelsF}°F`, 230, 352);
        ctx.fillStyle = "#555555";
        ctx.font = "19px system-ui, sans-serif";
        ctx.fillText(`High ${w.highF ?? "--"}°F   Low ${w.lowF ?? "--"}°F   Wind ${w.windMph ?? "--"} mph`, 230, 390);
      } else {
        ctx.font = "24px system-ui, sans-serif";
        ctx.fillText("Pocket Cloud House Display", 56, 366);
      }

      drawRoundedRect(24, 444, 912, 72, 12, "#121212", null);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 22px system-ui, sans-serif";
      const foot = noteBody ? (noteTitle ? `${noteTitle}: ${noteBody}` : noteBody) : p.isPrinting ? `Printing: ${p.subtask_name} (${p.mc_percent}%, ${p.remainingFormatted} left)` : `3D Printer: ${p.gcode_state || "IDLE"} · Paper Caster`;
      ctx.fillText(foot.slice(0, 66), 46, 488);
      return;
    }

    // Header for split / printer-focus / house-status
    ctx.fillStyle = "#0e0e0e";
    ctx.fillRect(0, 0, EPD_W, 64);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 26px system-ui, sans-serif";
    ctx.fillText(preset === "printer-focus" ? "3D PRINTER · LIVE PRINT MONITOR" : "POCKET CLOUD · HOUSE SCREEN", 24, 42);
    ctx.font = "bold 18px system-ui, sans-serif";
    const rightTxt = w.ok ? `${clk}  |  ${w.tempF}°F` : clk;
    const rw = ctx.measureText(rightTxt).width;
    ctx.fillText(rightTxt, EPD_W - 24 - rw, 40);

    if (preset === "printer-focus") {
      drawRoundedRect(26, 86, 908, 428, 16, "#ffffff", "#111111", 4);
      ctx.fillStyle = "#e8e8e8";
      ctx.fillRect(28, 88, 904, 58);
      ctx.fillStyle = "#111111";
      ctx.font = "bold 22px system-ui, sans-serif";
      ctx.fillText(`Job: ${(p.subtask_name || "No active print job").slice(0, 44)}`, 48, 125);
      drawRoundedRect(770, 96, 144, 42, 8, "#111111", null);
      ctx.fillStyle = "#ffffff";
      ctx.fillText(p.gcode_state || "IDLE", 796, 124);

      ctx.fillStyle = "#000000";
      ctx.font = "bold 112px system-ui, sans-serif";
      ctx.fillText(`${p.mc_percent || 0}%`, 54, 272);
      ctx.font = "bold 30px system-ui, sans-serif";
      ctx.fillText(`Layer ${p.layer_num || 0} / ${p.total_layer_num || 0}`, 340, 224);
      ctx.fillStyle = "#333333";
      ctx.fillText(p.isPrinting ? `ETA: ${p.remainingFormatted || "--"}` : `State: ${p.gcode_state || "IDLE"}`, 340, 274);

      drawRoundedRect(54, 326, 852, 52, 10, "#f2f2f2", "#111111", 4);
      const fw = Math.round((840 * Math.max(0, Math.min(100, Number(p.mc_percent || 0)))) / 100);
      if (fw > 6) drawRoundedRect(60, 332, fw, 40, 6, "#181818", null);
      ctx.fillStyle = "#222222";
      ctx.font = "bold 22px system-ui, sans-serif";
      ctx.fillText(`Nozzle: ${p.nozzle_temper ?? 0}° / ${p.nozzle_target_temper ?? 0}°C      Bed: ${p.bed_temper ?? 0}° / ${p.bed_target_temper ?? 0}°C`, 54, 434);
      return;
    }

    if (preset === "house-status") {
      const tiles = [
        ["WEATHER", w.ok ? `${w.tempF}°F` : "--", w.ok ? w.condition : ""],
        ["LIGHTS", h.reachable ? `${h.lightsOn}/${h.lightsTotal}` : "--", "Home Hub Lights"],
        ["LOCKS", h.reachable ? `${h.locksLocked}/${h.locksTotal}` : "--", "Secured Doors"],
        ["POWER", h.powerWatts != null ? `${h.powerWatts} W` : "--", "Live Consumption"],
        ["3D PRINTER", p.isPrinting ? `${p.mc_percent}%` : (p.gcode_state || "IDLE"), (p.subtask_name || "").slice(0, 20)],
        ["CLUSTER", c.reachable ? `${c.cpuLoadPct}%` : "--", c.nodeId || "Host"],
      ];
      tiles.forEach(([lbl, big, sub], idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = 26 + col * 308;
        const y = 84 + row * 178;
        drawRoundedRect(x, y, 292, 162, 12, "#ffffff", "#111111", 3);
        ctx.fillStyle = "#e8e8e8";
        ctx.fillRect(x + 2, y + 2, 288, 38);
        ctx.fillStyle = "#111111";
        ctx.font = "bold 18px system-ui, sans-serif";
        ctx.fillText(lbl, x + 16, y + 28);
        ctx.font = "bold 42px system-ui, sans-serif";
        ctx.fillText(String(big), x + 18, y + 100);
        ctx.fillStyle = "#555555";
        ctx.font = "15px system-ui, sans-serif";
        ctx.fillText(sub, x + 18, y + 138);
      });
      drawRoundedRect(26, 444, 908, 72, 10, "#efefef", "#111111", 2);
      ctx.fillStyle = "#111111";
      ctx.font = "bold 19px system-ui, sans-serif";
      ctx.fillText((noteBody || "Smart Home & Cluster Overview · Paper Caster").slice(0, 68), 44, 487);
      return;
    }

    // Default: split-board
    drawRoundedRect(22, 82, 448, 336, 12, "#ffffff", "#111111", 3);
    ctx.fillStyle = "#e4e4e4";
    ctx.fillRect(24, 84, 444, 44);
    ctx.fillStyle = "#111111";
    ctx.font = "bold 22px system-ui, sans-serif";
    ctx.fillText("3D PRINTER", 40, 114);
    drawRoundedRect(344, 91, 116, 30, 6, "#111111", null);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 15px system-ui, sans-serif";
    ctx.fillText(p.gcode_state || "IDLE", 366, 111);

    ctx.fillStyle = "#111111";
    ctx.font = "bold 18px system-ui, sans-serif";
    ctx.fillText(`Job: ${(p.subtask_name || "(idle)").slice(0, 30)}`, 42, 164);
    ctx.font = "bold 72px system-ui, sans-serif";
    ctx.fillText(`${p.mc_percent || 0}%`, 42, 250);
    ctx.font = "22px system-ui, sans-serif";
    ctx.fillText(`Layer ${p.layer_num || 0} / ${p.total_layer_num || 0}`, 220, 218);
    ctx.fillText(p.isPrinting ? `ETA ${p.remainingFormatted}` : `State: ${p.gcode_state || "IDLE"}`, 220, 252);
    drawRoundedRect(42, 282, 408, 34, 6, "#f4f4f4", "#111111", 3);
    const fillW = Math.round((400 * Math.max(0, Math.min(100, Number(p.mc_percent || 0)))) / 100);
    if (fillW > 6) drawRoundedRect(46, 286, fillW, 26, 4, "#181818", null);
    ctx.fillStyle = "#222222";
    ctx.font = "bold 18px system-ui, sans-serif";
    ctx.fillText(`Nozzle ${p.nozzle_temper ?? 0}°C  ·  Bed ${p.bed_temper ?? 0}°C`, 42, 356);

    drawRoundedRect(490, 82, 448, 336, 12, "#ffffff", "#111111", 3);
    ctx.fillStyle = "#e4e4e4";
    ctx.fillRect(492, 84, 444, 44);
    ctx.fillStyle = "#111111";
    ctx.font = "bold 22px system-ui, sans-serif";
    ctx.fillText("HOUSE & CLUSTER", 508, 114);
    let yCur = 166;
    ctx.font = "bold 18px system-ui, sans-serif";
    if (w.ok) {
      ctx.fillText(`Weather: ${w.tempF}°F ${w.condition}`, 510, yCur);
      yCur += 38;
    }
    ctx.font = "18px system-ui, sans-serif";
    if (c.reachable) {
      ctx.fillText(`Host: ${c.nodeId} · CPU ${c.cpuLoadPct}% (${c.cores}c)`, 510, yCur);
      yCur += 36;
      if (c.memTotalGb) {
        ctx.fillText(`Memory: ${c.memUsedGb} / ${c.memTotalGb} GB`, 510, yCur);
        yCur += 36;
      }
    }
    if (h.reachable) {
      ctx.fillText(`Home Hub: Lights ${h.lightsOn}/${h.lightsTotal} · Locks ${h.locksLocked}/${h.locksTotal}`, 510, yCur);
    }

    drawRoundedRect(22, 434, 916, 84, 10, "#efefef", "#111111", 2);
    ctx.fillStyle = "#111111";
    ctx.font = "bold 21px system-ui, sans-serif";
    ctx.fillText(noteBody ? (noteTitle ? `${noteTitle}: ${noteBody}` : noteBody) : "Paper Caster Live House Board · Auto-Takeover Ready", 42, 483);
  }

  function renderNotePoster() {
    const style = document.getElementById("selNoteStyle").value;
    const headline = document.getElementById("inpNoteHeadline").value.trim() || "HELLO!";
    const body = document.getElementById("txtNoteBody").value.trim();
    const footer = document.getElementById("inpNoteFooter").value.trim();
    const bodySize = Number(document.getElementById("rngNoteSize").value) || 48;

    if (style === "bold") {
      ctx.fillStyle = "#111111";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      drawRoundedRect(26, 26, 908, 488, 18, "#111111", "#ffffff", 4);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 64px system-ui, sans-serif";
      ctx.fillText(headline, 58, 120);
      ctx.fillStyle = "#e0e0e0";
      ctx.font = `bold ${bodySize}px system-ui, sans-serif`;
      wrapLines(body, 830).slice(0, 5).forEach((ln, idx) => ctx.fillText(ln, 58, 206 + idx * (bodySize + 12)));
      ctx.fillStyle = "#aaaaaa";
      ctx.font = "20px system-ui, sans-serif";
      ctx.fillText(footer, 58, 482);
    } else if (style === "terminal") {
      ctx.fillStyle = "#080808";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 3;
      ctx.strokeRect(20, 20, 920, 500);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 26px monospace";
      ctx.fillText(`root@pocket-cloud:~# echo "${headline}"`, 44, 72);
      ctx.font = `${Math.min(46, bodySize)}px monospace`;
      wrapLines(body, 860).slice(0, 6).forEach((ln, idx) => ctx.fillText(`> ${ln}`, 44, 152 + idx * 54));
      ctx.fillStyle = "#bbbbbb";
      ctx.font = "18px monospace";
      ctx.fillText(`[${footer}]`, 44, 492);
    } else if (style === "bubble") {
      ctx.fillStyle = "#e6e6e6";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      drawRoundedRect(46, 36, 868, 390, 36, "#ffffff", "#000000", 6);
      ctx.beginPath();
      ctx.moveTo(210, 424);
      ctx.lineTo(150, 504);
      ctx.lineTo(290, 424);
      ctx.closePath();
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.lineWidth = 6;
      ctx.strokeStyle = "#000000";
      ctx.stroke();
      ctx.fillStyle = "#000000";
      ctx.font = "bold 54px system-ui, sans-serif";
      ctx.fillText(headline, 88, 114);
      ctx.font = `bold ${bodySize}px system-ui, sans-serif`;
      wrapLines(body, 780).slice(0, 4).forEach((ln, idx) => ctx.fillText(ln, 88, 194 + idx * (bodySize + 10)));
      ctx.font = "bold 20px system-ui, sans-serif";
      ctx.fillText(footer, 330, 494);
    } else if (style === "minimal") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      ctx.fillStyle = "#000000";
      ctx.fillRect(54, 58, 12, 424);
      ctx.font = "bold 58px system-ui, sans-serif";
      ctx.fillText(headline, 96, 126);
      ctx.font = `${bodySize}px system-ui, sans-serif`;
      ctx.fillStyle = "#222222";
      wrapLines(body, 800).slice(0, 5).forEach((ln, idx) => ctx.fillText(ln, 96, 208 + idx * (bodySize + 12)));
      ctx.fillStyle = "#666666";
      ctx.font = "20px system-ui, sans-serif";
      ctx.fillText(footer, 96, 476);
    } else {
      // newspaper
      ctx.fillStyle = "#f4f3ee";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      ctx.strokeStyle = "#111111";
      ctx.lineWidth = 6;
      ctx.strokeRect(24, 24, 912, 492);
      ctx.fillStyle = "#111111";
      ctx.font = "bold 20px Georgia, serif";
      ctx.fillText("THE POCKET CLOUD CHRONICLE", 54, 64);
      ctx.fillRect(54, 76, 852, 4);
      ctx.font = "bold 62px Georgia, serif";
      ctx.fillText(headline, 54, 152);
      ctx.fillRect(54, 174, 852, 2);
      ctx.font = `${bodySize}px Georgia, serif`;
      wrapLines(body, 850).slice(0, 5).forEach((ln, idx) => ctx.fillText(ln, 54, 238 + idx * (bodySize + 12)));
      ctx.fillStyle = "#555555";
      ctx.font = "italic 20px Georgia, serif";
      ctx.fillText(footer, 54, 488);
    }
  }

  function renderGenerativeArt(kind) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, EPD_W, EPD_H);
    if (kind === "lcars") {
      ctx.fillStyle = "#0b0b0b";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      ctx.fillStyle = "#d4d4d4";
      drawRoundedRect(24, 24, 190, 492, 42, "#d4d4d4", null);
      ctx.fillRect(140, 24, 796, 54);
      ctx.fillRect(140, 462, 796, 54);
      ctx.fillStyle = "#0b0b0b";
      ctx.fillRect(214, 78, 722, 384);
      ctx.fillStyle = "#ffffff";
      ctx.font = "bold 44px system-ui, sans-serif";
      ctx.fillText("LCARS 47634.2 · HOUSE CORE", 250, 154);
      ctx.fillStyle = "#bbbbbb";
      ctx.font = "bold 26px monospace";
      const p = (state.telemetry && state.telemetry.printer) || {};
      ctx.fillText(`STARSHIP TELEMETRY: ONLINE`, 250, 224);
      ctx.fillText(`FABRICATOR P1S: ${p.gcode_state || "IDLE"} (${p.mc_percent || 0}%)`, 250, 274);
      ctx.fillText(`SUBSPACE LINK: POCKET-EPAPER.LOCAL`, 250, 324);
      ctx.fillText(`WARP CORE STATUS: NOMINAL`, 250, 374);
    } else if (kind === "retro") {
      ctx.fillStyle = "#d8dcc8";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      drawRoundedRect(32, 26, 896, 488, 22, "#cfd5be", "#242a1c", 6);
      ctx.fillStyle = "#242a1c";
      ctx.font = "bold 36px monospace";
      ctx.fillText("POCKET BOY COLOR · LVL 99", 72, 96);
      ctx.fillRect(72, 118, 816, 4);
      ctx.font = "bold 52px monospace";
      ctx.fillText("PRESS IO21 TO CONTINUE", 110, 270);
      ctx.font = "28px monospace";
      ctx.fillText("HP [||||||||||||||] 100/100", 110, 360);
      ctx.fillText("WIFI: KHAN  ·  OTA: READY", 110, 420);
    } else if (kind === "opart") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      for (let r = 460; r >= 20; r -= 22) {
        ctx.beginPath();
        ctx.arc(EPD_W / 2, EPD_H / 2, r, 0, Math.PI * 2);
        ctx.fillStyle = (Math.round(r / 22) % 2 === 0) ? "#111111" : "#ffffff";
        ctx.fill();
      }
      drawRoundedRect(240, 210, 480, 120, 16, "#ffffff", "#000000", 6);
      ctx.fillStyle = "#000000";
      ctx.font = "bold 46px system-ui, sans-serif";
      ctx.fillText("POCKET CLOUD", 308, 286);
    } else {
      const quotes = [
        ["The best way to predict the future is to invent it.", "Alan Kay"],
        ["Simplicity is prerequisite for reliability.", "Edsger W. Dijkstra"],
        ["Make it work, make it right, make it fast.", "Kent Beck"],
        ["Any sufficiently advanced technology is indistinguishable from magic.", "Arthur C. Clarke"],
      ];
      const pick = quotes[Math.floor((Date.now() / 1000) % quotes.length)];
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, EPD_W, EPD_H);
      drawRoundedRect(34, 34, 892, 472, 16, "#ffffff", "#111111", 4);
      ctx.fillStyle = "#111111";
      ctx.font = "bold 40px Georgia, serif";
      wrapLines(`“${pick[0]}”`, 780).forEach((ln, idx) => ctx.fillText(ln, 84, 160 + idx * 56));
      ctx.fillStyle = "#555555";
      ctx.font = "italic 28px Georgia, serif";
      ctx.fillText(`— ${pick[1]}`, 84, 430);
    }
  }

  function renderPhotoCanvas() {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, EPD_W, EPD_H);
    const caption = document.getElementById("inpPhotoCaption").value.trim();
    const targetH = caption ? EPD_H - 68 : EPD_H;

    if (state.uploadedImage) {
      const img = state.uploadedImage;
      const fit = document.getElementById("selPhotoFit").value;
      const bright = Number(document.getElementById("rngBrightness").value) || 0;
      const contrast = Number(document.getElementById("rngContrast").value) || 0;

      const scale = fit === "contain"
        ? Math.min(EPD_W / img.width, targetH / img.height)
        : Math.max(EPD_W / img.width, targetH / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      const dx = (EPD_W - dw) / 2;
      const dy = (targetH - dh) / 2;

      ctx.save();
      ctx.filter = `grayscale(100%) brightness(${100 + bright}%) contrast(${100 + contrast}%)`;
      ctx.drawImage(img, dx, dy, dw, dh);
      ctx.restore();
    } else if (state.activeArtPreset) {
      renderGenerativeArt(state.activeArtPreset);
    } else {
      renderGenerativeArt("lcars");
    }

    if (caption) {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, EPD_H - 68, EPD_W, 68);
      ctx.fillStyle = "#111111";
      ctx.fillRect(0, EPD_H - 68, EPD_W, 3);
      ctx.font = "bold 28px system-ui, sans-serif";
      ctx.fillText(caption, 28, EPD_H - 22);
    }
  }

  function renderCurrentTab() {
    if (state.activeTab === "widgets") renderWidgetPreview();
    else if (state.activeTab === "note") renderNotePoster();
    else if (state.activeTab === "photo") renderPhotoCanvas();
  }

  // --- Sketchpad ---

  function pushSketchHistory() {
    state.sketchHistory.push(ctx.getImageData(0, 0, EPD_W, EPD_H));
    if (state.sketchHistory.length > 20) state.sketchHistory.shift();
  }

  function clearSketchPaper() {
    pushSketchHistory();
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, EPD_W, EPD_H);
  }

  function canvasCoords(evt) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((evt.clientX - rect.left) / rect.width) * EPD_W,
      y: ((evt.clientY - rect.top) / rect.height) * EPD_H,
    };
  }

  function shadeColor() {
    if (state.sketchTool === "eraser") return "#ffffff";
    const v = Number(document.getElementById("selInkShade").value || 0);
    return `rgb(${v},${v},${v})`;
  }

  canvas.addEventListener("pointerdown", (evt) => {
    if (state.activeTab !== "sketch") return;
    canvas.setPointerCapture(evt.pointerId);
    const pt = canvasCoords(evt);
    pushSketchHistory();
    state.drawing = true;
    state.startX = pt.x;
    state.startY = pt.y;
    if (state.sketchTool === "rect" || state.sketchTool === "line") {
      state.snapshotBeforeShape = ctx.getImageData(0, 0, EPD_W, EPD_H);
    } else {
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = shadeColor();
      ctx.lineWidth = Number(document.getElementById("rngBrush").value) || 8;
      ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
      ctx.stroke();
    }
  });

  canvas.addEventListener("pointermove", (evt) => {
    if (!state.drawing || state.activeTab !== "sketch") return;
    const pt = canvasCoords(evt);
    const size = Number(document.getElementById("rngBrush").value) || 8;
    if (state.sketchTool === "rect" || state.sketchTool === "line") {
      if (state.snapshotBeforeShape) ctx.putImageData(state.snapshotBeforeShape, 0, 0);
      ctx.strokeStyle = shadeColor();
      ctx.lineWidth = size;
      if (state.sketchTool === "rect") {
        ctx.strokeRect(state.startX, state.startY, pt.x - state.startX, pt.y - state.startY);
      } else {
        ctx.beginPath();
        ctx.moveTo(state.startX, state.startY);
        ctx.lineTo(pt.x, pt.y);
        ctx.stroke();
      }
    } else {
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
    }
  });

  canvas.addEventListener("pointerup", () => {
    state.drawing = false;
    state.snapshotBeforeShape = null;
  });

  // --- Actions ---

  async function castCanvas({ saveToGallery = false, name = null, kind = null } = {}) {
    try {
      setStatus("Encoding & casting 960×540 frame to e-paper…");
      const { frameBase64, pngDataUrl } = quantizeCanvasToPreviewAndEpd4();
      const clear = document.getElementById("chkFullClear").checked;
      const defaultName =
        state.activeTab === "note"
          ? document.getElementById("inpNoteHeadline").value.trim() || "Poster"
          : state.activeTab === "sketch"
            ? "Sketch"
            : state.activeTab === "photo"
              ? document.getElementById("inpPhotoCaption").value.trim() || "Photo Art"
              : "Live Board";

      const res = await fetchJson("/api/cast/frame", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          frameBase64,
          pngDataUrl,
          name: name || defaultName,
          kind: kind || state.activeTab,
          saveToGallery,
          clear,
        }),
      });
      setStatus(`Cast ${Math.round(res.cast.bytes / 1024)} KB to ${res.cast.host} in ${(res.cast.durationMs / 1000).toFixed(2)}s!`);
      await refreshState();
    } catch (err) {
      setStatus(`Cast failed: ${err.message}`);
    }
  }

  async function saveSceneOnly() {
    try {
      const label = window.prompt("Name for this saved screen scene:", "House Scene");
      if (!label) return;
      const { frameBase64, pngDataUrl } = quantizeCanvasToPreviewAndEpd4();
      await fetchJson("/api/scenes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: label,
          kind: state.activeTab,
          frameBase64,
          pngDataUrl,
        }),
      });
      setStatus(`Saved "${label}" to Gallery.`);
      await refreshState();
    } catch (err) {
      setStatus(`Save failed: ${err.message}`);
    }
  }

  function renderGallery() {
    const grid = document.getElementById("sceneGrid");
    const scenes = state.scenes || [];
    if (!scenes.length) {
      grid.innerHTML = `<div class="scene-meta">No saved scenes yet — create a poster, photo, or sketch above and click <b>Save Scene</b>!</div>`;
    } else {
      grid.innerHTML = scenes
        .map((sc) => {
          const thumbUrl = sc.hasPreview ? apiUrl(`/api/scenes/${encodeURIComponent(sc.id)}/preview.png`) : "";
          const imgTag = thumbUrl ? `<img class="scene-thumb" src="${esc(thumbUrl)}" alt="${esc(sc.name)}" />` : "";
          return `
            <article class="scene-card">
              ${imgTag}
              <div class="scene-title">${esc(sc.name)}</div>
              <div class="scene-meta">${esc(sc.kind)} · ${esc(new Date(sc.createdAt).toLocaleString())}</div>
              <div class="scene-actions">
                <button type="button" class="pc-btn pc-btn-primary btn-cast-sc" data-id="${esc(sc.id)}">Cast</button>
                <button type="button" class="pc-btn btn-add-pl" data-id="${esc(sc.id)}">+ Playlist</button>
                <button type="button" class="pc-btn btn-del-sc" data-id="${esc(sc.id)}">Delete</button>
              </div>
            </article>
          `;
        })
        .join("");
    }

    const pl = (state.config && state.config.playlist) || { items: [] };
    const byId = new Map(scenes.map((s) => [s.id, s]));
    const chips = document.getElementById("playlistChips");
    if (!pl.items || !pl.items.length) {
      chips.innerHTML = `<span class="scene-meta">Playlist is empty. Click <b>+ Playlist</b> on any saved scene below.</span>`;
    } else {
      chips.innerHTML = pl.items
        .map((id, idx) => {
          const sc = byId.get(id);
          const lbl = sc ? sc.name : id;
          return `<span class="pl-chip">#${idx + 1} ${esc(lbl)} <button type="button" class="btn-rm-pl" data-idx="${idx}" aria-label="Remove from playlist">×</button></span>`;
        })
        .join("");
    }
  }

  async function refreshState() {
    try {
      const data = await fetchJson("/api/state");
      state.config = data.config;
      state.device = data.device;
      state.telemetry = data.telemetry;
      state.scenes = data.scenes || [];

      const pill = document.getElementById("devicePill");
      if (data.device && data.device.online) {
        pill.textContent = `${data.device.resolvedHost || data.config.epaperHost} · Online (${data.device.rssi} dBm) · v${data.device.version}`;
      } else {
        pill.textContent = `${data.config.epaperHost} · Offline`;
      }

      const wc = data.config.widgetConfig || {};
      const pl = data.config.playlist || {};
      document.getElementById("selPreset").value = wc.preset || "split-board";
      document.getElementById("selWidgetRefresh").value = String(wc.refreshSec || 120);
      document.getElementById("chkAutoPrintTakeover").checked = wc.autoPrintTakeover !== false;
      document.getElementById("inpWidgetNoteTitle").value = wc.noteTitle || "";
      document.getElementById("inpWidgetNoteBody").value = wc.noteBody || "";
      document.getElementById("chkPlaylistEnabled").checked = Boolean(pl.enabled);
      document.getElementById("selPlaylistInterval").value = String(pl.intervalSec || 300);
      document.getElementById("chkPlaylistPrintTakeover").checked = pl.autoPrintTakeover !== false;
      document.getElementById("inpDeviceHost").value = data.config.epaperHost || "pocket-epaper.local";

      renderGallery();
      if (state.activeTab === "widgets") renderWidgetPreview();
    } catch (err) {
      document.getElementById("devicePill").textContent = `Status error: ${err.message}`;
    }
  }

  // --- Wire UI Events ---

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      state.activeTab = tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab}`));
      canvas.classList.toggle("sketch-active", tab === "sketch");
      if (tab === "sketch" && !state.sketchHistory.length) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, EPD_W, EPD_H);
      } else {
        renderCurrentTab();
      }
    });
  });

  document.getElementById("btnQuickCast").addEventListener("click", () => castCanvas());
  document.getElementById("btnSaveScene").addEventListener("click", saveSceneOnly);
  document.getElementById("btnBuiltinDash").addEventListener("click", async () => {
    try {
      await fetchJson("/api/cast/dashboard", { method: "POST" });
      setStatus("Switched screen back to built-in standalone dashboard.");
      await refreshState();
    } catch (err) {
      setStatus(`Failed: ${err.message}`);
    }
  });

  ["selPreset", "inpWidgetNoteTitle", "inpWidgetNoteBody"].forEach((id) => {
    document.getElementById(id).addEventListener("input", renderWidgetPreview);
  });
  document.getElementById("btnPreviewWidget").addEventListener("click", async () => {
    const t = await fetchJson("/api/telemetry");
    state.telemetry = t.telemetry;
    renderWidgetPreview();
    setStatus("Preview refreshed with live cluster & 3D printer data.");
  });
  document.getElementById("btnCastWidgetAuto").addEventListener("click", async () => {
    try {
      setStatus("Rendering & enabling Live House Board…");
      const res = await fetchJson("/api/cast/widget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          preset: document.getElementById("selPreset").value,
          refreshSec: Number(document.getElementById("selWidgetRefresh").value),
          autoPrintTakeover: document.getElementById("chkAutoPrintTakeover").checked,
          noteTitle: document.getElementById("inpWidgetNoteTitle").value.trim(),
          noteBody: document.getElementById("inpWidgetNoteBody").value.trim(),
          enableAuto: true,
        }),
      });
      state.telemetry = res.telemetry;
      renderWidgetPreview();
      setStatus(`Live House Board cast to ${res.cast.host} in ${(res.cast.durationMs / 1000).toFixed(2)}s (auto-update ON)!`);
    } catch (err) {
      setStatus(`Widget cast failed: ${err.message}`);
    }
  });

  ["selNoteStyle", "rngNoteSize", "inpNoteHeadline", "inpNoteFooter", "txtNoteBody"].forEach((id) => {
    document.getElementById(id).addEventListener("input", () => {
      document.getElementById("lblNoteSize").textContent = document.getElementById("rngNoteSize").value;
      renderNotePoster();
    });
  });
  document.querySelectorAll(".note-tpl").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("inpNoteHeadline").value = btn.dataset.title || "";
      document.getElementById("txtNoteBody").value = btn.dataset.body || "";
      document.getElementById("selNoteStyle").value = btn.dataset.noteTheme || "bold";
      renderNotePoster();
    });
  });
  document.getElementById("btnCastNote").addEventListener("click", () => castCanvas());

  document.getElementById("inpPhotoFile").addEventListener("change", (evt) => {
    const file = evt.target.files && evt.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        state.uploadedImage = img;
        state.activeArtPreset = null;
        if (document.getElementById("selDither").value === "gray16") {
          document.getElementById("selDither").value = "floyd";
        }
        renderPhotoCanvas();
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
  ["selPhotoFit", "rngBrightness", "rngContrast", "inpPhotoCaption"].forEach((id) => {
    document.getElementById(id).addEventListener("input", () => {
      document.getElementById("lblBrightness").textContent = document.getElementById("rngBrightness").value;
      document.getElementById("lblContrast").textContent = document.getElementById("rngContrast").value;
      renderPhotoCanvas();
    });
  });
  document.querySelectorAll(".art-preset").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.uploadedImage = null;
      state.activeArtPreset = btn.dataset.art;
      renderPhotoCanvas();
    });
  });
  document.getElementById("btnCastPhoto").addEventListener("click", () => castCanvas());

  document.querySelectorAll(".sketch-tool").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.sketchTool = btn.dataset.tool;
      document.querySelectorAll(".sketch-tool").forEach((b) => b.classList.toggle("active", b === btn));
    });
  });
  document.getElementById("rngBrush").addEventListener("input", () => {
    document.getElementById("lblBrush").textContent = document.getElementById("rngBrush").value;
  });
  document.getElementById("btnSketchUndo").addEventListener("click", () => {
    const prev = state.sketchHistory.pop();
    if (prev) ctx.putImageData(prev, 0, 0);
  });
  document.getElementById("btnSketchClear").addEventListener("click", clearSketchPaper);
  document.getElementById("btnStampCenter").addEventListener("click", () => {
    const txt = document.getElementById("inpStampText").value.trim();
    if (!txt) return;
    pushSketchHistory();
    ctx.fillStyle = shadeColor();
    ctx.font = "bold 46px system-ui, sans-serif";
    const w = ctx.measureText(txt).width;
    ctx.fillText(txt, Math.max(24, (EPD_W - w) / 2), EPD_H / 2);
  });
  document.getElementById("btnCastSketch").addEventListener("click", () => castCanvas());

  document.getElementById("sceneGrid").addEventListener("click", async (evt) => {
    const castBtn = evt.target.closest(".btn-cast-sc");
    const addBtn = evt.target.closest(".btn-add-pl");
    const delBtn = evt.target.closest(".btn-del-sc");
    if (castBtn) {
      try {
        setStatus("Casting saved scene…");
        const res = await fetchJson(`/api/scenes/${encodeURIComponent(castBtn.dataset.id)}/cast`, { method: "POST" });
        setStatus(`Cast "${res.scene.name}" in ${(res.cast.durationMs / 1000).toFixed(2)}s!`);
      } catch (err) {
        setStatus(`Failed: ${err.message}`);
      }
    } else if (addBtn) {
      const pl = (state.config && state.config.playlist) || { items: [] };
      const items = [...(pl.items || []), addBtn.dataset.id];
      await fetchJson("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ playlist: { ...pl, items } }),
      });
      await refreshState();
    } else if (delBtn) {
      await fetchJson(`/api/scenes/${encodeURIComponent(delBtn.dataset.id)}`, { method: "DELETE" });
      await refreshState();
    }
  });

  document.getElementById("playlistChips").addEventListener("click", async (evt) => {
    const rmBtn = evt.target.closest(".btn-rm-pl");
    if (!rmBtn) return;
    const idx = Number(rmBtn.dataset.idx);
    const pl = (state.config && state.config.playlist) || { items: [] };
    const items = (pl.items || []).filter((_, i) => i !== idx);
    await fetchJson("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ playlist: { ...pl, items } }),
    });
    await refreshState();
  });

  document.getElementById("btnSavePlaylist").addEventListener("click", async () => {
    try {
      const enabled = document.getElementById("chkPlaylistEnabled").checked;
      const pl = (state.config && state.config.playlist) || { items: [] };
      await fetchJson("/api/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          epaperHost: document.getElementById("inpDeviceHost").value.trim() || "pocket-epaper.local",
          activeMode: enabled ? "playlist" : "manual",
          playlist: {
            ...pl,
            enabled,
            intervalSec: Number(document.getElementById("selPlaylistInterval").value) || 300,
            autoPrintTakeover: document.getElementById("chkPlaylistPrintTakeover").checked,
          },
        }),
      });
      setStatus(enabled ? "Auto-rotating playlist enabled!" : "Saved device & playlist settings.");
      await refreshState();
    } catch (err) {
      setStatus(`Save failed: ${err.message}`);
    }
  });

  refreshState();
  renderWidgetPreview();
})();
