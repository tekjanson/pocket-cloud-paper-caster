"use strict";

const EPD_WIDTH = 960;
const EPD_HEIGHT = 540;
const PIXEL_COUNT = EPD_WIDTH * EPD_HEIGHT;
const FB_BYTES = PIXEL_COUNT / 2; // 259,200 bytes (4-bit packed grayscale)

function validateFrameBuffer(buf) {
  if (!Buffer.isBuffer(buf)) {
    throw Object.assign(new Error("Frame buffer must be a Buffer"), { statusCode: 400 });
  }
  if (buf.length !== FB_BYTES) {
    throw Object.assign(
      new Error(`Expected ${FB_BYTES} bytes (${EPD_WIDTH}x${EPD_HEIGHT} 4-bit), got ${buf.length}`),
      { statusCode: 400 }
    );
  }
  return buf;
}

/**
 * Pack 518,400 8-bit grayscale bytes (0=black..255=white) into 259,200-byte LilyGo-EPD47 buffer.
 * Matches epd_draw_pixel(): even x -> low nibble, odd x -> high nibble.
 */
function packGrayscaleToEpd4(grayBytes) {
  if (!grayBytes || grayBytes.length !== PIXEL_COUNT) {
    throw Object.assign(
      new Error(`Expected ${PIXEL_COUNT} grayscale bytes, got ${grayBytes ? grayBytes.length : 0}`),
      { statusCode: 400 }
    );
  }
  const out = Buffer.allocUnsafe(FB_BYTES);
  for (let i = 0; i < FB_BYTES; i += 1) {
    const p0 = (grayBytes[i * 2] >> 4) & 0x0f;
    const p1 = (grayBytes[i * 2 + 1] >> 4) & 0x0f;
    out[i] = p0 | (p1 << 4);
  }
  return out;
}

/**
 * Unpack 259,200-byte LilyGo-EPD47 buffer into 518,400 8-bit grayscale bytes (0..255).
 */
function unpackEpd4ToGrayscale(epd4Buf) {
  validateFrameBuffer(epd4Buf);
  const out = Buffer.allocUnsafe(PIXEL_COUNT);
  for (let i = 0; i < FB_BYTES; i += 1) {
    const b = epd4Buf[i];
    out[i * 2] = (b & 0x0f) * 17;
    out[i * 2 + 1] = ((b >> 4) & 0x0f) * 17;
  }
  return out;
}

function createSolidFrame(grayByte = 0xff) {
  const nibble = (Number(grayByte) >> 4) & 0x0f;
  const packed = nibble | (nibble << 4);
  return Buffer.alloc(FB_BYTES, packed);
}

module.exports = {
  EPD_WIDTH,
  EPD_HEIGHT,
  PIXEL_COUNT,
  FB_BYTES,
  validateFrameBuffer,
  packGrayscaleToEpd4,
  unpackEpd4ToGrayscale,
  createSolidFrame,
};
