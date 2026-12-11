/**
 * Hybrid live MeteoSwiss + ÖV sun-escape scoring & routing algorithm (client-side).
 */

import {
  applyFogSimulation,
  estimateFogCeiling,
  evaluateArrivalForecast,
  fetchIconChForecastBatch,
  fetchLiveStations,
  getSolarStatus,
} from "./meteoswiss.js";
import { CURATED_SPOTS } from "./spots.js";
import {
  buildSbbAppLink,
  buildSbbLink,
  distKm,
  planTransitNow,
  reverseGeocode,
} from "./transit_router.js";

function compactStations(stations) {
  const out = [];
  for (const s of stations) {
    if (
      (s.sun_min === null || s.sun_min === undefined) &&
      (s.temp_c === null || s.temp_c === undefined)
    ) {
      continue;
    }
    out.push({
      abbr: s.abbr,
      name: s.name,
      canton: s.canton,
      elevation_m: Math.round(s.elevation_m),
      lat: Math.round(s.lat * 1e5) / 1e5,
      lon: Math.round(s.lon * 1e5) / 1e5,
      sun_min: s.sun_min,
      temp_c: s.temp_c,
      humidity_pct: s.humidity_pct,
      precip_mm: s.precip_mm,
      obs_local: s.obs_local || "",
    });
  }
  return out;
}

function estimateOriginWeather(lat, lon, stations) {
  const valid = stations.filter(
    (s) => s.sun_min !== null && s.sun_min !== undefined
  );
  if (!valid.length) {
    return {
      sun_min: null,
      temp_c: null,
      humidity_pct: null,
      precip_mm: 0.0,
      nearest_station: null,
    };
  }

  const scored = valid
    .map((s) => {
      const d = distKm([lat, lon], [s.lat, s.lon]);
      const elevPenalty = Math.max(0.0, s.elevation_m - 650.0) / 120.0;
      return { score: d + elevPenalty, d, s };
    })
    .sort((a, b) => a.score - b.score);

  let nearby = scored.filter((item) => item.d <= 30.0).slice(0, 3);
  if (!nearby.length) nearby = scored.slice(0, 2);

  function wavg(field) {
    let num = 0.0;
    let den = 0.0;
    for (const item of nearby) {
      const val = item.s[field];
      if (val === null || val === undefined) continue;
      const w = 1.0 / Math.max(1.0, item.d ** 1.5);
      num += w * Number(val);
      den += w;
    }
    return den > 0 ? Math.round((num / den) * 10) / 10 : null;
  }

  const nearest = nearby[0].s;
  return {
    sun_min: wavg("sun_min"),
    temp_c: wavg("temp_c"),
    humidity_pct: wavg("humidity_pct"),
    precip_mm: wavg("precip_mm") || 0.0,
    nearest_station: `${nearest.name} (${Math.round(nearest.elevation_m)}m)`,
    nearest_dist_km: Math.round(nearby[0].d * 10) / 10,
  };
}

