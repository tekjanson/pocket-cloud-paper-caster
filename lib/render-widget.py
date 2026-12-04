#!/usr/bin/env python3
"""Render live Paper Caster house widget layouts into 960x540 4-bit LilyGo-EPD47 buffers."""

from __future__ import annotations

import json
import os
import sys
import textwrap
from datetime import datetime
from PIL import Image, ImageDraw, ImageFont

EPD_W = 960
EPD_H = 540

WMO_CODES = {
    0: "Clear Sky",
    1: "Mostly Clear",
    2: "Partly Cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Rime Fog",
    51: "Light Drizzle",
    53: "Drizzle",
    55: "Heavy Drizzle",
    61: "Light Rain",
    63: "Rain",
    65: "Heavy Rain",
    71: "Light Snow",
    73: "Snow",
    75: "Heavy Snow",
    80: "Rain Showers",
    81: "Showers",
    82: "Heavy Showers",
    95: "Thunderstorm",
}


def load_font(name: str, size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    candidates = {
        "bold": [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
        ],
        "reg": [
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
            "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
        ],
        "mono": [
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        ],
        "serif": [
            "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
        ],
    }.get(name, [])
    for fp in candidates:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                pass
    return ImageFont.load_default()


def pack_epd4(img: Image.Image) -> bytes:
    """Pack 960x540 L image into 259,200 bytes (even x -> low nibble, odd x -> high nibble)."""
    gray = img.convert("L").resize((EPD_W, EPD_H)).tobytes()
    out = bytearray(EPD_W * EPD_H // 2)
    for i in range(len(out)):
        p0 = (gray[i * 2] >> 4) & 0x0F
        p1 = (gray[i * 2 + 1] >> 4) & 0x0F
        out[i] = p0 | (p1 << 4)
    return bytes(out)


def draw_header(draw: ImageDraw.ImageDraw, title: str, right_txt: str, fonts: dict):
    draw.rectangle([0, 0, EPD_W, 64], fill=12)
    draw.text((24, 17), title, font=fonts["h2"], fill=255)
    bbox = draw.textbbox((0, 0), right_txt, font=fonts["sm_b"])
    rw = bbox[2] - bbox[0]
    draw.text((EPD_W - 24 - rw, 21), right_txt, font=fonts["sm_b"], fill=235)


def draw_card(draw: ImageDraw.ImageDraw, x: int, y: int, w: int, h: int, title: str, badge: str, fonts: dict):
    draw.rounded_rectangle([x, y, x + w, y + h], radius=12, fill=255, outline=16, width=3)
    draw.rectangle([x + 3, y + 3, x + w - 3, y + 48], fill=228)
    draw.line([x, y + 48, x + w, y + 48], fill=16, width=2)
    draw.text((x + 18, y + 12), title, font=fonts["h3"], fill=16)
    if badge:
        bw = max(92, len(badge) * 12 + 24)
        draw.rounded_rectangle([x + w - bw - 12, y + 9, x + w - 12, y + 41], radius=6, fill=16)
        tb = draw.textbbox((0, 0), badge, font=fonts["xs_b"])
        tw = tb[2] - tb[0]
        draw.text((x + w - bw - 12 + (bw - tw) // 2, y + 16), badge, font=fonts["xs_b"], fill=255)


def render_split_board(draw: ImageDraw.ImageDraw, data: dict, fonts: dict):
    clock_str = data.get("clockStr") or datetime.now().strftime("%I:%M %p  ·  %a %b %d")
    weather = data.get("weather") or {}
    w_str = f"{weather['tempF']}°F {weather.get('label', '')}".strip() if weather.get("ok") else "Pocket Cloud House Display"
    draw_header(draw, "POCKET CLOUD  ·  HOUSE SCREEN", f"{clock_str}   |   {w_str}", fonts)

    p = data.get("printer") or {}
    p_state = str(p.get("gcode_state") or ("PRINTING" if p.get("isPrinting") else "OFFLINE"))
    draw_card(draw, 22, 82, 448, 336, "3D PRINTER", p_state, fonts)

    if not p.get("reachable"):
        draw.text((42, 160), "Printer telemetry offline", font=fonts["md"], fill=60)
        draw.text((42, 200), "Check CAD Studio on port 3500", font=fonts["sm"], fill=100)
    else:
        sub = str(p.get("subtask_name") or "(no active job)")[:32]
        pct = int(p.get("mc_percent") or 0)
        layer = f"Layer {p.get('layer_num', 0)} / {p.get('total_layer_num', 0)}"
        eta = f"ETA {p.get('remainingFormatted') or '--'}" if p.get("isPrinting") else f"State: {p_state}"
        draw.text((42, 146), f"Job: {sub}", font=fonts["sm_b"], fill=30)
        draw.text((42, 184), f"{pct}%", font=fonts["giant"], fill=0)
        draw.text((220, 198), layer, font=fonts["md"], fill=25)
        draw.text((220, 232), eta, font=fonts["md"], fill=25)
        draw.rounded_rectangle([42, 282, 450, 316], radius=6, fill=245, outline=16, width=3)
        fill_w = int((402 * max(0, min(100, pct))) / 100)
        if fill_w > 6:
            draw.rounded_rectangle([46, 286, 46 + fill_w, 312], radius=4, fill=24)
        nozzle = p.get("nozzle_temper", 0)
        n_tgt = p.get("nozzle_target_temper", 0)
        bed = p.get("bed_temper", 0)
        b_tgt = p.get("bed_target_temper", 0)
        draw.text((42, 338), f"Nozzle {nozzle}° / {n_tgt}°C    Bed {bed}° / {b_tgt}°C", font=fonts["sm_b"], fill=40)
        sub = p.get("subtask_name") or "Printer Telemetry"
        draw.text((42, 372), f"Printer: {sub[:32]}", font=fonts["xs"], fill=90)

    c = data.get("cluster") or {}
    h = data.get("home") or {}
    c_badge = "ONLINE" if c.get("reachable") else "LOCAL"
    draw_card(draw, 490, 82, 448, 336, "HOUSE & CLUSTER", c_badge, fonts)

    y_cur = 148
    if weather.get("ok"):
        cond = weather.get("condition", "")
        hi_lo = ""
        if weather.get("highF") is not None and weather.get("lowF") is not None:
            hi_lo = f"  (H {weather['highF']}° / L {weather['lowF']}°)"
        draw.text((510, y_cur), f"Weather: {weather['tempF']}°F  {cond}{hi_lo}", font=fonts["sm_b"], fill=20)
        y_cur += 38

    if c.get("reachable"):
        draw.text((510, y_cur), f"Host: {c.get('nodeId', 'cluster')}  ·  CPU {c.get('cpuLoadPct', 0)}% ({c.get('cores', 0)}c)", font=fonts["sm"], fill=35)
        y_cur += 36
        if c.get("memTotalGb"):
            draw.text((510, y_cur), f"Memory: {c.get('memUsedGb', 0):.1f} / {c.get('memTotalGb', 0):.1f} GB", font=fonts["sm"], fill=35)
            y_cur += 36
    else:
        draw.text((510, y_cur), "Cluster Agent standby", font=fonts["sm"], fill=70)
        y_cur += 36

    if h.get("reachable"):
        lights = f"Lights {h.get('lightsOn', 0)}/{h.get('lightsTotal', 0)}"
        locks = f"Locks {h.get('locksLocked', 0)}/{h.get('locksTotal', 0)}"
        draw.text((510, y_cur), f"Home Hub: {lights}  ·  {locks}", font=fonts["sm_b"], fill=25)
        y_cur += 36
        if h.get("powerWatts") is not None:
            draw.text((510, y_cur), f"Live Power: {h['powerWatts']} W", font=fonts["sm"], fill=35)
    else:
        draw.text((510, y_cur), "Paper Caster: pocket-epaper.local", font=fonts["sm"], fill=55)

    # Bottom Sticky Note / Banner
    note_title = str(data.get("noteTitle") or "").strip()
    note_body = str(data.get("noteBody") or "").strip()
    draw.rounded_rectangle([22, 434, 938, 518], radius=10, fill=242, outline=16, width=2)
    if note_title or note_body:
        if note_title:
            draw.rectangle([24, 436, 220, 516], fill=16)
            draw.text((38, 462), note_title[:14], font=fonts["sm_b"], fill=255)
            draw.text((238, 460), note_body[:48], font=fonts["md_b"], fill=10)
        else:
            draw.text((42, 460), note_body[:60], font=fonts["md_b"], fill=10)
    else:
        draw.text((42, 452), "Paper Caster Live Board  ·  Edit anytime at http://pocket-cloud.local:8080/paper-caster/", font=fonts["sm_b"], fill=30)
        draw.text((42, 482), "Auto-takeover active when 3D printer runs  ·  Hold IO21 (2s) for standalone mode", font=fonts["xs"], fill=80)


def render_printer_focus(draw: ImageDraw.ImageDraw, data: dict, fonts: dict):
    p = data.get("printer") or {}
    state = str(p.get("gcode_state") or "IDLE")
    draw_header(draw, "3D PRINTER  ·  LIVE PRINT MONITOR", data.get("clockStr") or "", fonts)

    sub = str(p.get("subtask_name") or "No active print job")[:46]
    pct = int(p.get("mc_percent") or 0)
    layer = f"Layer {p.get('layer_num', 0)} / {p.get('total_layer_num', 0)}"
    eta = f"ETA: {p.get('remainingFormatted') or '--'}"

    draw.rounded_rectangle([26, 86, 934, 514], radius=16, fill=255, outline=16, width=4)
    draw.rectangle([29, 89, 931, 146], fill=232)
    draw.line([26, 146, 934, 146], fill=16, width=2)
    draw.text((48, 104), f"Job: {sub}", font=fonts["h3"], fill=16)

    draw.rounded_rectangle([770, 97, 914, 138], radius=8, fill=16)
    sb = draw.textbbox((0, 0), state, font=fonts["sm_b"])
    draw.text((770 + (144 - (sb[2] - sb[0])) // 2, 107), state, font=fonts["sm_b"], fill=255)

    draw.text((54, 174), f"{pct}%", font=fonts["huge"], fill=0)
    draw.text((340, 194), layer, font=fonts["h2"], fill=20)
    draw.text((340, 244), eta if p.get("isPrinting") else f"Printer State: {state}", font=fonts["h2"], fill=40)

    draw.rounded_rectangle([54, 326, 906, 378], radius=10, fill=244, outline=16, width=4)
    fill_w = int((840 * max(0, min(100, pct))) / 100)
    if fill_w > 8:
        draw.rounded_rectangle([60, 332, 60 + fill_w, 372], radius=6, fill=20)

    nozzle = p.get("nozzle_temper", 0)
    n_tgt = p.get("nozzle_target_temper", 0)
    bed = p.get("bed_temper", 0)
    b_tgt = p.get("bed_target_temper", 0)
    draw.text((54, 412), f"Nozzle: {nozzle}°C / {n_tgt}°C      Bed: {bed}°C / {b_tgt}°C", font=fonts["md_b"], fill=25)
    draw.text((54, 460), "Paper Caster Auto-Takeover  ·  pocket-cloud.local/cad-studio/", font=fonts["sm"], fill=85)


def render_clock_weather(draw: ImageDraw.ImageDraw, data: dict, fonts: dict):
    w = data.get("weather") or {}
    p = data.get("printer") or {}
    time_big = data.get("timeBig") or datetime.now().strftime("%I:%M")
    ampm = data.get("ampm") or datetime.now().strftime("%p")
    date_long = data.get("dateLong") or datetime.now().strftime("%A, %B %d, %Y")

    draw.rectangle([0, 0, EPD_W, EPD_H], fill=255)
    draw.rounded_rectangle([24, 24, 936, 424], radius=18, fill=255, outline=16, width=4)
    draw.text((56, 48), date_long.upper(), font=fonts["h3"], fill=75)
    draw.text((52, 98), time_big, font=fonts["clock"], fill=0)
    tb = draw.textbbox((52, 98), time_big, font=fonts["clock"])
    draw.text((tb[2] + 16, 122), ampm, font=fonts["h1"], fill=55)

    draw.line([56, 294, 904, 294], fill=200, width=2)
    if w.get("ok"):
        draw.text((56, 318), f"{w['tempF']}°F", font=fonts["h1"], fill=12)
        draw.text((230, 326), f"{w.get('condition', '')}  ·  Feels {w.get('feelsF', w['tempF'])}°F", font=fonts["h3"], fill=35)
        draw.text((230, 366), f"High {w.get('highF', '--')}°F   Low {w.get('lowF', '--')}°F   Wind {w.get('windMph', '--')} mph", font=fonts["sm"], fill=80)
    else:
        draw.text((56, 336), "Pocket Cloud Home Display  ·  Weather Syncing...", font=fonts["md"], fill=70)

    # Bottom status pill
    draw.rounded_rectangle([24, 444, 936, 516], radius=12, fill=18)
    note_txt = str(data.get("noteBody") or "").strip()
    if note_txt:
        footer = f"{data.get('noteTitle', 'NOTE')}: {note_txt}" if data.get("noteTitle") else note_txt
    elif p.get("isPrinting"):
        footer = f"Printing: {p.get('subtask_name', '')[:28]} ({p.get('mc_percent', 0)}%, {p.get('remainingFormatted', '--')} left)"
    else:
        footer = f"3D Printer: {p.get('gcode_state', 'IDLE')}   ·   Paper Caster Ready"
    draw.text((46, 466), footer[:68], font=fonts["md_b"], fill=255)


def render_house_status(draw: ImageDraw.ImageDraw, data: dict, fonts: dict):
    draw_header(draw, "SMART HOME & CLUSTER BOARD", data.get("clockStr") or "", fonts)
    h = data.get("home") or {}
    c = data.get("cluster") or {}
    p = data.get("printer") or {}
    w = data.get("weather") or {}

    tiles = [
        ("WEATHER", f"{w['tempF']}°F" if w.get("ok") else "--", w.get("condition", "Unavailable") if w.get("ok") else ""),
        ("LIGHTS", f"{h.get('lightsOn', '-')}/{h.get('lightsTotal', '-')}" if h.get("reachable") else "--", "Home Hub Lights"),
        ("LOCKS", f"{h.get('locksLocked', '-')}/{h.get('locksTotal', '-')}" if h.get("reachable") else "--", "Secured Doors"),
        ("POWER", f"{h.get('powerWatts', '--')} W" if h.get("powerWatts") is not None else "--", "Live Consumption"),
        ("3D PRINTER", f"{p.get('mc_percent', 0)}%" if p.get("isPrinting") else str(p.get("gcode_state") or "IDLE"), str(p.get("subtask_name") or "")[:20]),
        ("CLUSTER", f"{c.get('cpuLoadPct', 0)}%" if c.get("reachable") else "--", str(c.get("nodeId") or "Host")),
    ]
    cols, rows = 3, 2
    tw, th = 292, 162
    for idx, (lbl, big, sub) in enumerate(tiles):
        r, col = divmod(idx, cols)
        x = 26 + col * (tw + 16)
        y = 84 + r * (th + 16)
        draw.rounded_rectangle([x, y, x + tw, y + th], radius=12, fill=255, outline=16, width=3)
        draw.rectangle([x + 3, y + 3, x + tw - 3, y + 40], fill=232)
        draw.text((x + 16, y + 10), lbl, font=fonts["sm_b"], fill=20)
        draw.text((x + 18, y + 56), str(big)[:10], font=fonts["h1"], fill=0)
        draw.text((x + 18, y + 122), str(sub)[:24], font=fonts["xs"], fill=75)

    draw.rounded_rectangle([26, 444, 934, 516], radius=10, fill=242, outline=16, width=2)
    note_txt = str(data.get("noteBody") or "").strip() or "Configure widgets & playlists at http://pocket-cloud.local:8080/paper-caster/"
    draw.text((44, 468), note_txt[:66], font=fonts["sm_b"], fill=20)


def render_sticky_note(draw: ImageDraw.ImageDraw, data: dict, fonts: dict):
    title = str(data.get("noteTitle") or "HOUSE NOTE").strip()
    body = str(data.get("noteBody") or "Push any note, drawing, photo, or live widget from Paper Caster!").strip()
    draw.rectangle([0, 0, EPD_W, EPD_H], fill=245)
    draw.rounded_rectangle([28, 28, 932, 512], radius=16, fill=255, outline=12, width=5)
    draw.rectangle([31, 31, 929, 108], fill=12)
    draw.text((54, 50), title[:34], font=fonts["h2"], fill=255)
    clk = data.get("clockStr") or ""
    if clk:
        cb = draw.textbbox((0, 0), clk, font=fonts["sm"])
        draw.text((906 - (cb[2] - cb[0]), 58), clk, font=fonts["sm"], fill=215)

    wrapped = []
    for para in body.splitlines() or [""]:
        wrapped.extend(textwrap.wrap(para, width=28) or [""])
    y = 148
    for line in wrapped[:6]:
        draw.text((56, y), line, font=fonts["h1"], fill=10)
        y += 58


def main():
    payload = json.loads(sys.stdin.read() or "{}")
    preset = str(payload.get("preset") or "split-board").lower()
    out_epd = payload.get("outEpd")
    out_png = payload.get("outPng")

    img = Image.new("L", (EPD_W, EPD_H), 255)
    draw = ImageDraw.Draw(img)

    fonts = {
        "clock": load_font("bold", 136),
        "huge": load_font("bold", 112),
        "giant": load_font("bold", 72),
        "h1": load_font("bold", 42),
        "h2": load_font("bold", 28),
        "h3": load_font("bold", 22),
        "md": load_font("reg", 22),
        "md_b": load_font("bold", 22),
        "sm": load_font("reg", 18),
        "sm_b": load_font("bold", 18),
        "xs": load_font("reg", 15),
        "xs_b": load_font("bold", 15),
    }

    if preset == "printer-focus":
        render_printer_focus(draw, payload, fonts)
    elif preset == "clock-weather":
        render_clock_weather(draw, payload, fonts)
    elif preset == "house-status":
        render_house_status(draw, payload, fonts)
    elif preset == "sticky-note":
        render_sticky_note(draw, payload, fonts)
    else:
        render_split_board(draw, payload, fonts)

    epd_bytes = pack_epd4(img)
    if out_epd:
        with open(out_epd, "wb") as f:
            f.write(epd_bytes)
    if out_png:
        img.save(out_png, format="PNG")
    if not out_epd:
        sys.stdout.buffer.write(epd_bytes)


if __name__ == "__main__":
    main()
