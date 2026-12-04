"use strict";

const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { FB_BYTES, createSolidFrame } = require("./framebuffer");

const RENDER_SCRIPT = path.join(__dirname, "render-widget.py");

function runPythonRender(payload, pythonBin = "python3") {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-render-"));
    const outEpd = path.join(tmpDir, "frame.epd4");
    const outPng = path.join(tmpDir, "frame.png");
    const child = execFile(
      pythonBin,
      [RENDER_SCRIPT],
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        try {
          if (err) {
            return reject(new Error(`render-widget.py failed: ${stderr || err.message}`));
          }
          const epd4Buf = fs.readFileSync(outEpd);
          const pngBuf = fs.existsSync(outPng) ? fs.readFileSync(outPng) : null;
          if (epd4Buf.length !== FB_BYTES) {
            return reject(new Error(`Unexpected rendered size ${epd4Buf.length}`));
          }
          resolve({ epd4Buf, pngBuf });
        } catch (readErr) {
          reject(readErr);
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      }
    );
    child.stdin.write(JSON.stringify({ ...payload, outEpd, outPng }));
    child.stdin.end();
  });
}

async function renderWidgetFrame(payload, { pythonBin = "python3" } = {}) {
  try {
    return await runPythonRender(payload, pythonBin);
  } catch {
    return {
      epd4Buf: createSolidFrame(0xff),
      pngBuf: null,
      fallback: true,
    };
  }
}

module.exports = {
  renderWidgetFrame,
};