function scoreCuratedSpot(spot, stationsByAbbr, validStations, fogCeiling) {
  const direct = spot.smn_station ? stationsByAbbr[spot.smn_station] : null;
  let sunMin;
  let tempC;
  let humidityPct;
  let precipMm;
  let source;
  let sourceLabel;

  if (direct && direct.sun_min !== null && direct.sun_min !== undefined) {
    sunMin = Number(direct.sun_min);
    tempC = direct.temp_c;
    humidityPct = direct.humidity_pct;
    precipMm = direct.precip_mm || 0.0;
    source = "live_station";
    sourceLabel = `Live-Mässig ${direct.name}`;
  } else {
    const elev = Number(spot.elevation_m);
    const ceiling = fogCeiling.detected ? fogCeiling.ceiling_m : null;
    const aboveFog = ceiling !== null && elev >= ceiling + 60.0;

    let pool = validStations;
    if (aboveFog && ceiling !== null) {
      const elevated = validStations.filter(
        (s) =>
          s.elevation_m >= ceiling - 30.0 &&
          distKm([spot.lat, spot.lon], [s.lat, s.lon]) <= 75.0
      );
      if (elevated.length) pool = elevated;
    }

    const maxRadius = aboveFog ? 75.0 : 45.0;
    let weights = [];
    for (const s of pool) {
      const d = distKm([spot.lat, spot.lon], [s.lat, s.lon]);
      if (d > maxRadius) continue;
      const dz = Math.abs(s.elevation_m - elev);
      const w = Math.exp(-d / 28.0) * Math.exp(-dz / 220.0);
      if (w > 1e-4) weights.push({ w, s });
    }

    if (!weights.length) {
      const closest = [...validStations]
        .sort(
          (a, b) =>
            distKm([spot.lat, spot.lon], [a.lat, a.lon]) -
            distKm([spot.lat, spot.lon], [b.lat, b.lon])
        )
        .slice(0, 2);
      weights = closest.map((s) => ({ w: 1.0, s }));
    }

    function interp(field) {
      let num = 0.0;
      let den = 0.0;
      for (const { w, s } of weights) {
        if (s[field] === null || s[field] === undefined) continue;
        num += w * Number(s[field]);
        den += w;
      }
      return den > 0 ? Math.round((num / den) * 10) / 10 : null;
    }

    const sunVal = interp("sun_min");
    if (sunVal === null) return null;
    sunMin = sunVal;
    tempC = interp("temp_c");
    humidityPct = interp("humidity_pct");
    precipMm = interp("precip_mm") || 0.0;
    source = aboveFog ? "interpolated_above_fog" : "interpolated";
    sourceLabel = aboveFog ? "Über em Näbel (MeteoSchweiz)" : "MeteoSchweiz-Umfeld";
  }

  return {
    id: spot.id,
    name: spot.name,
    canton: spot.canton,
    region: spot.region,
    elevation_m: Math.round(spot.elevation_m),
    lat: spot.lat,
    lon: spot.lon,
    sbb_station: spot.sbb_station,
    ticket_type: spot.ticket_type,
    ticket_label: spot.ticket_label,
    vibe: spot.vibe,
    sun_min: Math.round(sunMin * 10) / 10,
    effective_sun: Math.round(sunMin * 10) / 10,
    temp_c: tempC !== null && tempC !== undefined ? Math.round(tempC * 10) / 10 : null,
    humidity_pct:
      humidityPct !== null && humidityPct !== undefined ? Math.round(humidityPct) : null,
    precip_mm: Math.round(precipMm * 10) / 10,
    weather_source: source,
    weather_source_label: sourceLabel,
    is_dynamic_smn: false,
  };
}

const SKIP_DYNAMIC_SMN = new Set(["LEI", "BEZ", "GOE", "MUB", "PSI"]);

