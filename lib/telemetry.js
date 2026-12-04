"use strict";

const WMO_LABELS = {
  0: "Clear Sky",
  1: "Mostly Clear",
  2: "Partly Cloudy",
  3: "Overcast",
  45: "Fog",
  48: "Fog",
  51: "Light Drizzle",
  53: "Drizzle",
  55: "Drizzle",
  61: "Light Rain",
  63: "Rain",
  65: "Heavy Rain",
  71: "Light Snow",
  73: "Snow",
  75: "Heavy Snow",
  80: "Showers",
  81: "Showers",
  82: "Heavy Showers",
  95: "Thunderstorm",
};

function formatClockParts(tz = process.env.TIMEZONE || "America/New_York") {
  const now = new Date();
  const timeBig = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  })
    .format(now)
    .replace(/\s?[AP]M$/i, "");
  const ampm = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    hour12: true,
  })
    .format(now)
    .replace(/[^APMapm]/g, "")
    .toUpperCase();
  const clockStr = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(now);
  const dateLong = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(now);
  return { clockStr, timeBig, ampm, dateLong, iso: now.toISOString() };
}

function createTelemetryCollector({
  cadStudioUrl = process.env.CAD_STUDIO_URL || "http://127.0.0.1:3500",
  clusterAgentUrl = process.env.CLUSTER_AGENT_URL || "http://127.0.0.1:8080",
  homeHubUrl = process.env.HOME_HUB_URL || "http://127.0.0.1:3100/home-hub",
  timezone = process.env.TIMEZONE || "America/New_York",
  fetchFn = null,
} = {}) {
  const doFetch = fetchFn || globalThis.fetch;
  let weatherCache = { key: "", at: 0, data: { ok: false } };

  async function safeJson(url, timeoutMs = 2500) {
    if (!url || !doFetch) return null;
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async function fetchWeather(lat = 38.9072, lon = -77.0369, label = "Local") {
    const key = `${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
    if (weatherCache.key === key && Date.now() - weatherCache.at < 10 * 60 * 1000 && weatherCache.data.ok) {
      return { ...weatherCache.data, label };
    }
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}` +
      "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m" +
      "&daily=temperature_2m_max,temperature_2m_min&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto";
    const json = await safeJson(url, 3000);
    if (!json || !json.current) {
      return weatherCache.data.ok ? { ...weatherCache.data, label } : { ok: false, label };
    }
    const cur = json.current;
    const daily = json.daily || {};
    const code = Number(cur.weather_code ?? 0);
    const data = {
      ok: true,
      label,
      tempF: Math.round(Number(cur.temperature_2m)),
      feelsF: Math.round(Number(cur.apparent_temperature ?? cur.temperature_2m)),
      windMph: Math.round(Number(cur.wind_speed_10m ?? 0)),
      code,
      condition: WMO_LABELS[code] || "Clear",
      highF: Array.isArray(daily.temperature_2m_max) && daily.temperature_2m_max.length ? Math.round(daily.temperature_2m_max[0]) : null,
      lowF: Array.isArray(daily.temperature_2m_min) && daily.temperature_2m_min.length ? Math.round(daily.temperature_2m_min[0]) : null,
    };
    weatherCache = { key, at: Date.now(), data };
    return data;
  }

  async function collect({ weatherLat = 38.9072, weatherLon = -77.0369, weatherLabel = "Local" } = {}) {
    const [pJson, cJson, hJson, weather] = await Promise.all([
      safeJson(`${cadStudioUrl.replace(/\/+$/, "")}/api/printer/status`),
      safeJson(`${clusterAgentUrl.replace(/\/+$/, "")}/api/status`),
      safeJson(`${homeHubUrl.replace(/\/+$/, "")}/api/overview`),
      fetchWeather(weatherLat, weatherLon, weatherLabel),
    ]);

    const printer = pJson && pJson.ok
      ? {
          reachable: true,
          gcode_state: pJson.gcode_state || "IDLE",
          isPrinting: Boolean(pJson.isPrinting),
          subtask_name: pJson.subtask_name || "",
          mc_percent: Number(pJson.mc_percent || 0),
          layer_num: Number(pJson.layer_num || 0),
          total_layer_num: Number(pJson.total_layer_num || 0),
          remainingFormatted: pJson.remainingFormatted || "--",
          nozzle_temper: pJson.nozzle_temper ?? 0,
          nozzle_target_temper: pJson.nozzle_target_temper ?? 0,
          bed_temper: pJson.bed_temper ?? 0,
          bed_target_temper: pJson.bed_target_temper ?? 0,
        }
      : { reachable: false, gcode_state: "OFFLINE", isPrinting: false, mc_percent: 0 };

    const totalMb = cJson && (cJson.memory ? cJson.memory.totalMB : cJson.ramMB);
    const availMb = cJson && (cJson.memory ? cJson.memory.availMB : cJson.availRamMB);
    const cluster = cJson && cJson.status === "online"
      ? {
          reachable: true,
          nodeId: cJson.nodeId || "cluster",
          cpuLoadPct: cJson.cpu ? Number(cJson.cpu.loadPct || 0) : 0,
          cores: cJson.cpu ? Number(cJson.cpu.cores || 0) : 0,
          memTotalGb: totalMb ? Number((totalMb / 1024).toFixed(1)) : null,
          memUsedGb: totalMb && availMb !== undefined ? Number(((totalMb - availMb) / 1024).toFixed(1)) : null,
        }
      : { reachable: false };

    const home = hJson
      ? {
          reachable: true,
          lightsOn: hJson.lightsOn ?? hJson.lights?.on ?? 0,
          lightsTotal: hJson.lightsTotal ?? hJson.lights?.total ?? 0,
          locksLocked: hJson.locksLocked ?? hJson.locks?.locked ?? 0,
          locksTotal: hJson.locksTotal ?? hJson.locks?.total ?? 0,
          powerWatts: hJson.powerWatts ?? hJson.power?.totalWatts ?? null,
        }
      : { reachable: false };

    return {
      ...formatClockParts(timezone),
      printer,
      cluster,
      home,
      weather,
    };
  }

  return {
    collect,
    formatClockParts,
  };
}

module.exports = {
  createTelemetryCollector,
  formatClockParts,
};