function buildCandidates(
  originLat,
  originLon,
  stations,
  fogCeiling,
  curatedForecastById = null,
  nowEpoch = Date.now() / 1000.0
) {
  const stationsByAbbr = Object.create(null);
  for (const s of stations) stationsByAbbr[s.abbr] = s;
  const validStations = stations.filter(
    (s) => s.sun_min !== null && s.sun_min !== undefined
  );

  const candidates = [];
  for (const spot of CURATED_SPOTS) {
    const scored = scoreCuratedSpot(spot, stationsByAbbr, validStations, fogCeiling);
    if (scored) {
      const straightKm =
        Math.round(distKm([originLat, originLon], [scored.lat, scored.lon]) * 10) / 10;
      scored.straight_km = straightKm;

      const rawFc = curatedForecastById ? curatedForecastById.get(spot.id) : null;
      const estTravelSec = Math.max(
        1500,
        Math.min(12600, Math.round((straightKm / 40.0) * 3600 + 900))
      );
      const preFc = rawFc
        ? evaluateArrivalForecast(rawFc, nowEpoch + estTravelSec)
        : null;
      const isClearing = Boolean(
        scored.effective_sun < 5.0 &&
          preFc &&
          preFc.sun_min_h >= 35 &&
          preFc.precip_mm < 0.2
      );
      scored.is_forecast_clearing = isClearing;
      scored.pre_arrival_forecast = preFc;
      scored.pool_sun = isClearing
        ? Math.max(scored.effective_sun, Math.round(((preFc.sun_min_h / 60) * 10 * 0.85) * 10) / 10)
        : scored.effective_sun;
      candidates.push(scored);
    }
  }

  for (const s of validStations) {
    if (SKIP_DYNAMIC_SMN.has(s.abbr)) {
      continue;
    }
    if (s.sun_min < 5.0 || (s.precip_mm || 0.0) >= 0.2 || s.elevation_m > 2550) {
      continue;
    }
    if (candidates.some((c) => distKm([s.lat, s.lon], [c.lat, c.lon]) < 4.0)) {
      continue;
    }
    candidates.push({
      id: `smn_${s.abbr.toLowerCase()}`,
      name: s.name,
      canton: s.canton,
      region: s.lat >= 46.75 ? "north" : "national",
      elevation_m: Math.round(s.elevation_m),
      lat: s.lat,
      lon: s.lon,
      sbb_station: s.name,
      ticket_type: "ga",
      ticket_label: "Standard ÖV / GA",
      vibe: `Live-Sunne gmässe bi de Station ${s.name} (${s.abbr}).`,
      sun_min: Math.round(Number(s.sun_min) * 10) / 10,
      effective_sun: Math.round(Number(s.sun_min) * 10) / 10,
      temp_c:
        s.temp_c !== null && s.temp_c !== undefined
          ? Math.round(Number(s.temp_c) * 10) / 10
          : null,
      humidity_pct:
        s.humidity_pct !== null && s.humidity_pct !== undefined
          ? Math.round(Number(s.humidity_pct))
          : null,
      precip_mm: Math.round(Number(s.precip_mm || 0.0) * 10) / 10,
      weather_source: "live_station",
      weather_source_label: `Live-Mässig ${s.name}`,
      is_dynamic_smn: true,
      is_forecast_clearing: false,
      pre_arrival_forecast: null,
      pool_sun: Math.round(Number(s.sun_min) * 10) / 10,
      straight_km:
        Math.round(distKm([originLat, originLon], [s.lat, s.lon]) * 10) / 10,
    });
  }

  return candidates;
}

export function sanitizeItineraryLabels(itin, originLabel, destLabel) {
  const out = { ...itin };
  out.legs = (itin.legs || []).map((leg) => {
    const l = { ...leg };
    const fr = String(l.from || "");
    const to = String(l.to || "");
    if (fr.toUpperCase() === "START" || fr.toUpperCase() === "ORIGIN") {
      l.from = originLabel;
    }
    if (to.toUpperCase() === "END" || to.toUpperCase() === "DESTINATION") {
      l.to = destLabel;
    }
    return l;
  });
  if (out.first_transit) {
    const ft = { ...out.first_transit };
    const ftFrom = String(ft.from || "").toUpperCase();
    if (ftFrom === "START" || ftFrom === "ORIGIN") {
      ft.from = originLabel;
    }
    out.first_transit = ft;
  }
  return out;
}

async function routeCandidate(
  cand,
  originLat,
  originLon,
  originStation,
  originLabel,
  nowEpoch
) {
  let targetLat = cand.lat;
  let targetLon = cand.lon;
  let sbbDest = cand.sbb_station;

  if (cand.is_dynamic_smn) {
    const nearest = await reverseGeocode(targetLat, targetLon);
    const distM = nearest.distance_m;
    if (distM === null || distM === undefined || distM > 3500) return null;
    sbbDest = nearest.station_name;
    targetLat = nearest.lat;
    targetLon = nearest.lon;
  }

  let itin = await planTransitNow(originLat, originLon, targetLat, targetLon, {
    sbbDestName: sbbDest,
    frStationName: originStation,
    maxWalkS: 2400,
  });
  if (!itin) return null;

  itin = sanitizeItineraryLabels(itin, originLabel, cand.name);

  const endEp = itin.end_epoch || nowEpoch + itin.duration_s;
  const minutesFromNow = Math.max(1, Math.round((endEp - nowEpoch) / 60.0));
  const waitMin = Math.max(
    0,
    Math.round(((itin.start_epoch || nowEpoch) - nowEpoch) / 60.0)
  );
  const rankScore =
    minutesFromNow - cand.effective_sun * 1.2 + itin.transfers * 3.0;

  const sbbFrom = (itin.first_transit && itin.first_transit.from) || originStation;
  const sbbDate = (itin.first_transit && itin.first_transit.dep_date) || itin.dep_date || "";
  const sbbTime = (itin.first_transit && itin.first_transit.dep_time) || itin.dep_time || "";

  return {
    ...cand,
    sbb_station: sbbDest,
    sbb_url: buildSbbLink(sbbFrom, sbbDest, sbbDate, sbbTime),
    sbb_app_url: buildSbbAppLink(sbbFrom, sbbDest, sbbDate, sbbTime),
    minutes_from_now: minutesFromNow,
    wait_min: waitMin,
    rank_score: Math.round(rankScore * 100) / 100,
    itinerary: itin,
  };
}

async function runWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      try {
        results[idx] = await fn(items[idx]);
      } catch {
        results[idx] = null;
      }
    }
  }

  const workers = [];
  const count = Math.min(concurrency, items.length);
  for (let i = 0; i < count; i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

async function routeBatch(
  pool,
  originLat,
  originLon,
  originStation,
  originLabel,
  nowEpoch,
  maxMinutesFromNow = null
) {
  if (!pool.length) return [];
  const raw = await runWithConcurrency(pool, 3, (cand) =>
    routeCandidate(
      cand,
      originLat,
      originLon,
      originStation,
      originLabel,
      nowEpoch
    )
  );
  const results = raw.filter((res) => {
    if (!res) return false;
    if (
      maxMinutesFromNow !== null &&
      res.minutes_from_now > maxMinutesFromNow
    ) {
      return false;
    }
    return true;
  });
  results.sort(
    (a, b) => a.rank_score - b.rank_score || a.minutes_from_now - b.minutes_from_now
  );
  return results;
}

export function applyArrivalForecastAdjustment(cand, fc) {
  if (cand.is_forecast_clearing) {
    if (!fc || fc.sun_min_h < 25 || fc.precip_mm >= 0.3) {
      return {
        ...cand,
        arrival_forecast: fc || null,
        drop_clearing: true,
      };
    }
    return {
      ...cand,
      rank_score: Math.round((cand.rank_score + 12) * 100) / 100,
      arrival_forecast: {
        ...fc,
        trend: "clearing",
        label: "Söll bis Akunft ufmache",
      },
      drop_clearing: false,
    };
  }

  if (!fc) {
    return { ...cand, arrival_forecast: null, drop_clearing: false };
  }

  let penalty = 0;
  if (fc.trend === "fading") {
    penalty = fc.precip_mm >= 0.3 ? 75 : 45;
  } else if (fc.trend === "partly") {
    penalty = 10;
  } else if (fc.trend === "sunny" && fc.sun_min_h >= 45) {
    penalty = -5;
  }

  return {
    ...cand,
    rank_score: Math.round((cand.rank_score + penalty) * 100) / 100,
    arrival_forecast: fc,
    drop_clearing: false,
  };
}

async function attachArrivalForecasts(
  routed,
  simulateFog,
  nowEpoch,
  curatedForecastById = null
) {
  if (!routed || !routed.length) return routed;

  if (simulateFog) {
    return routed.map((res) => ({
      ...res,
      arrival_forecast: {
        sun_min_h: 55,
        sun_pct: 92,
        cloud_pct: 10,
        precip_mm: 0,
        trend: "sunny",
        label: "Blibt sunnig",
      },
    }));
  }

  const rawByIdx = new Array(routed.length).fill(null);
  const missingIndices = [];
  for (let i = 0; i < routed.length; i++) {
    const r = routed[i];
    const cachedFc = curatedForecastById ? curatedForecastById.get(r.id) : null;
    if (cachedFc) {
      rawByIdx[i] = cachedFc;
    } else {
      missingIndices.push(i);
    }
  }

  if (missingIndices.length) {
    const fetched = await fetchIconChForecastBatch(
      missingIndices.map((i) => ({ lat: routed[i].lat, lon: routed[i].lon }))
    );
    missingIndices.forEach((origIdx, k) => {
      rawByIdx[origIdx] = fetched[k] || null;
    });
  }

  const adjusted = routed.map((res, idx) => {
    const arrEp =
      (res.itinerary && res.itinerary.end_epoch) ||
      nowEpoch + ((res.itinerary && res.itinerary.duration_s) || 0);
    const fc = evaluateArrivalForecast(rawByIdx[idx], arrEp);
    return applyArrivalForecastAdjustment(res, fc);
  });

  const kept = adjusted.filter((r) => !r.drop_clearing);
  const finalPool = kept.length ? kept : adjusted;

  finalPool.sort(
    (a, b) => a.rank_score - b.rank_score || a.minutes_from_now - b.minutes_from_now
  );
  return finalPool;
}

export async function findSunEscape({
  lat,
  lon,
  label = "",
  forceSearch = false,
  simulateFog = false,
}) {
  const [rev, rawStations, curatedForecasts] = await Promise.all([
    reverseGeocode(lat, lon),
    fetchLiveStations(),
    simulateFog ? Promise.resolve([]) : fetchIconChForecastBatch(CURATED_SPOTS),
  ]);

  const curatedForecastById = new Map();
  if (!simulateFog && curatedForecasts.length === CURATED_SPOTS.length) {
    for (let i = 0; i < CURATED_SPOTS.length; i++) {
      if (curatedForecasts[i]) {
        curatedForecastById.set(CURATED_SPOTS[i].id, curatedForecasts[i]);
      }
    }
  }

  const originStation =
    rev.station_name || `${lat.toFixed(4)},${lon.toFixed(4)}`;
  const originLabel = (label || "").trim() || rev.name || originStation;
  const origin = {
    label: originLabel,
    station_name: originStation,
    lat: Math.round(lat * 1e5) / 1e5,
    lon: Math.round(lon * 1e5) / 1e5,
  };

  const stations = simulateFog
    ? applyFogSimulation(rawStations, 820.0)
    : rawStations;
  const obsTimes = stations.map((s) => s.obs_local).filter(Boolean);
  const obsTimeLocal = obsTimes.length ? obsTimes.sort().pop() : "";
  const compact = compactStations(stations);

  const solar = getSolarStatus(lat, lon);
  if (!simulateFog && (solar.is_night || solar.too_close_to_sunset)) {
    const msg = solar.is_night
      ? `Es isch Nacht, du Held! D'Sunne isch scho lang im Bett (Sunneufgang morn am ${solar.sunrise_local || "Morge"}). Mach der lieber es Fondue oder schalt unde de Test-Modus ii.`
      : `Bis du dört bisch, isch d'Sunne scho wäg — sie gaht hüt scho am ${solar.sunset_local} under (no ${Math.max(0, solar.minutes_to_sunset)} Min). Morn wieder, oder probier de Test-Modus unde!`;
    return {
      status: "night",
      simulate_fog: simulateFog,
      obs_time_local: obsTimeLocal,
      origin,
      solar,
      message: msg,
      stations: compact,
    };
  }

  const originWeather = estimateOriginWeather(lat, lon, stations);
  const fogCeiling = estimateFogCeiling(stations);

  if (
    !forceSearch &&
    !simulateFog &&
    originWeather.sun_min !== null &&
    originWeather.sun_min >= 6.0 &&
    (originWeather.precip_mm || 0.0) < 0.1
  ) {
    return {
      status: "already_sunny",
      simulate_fog: simulateFog,
      obs_time_local: obsTimeLocal,
      origin,
      origin_weather: originWeather,
      fog_ceiling: fogCeiling,
      solar,
      message: `Lueg mol usem Fänschter — bi dir (${originLabel}) schiint d'Sunne grad scho (${Math.round(originWeather.sun_min)}/10 Min)! Oder willsch glich no wiiter ufe?`,
      stations: compact,
    };
  }

  const nowEpoch = Date.now() / 1000.0;
  const candidates = buildCandidates(
    lat,
    lon,
    stations,
    fogCeiling,
    curatedForecastById,
    nowEpoch
  );
  const MIN_OPTIONS = 4;

  const sunnyPool = candidates.filter(
    (c) => (c.effective_sun >= 5.0 && c.precip_mm < 0.2) || c.is_forecast_clearing
  );
  const northPool = sunnyPool
    .filter((c) => c.region === "north" || c.straight_km <= 95.0)
    .sort(
      (a, b) =>
        a.straight_km -
        a.pool_sun * 2.5 -
        (b.straight_km - b.pool_sun * 2.5)
    );

  const seenIds = new Set();
  async function tryStage(slice, maxMin) {
    const fresh = slice.filter((c) => !seenIds.has(c.id));
    fresh.forEach((c) => seenIds.add(c.id));
    if (!fresh.length) return [];
    return routeBatch(
      fresh,
      lat,
      lon,
      originStation,
      originLabel,
      nowEpoch,
      maxMin
    );
  }

  // Stage 1: Closest sunny regional spots
  let routed = await tryStage(northPool.slice(0, 10), 165);

  // Stage 1b: Additional regional spots if fewer than MIN_OPTIONS
  if (routed.length < MIN_OPTIONS && northPool.length > 10) {
    const moreRegional = await tryStage(northPool.slice(10, 18), 165);
    routed = routed.concat(moreRegional);
  }

  const hadRegional = routed.length > 0;
  let ranNational = false;

  // Stage 2: National top-up if regional results are empty or fewer than MIN_OPTIONS
  if (routed.length < MIN_OPTIONS && sunnyPool.length) {
    ranNational = true;
    const nationalPool = sunnyPool
      .filter((c) => !seenIds.has(c.id))
      .sort(
        (a, b) =>
          a.straight_km -
          a.pool_sun * 4.0 -
          (b.straight_km - b.pool_sun * 4.0)
      );
    const natRoutes = await tryStage(nationalPool.slice(0, 8), null);
    routed = routed.concat(natRoutes);
  }

  // Stage 3: Partly-sunny (>= 3/10 min) top-up if still fewer than MIN_OPTIONS
  if (routed.length < MIN_OPTIONS) {
    const partlyPool = candidates
      .filter((c) => !seenIds.has(c.id) && c.effective_sun >= 3.0 && c.precip_mm < 0.2)
      .sort((a, b) => {
        const aNorth = a.region === "north" || a.straight_km <= 95.0 ? 0 : 1;
        const bNorth = b.region === "north" || b.straight_km <= 95.0 ? 0 : 1;
        if (aNorth !== bNorth) return aNorth - bNorth;
        return (
          a.straight_km -
          a.effective_sun * 3.0 -
          (b.straight_km - b.effective_sun * 3.0)
        );
      });
    const partlyRoutes = await tryStage(partlyPool.slice(0, 6), null);
    routed = routed.concat(partlyRoutes);
  }

  if (!routed.length) {
    return {
      status: "no_sun_anywhere",
      simulate_fog: simulateFog,
      obs_time_local: obsTimeLocal,
      origin,
      origin_weather: originWeather,
      fog_ceiling: fogCeiling,
      solar,
      message:
        "Katastrophe: I de ganze Schwiiz isch grad alles grau i grau — vo Schaffhuuse bis is Tessin. Blieb dihei, koch en Tee oder mach es Fondue!",
      stations: compact,
    };
  }

  routed = await attachArrivalForecasts(
    routed,
    simulateFog,
    nowEpoch,
    curatedForecastById
  );

  // If all regional options are forecast to fade (or clearing spots were dropped below MIN_OPTIONS), pull national sunny spots too
  if (
    hadRegional &&
    !ranNational &&
    (routed.length < MIN_OPTIONS ||
      routed.every(
        (r) => r.arrival_forecast && r.arrival_forecast.trend === "fading"
      ))
  ) {
    const nationalPool = sunnyPool
      .filter((c) => !seenIds.has(c.id))
      .sort(
        (a, b) =>
          a.straight_km -
          a.pool_sun * 4.0 -
          (b.straight_km - b.pool_sun * 4.0)
      );
    const natRoutes = await tryStage(nationalPool.slice(0, 8), null);
    if (natRoutes.length) {
      const natWithFc = await attachArrivalForecasts(
        natRoutes,
        simulateFog,
        nowEpoch,
        curatedForecastById
      );
      routed = routed.concat(natWithFc).sort(
        (a, b) => a.rank_score - b.rank_score || a.minutes_from_now - b.minutes_from_now
      );
    }
  }

  const expandedNational = !hadRegional && routed.length > 0;

  return {
    status: "found",
    expanded_national: expandedNational,
    simulate_fog: simulateFog,
    obs_time_local: obsTimeLocal,
    origin,
    origin_weather: originWeather,
    fog_ceiling: fogCeiling,
    solar,
    best: routed[0],
    alternatives: routed.slice(1, 5),
    stations: compact,
  };
}
