/**
 * Hybrid live MeteoSwiss + ÖV sun-escape scoring & routing algorithm (client-side).
 */

import {
  applyFogSimulation,
  buildMeteoSwissLink,
  estimateFogCeiling,
  evaluateArrivalForecast,
  fetchElevation,
  fetchIconChForecastBatch,
  fetchLiveStations,
  findOriginClearingTime,
  getNextDayDepartureInfo,
  getSolarStatus,
  lookupMeteoSwissLinkForCoords,
} from "./meteoswiss.js";
import { CURATED_SPOTS } from "./spots.js";
import {
  buildSbbAppLink,
  buildSbbLink,
  distKm,
  isForeignOrAllCapsStop,
  planTransitNow,
  reverseGeocode,
} from "./transit_router.js";

function compactStations(stations) {
  const out = [];
  for (const s of stations) {
    if (s.sun_min === null || s.sun_min === undefined) {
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

export function estimateOriginWeather(lat, lon, stations, originElevM = null) {
  const valid = stations.filter(
    (s) => s.sun_min !== null && s.sun_min !== undefined
  );
  const hasOriginElev = originElevM !== null && Number.isFinite(originElevM);
  if (!valid.length) {
    return {
      sun_min: null,
      temp_c: null,
      humidity_pct: null,
      precip_mm: 0.0,
      nearest_station: null,
      elevation_m: hasOriginElev ? Math.round(originElevM) : null,
    };
  }

  const scored = valid
    .map((s) => {
      const d = distKm([lat, lon], [s.lat, s.lon]);
      const dz = hasOriginElev
        ? Math.abs(s.elevation_m - originElevM)
        : Math.max(0.0, s.elevation_m - 600.0);
      return { score: d + dz / 80.0, d, dz, s };
    })
    .sort((a, b) => a.score - b.score);

  let nearby;
  if (hasOriginElev) {
    nearby = scored
      .filter((item) => item.d <= 35.0 && item.dz <= 250.0)
      .slice(0, 3);
    if (!nearby.length) {
      nearby = scored.filter((item) => item.d <= 35.0).slice(0, 3);
    }
  } else {
    nearby = scored.filter((item) => item.d <= 30.0).slice(0, 3);
  }
  if (!nearby.length) nearby = scored.slice(0, 2);

  function wavg(field) {
    let num = 0.0;
    let den = 0.0;
    for (const item of nearby) {
      const val = item.s[field];
      if (val === null || val === undefined) continue;
      const w =
        (1.0 / Math.max(1.0, item.d ** 1.5)) * Math.exp(-item.dz / 120.0);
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
    elevation_m: hasOriginElev ? Math.round(originElevM) : null,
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
    meteoswiss_path: spot.meteoswiss_path || null,
    ticket_type: spot.ticket_type,
    ticket_label: spot.ticket_label,
    hike_min: spot.hike_min || 0,
    hike_ascent_m: spot.hike_ascent_m || 0,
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
const MIN_ESCAPE_KM = 0.8;

const ZURICH_MONTH_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Zurich",
  month: "numeric",
});

export function isSpotSeasonallyClosed(spot, refDate = new Date()) {
  if (!spot || !Array.isArray(spot.closed_months) || !spot.closed_months.length) {
    return false;
  }
  let month = 0;
  for (const p of ZURICH_MONTH_FMT.formatToParts(refDate)) {
    if (p.type === "month") {
      month = Number(p.value);
      break;
    }
  }
  return spot.closed_months.includes(month);
}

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
  const refDate = new Date(nowEpoch * 1000);

  const candidates = [];
  for (const spot of CURATED_SPOTS) {
    if (isSpotSeasonallyClosed(spot, refDate)) continue;
    const rawDistKm = distKm([originLat, originLon], [spot.lat, spot.lon]);
    if (rawDistKm < MIN_ESCAPE_KM) continue;
    const scored = scoreCuratedSpot(spot, stationsByAbbr, validStations, fogCeiling);
    if (scored) {
      const straightKm = Math.round(rawDistKm * 10) / 10;
      scored.straight_km = straightKm;

      const rawFc = curatedForecastById ? curatedForecastById.get(spot.id) : null;
      const estTravelSec = Math.max(
        1500,
        Math.min(12600, Math.round((straightKm / 40.0) * 3600 + 900))
      );
      const spotSunset = rawFc
        ? getSolarStatus(spot.lat, spot.lon, refDate).sunset_epoch
        : null;
      const preFc = rawFc
        ? evaluateArrivalForecast(rawFc, nowEpoch + estTravelSec, {
            sunsetEpochSec: spotSunset,
          })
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
    const smnDistKm = distKm([originLat, originLon], [s.lat, s.lon]);
    if (smnDistKm < MIN_ESCAPE_KM) {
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
      meteoswiss_path: null,
      ticket_type: "ga",
      ticket_label: "Standard ÖV / GA",
      hike_min: 0,
      hike_ascent_m: 0,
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
      straight_km: Math.round(smnDistKm * 10) / 10,
    });
  }

  return candidates;
}

function buildForecastCandidates(
  originLat,
  originLon,
  curatedForecastById,
  refEpoch
) {
  const refDate = new Date(refEpoch * 1000);
  const candidates = [];
  for (const spot of CURATED_SPOTS) {
    if (isSpotSeasonallyClosed(spot, refDate)) continue;
    const rawFc = curatedForecastById ? curatedForecastById.get(spot.id) : null;
    if (!rawFc) continue;

    const rawDistKm = distKm([originLat, originLon], [spot.lat, spot.lon]);
    if (rawDistKm < MIN_ESCAPE_KM) continue;

    const straightKm = Math.round(rawDistKm * 10) / 10;
    const estTravelSec = Math.max(
      1500,
      Math.min(12600, Math.round((straightKm / 40.0) * 3600 + 900))
    );
    const spotSunset = getSolarStatus(spot.lat, spot.lon, refDate).sunset_epoch;
    const preFc = evaluateArrivalForecast(rawFc, refEpoch + estTravelSec, {
      sunsetEpochSec: spotSunset,
    });
    if (!preFc) continue;

    const sun10 = Math.round(((preFc.sun_min_h / 60) * 10) * 10) / 10;
    candidates.push({
      id: spot.id,
      name: spot.name,
      canton: spot.canton,
      region: spot.region,
      elevation_m: Math.round(spot.elevation_m),
      lat: spot.lat,
      lon: spot.lon,
      sbb_station: spot.sbb_station,
      meteoswiss_path: spot.meteoswiss_path || null,
      ticket_type: spot.ticket_type,
      ticket_label: spot.ticket_label,
      hike_min: spot.hike_min || 0,
      hike_ascent_m: spot.hike_ascent_m || 0,
      vibe: spot.vibe,
      sun_min: sun10,
      effective_sun: sun10,
      pool_sun: sun10,
      temp_c: preFc.temp_c,
      humidity_pct: null,
      precip_mm: preFc.precip_mm,
      weather_source: "icon_ch_forecast",
      weather_source_label: "ICON-CH Prognose",
      is_dynamic_smn: false,
      is_forecast_clearing: false,
      is_forecast_only: true,
      pre_arrival_forecast: preFc,
      straight_km: straightKm,
    });
  }
  return candidates;
}

function buildForecastMapStations(curatedForecastById, mapEpoch) {
  const mapDate = new Date(mapEpoch * 1000);
  const out = [];
  for (const spot of CURATED_SPOTS) {
    const rawFc = curatedForecastById ? curatedForecastById.get(spot.id) : null;
    if (!rawFc) continue;
    const spotSunset = getSolarStatus(spot.lat, spot.lon, mapDate).sunset_epoch;
    const fc = evaluateArrivalForecast(rawFc, mapEpoch, {
      sunsetEpochSec: spotSunset,
    });
    if (!fc) continue;
    const sun10 = Math.round(((fc.sun_min_h / 60) * 10) * 10) / 10;
    out.push({
      abbr: spot.id,
      name: spot.name,
      canton: spot.canton,
      elevation_m: Math.round(spot.elevation_m),
      lat: Math.round(spot.lat * 1e5) / 1e5,
      lon: Math.round(spot.lon * 1e5) / 1e5,
      sun_min: sun10,
      sun_pct: fc.sun_pct,
      temp_c: fc.temp_c,
      humidity_pct: null,
      precip_mm: fc.precip_mm,
      obs_local: "",
      is_forecast: true,
    });
  }
  return out;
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

const MIN_DAYLIGHT_BEFORE_SUNSET_SEC = 30 * 60;

async function routeCandidate(
  cand,
  originLat,
  originLon,
  originStation,
  originLabel,
  refEpoch,
  departureEpoch = null
) {
  let targetLat = cand.lat;
  let targetLon = cand.lon;
  let sbbDest = cand.sbb_station;

  if (cand.is_dynamic_smn) {
    const nearest = await reverseGeocode(targetLat, targetLon);
    const distM = nearest.distance_m;
    if (distM === null || distM === undefined || distM > 1500) return null;
    const stopElevM = await fetchElevation(nearest.lat, nearest.lon);
    if (stopElevM !== null) {
      if (Math.abs(cand.elevation_m - stopElevM) > 120) return null;
    } else if (distM > 800) {
      return null;
    }
    sbbDest = nearest.station_name;
    targetLat = nearest.lat;
    targetLon = nearest.lon;
  }

  const [rawItin, meteoswissUrl] = await Promise.all([
    planTransitNow(originLat, originLon, targetLat, targetLon, {
      sbbDestName: sbbDest,
      frStationName: originStation,
      maxWalkS: 2400,
      departureEpoch,
      allowOpendataFallback: !(cand.hike_min > 0),
    }),
    cand.is_dynamic_smn
      ? lookupMeteoSwissLinkForCoords(cand.lat, cand.lon).catch(() =>
          buildMeteoSwissLink(null)
        )
      : Promise.resolve(buildMeteoSwissLink(cand.meteoswiss_path)),
  ]);
  if (!rawItin) return null;

  const itin = sanitizeItineraryLabels(rawItin, originLabel, cand.name);

  if (
    itin.first_transit &&
    isForeignOrAllCapsStop(itin.first_transit.from, itin.first_transit.from_stop_id)
  ) {
    const ft = itin.first_transit;
    const rawFrom = ft.from;
    let canonicalFrom = null;
    const originIsStation =
      originStation &&
      !/^-?\d+(?:\.\d+)?\s*,/.test(originStation) &&
      !isForeignOrAllCapsStop(originStation);
    if (
      originIsStation &&
      ft.from_lat != null &&
      ft.from_lon != null &&
      distKm([originLat, originLon], [ft.from_lat, ft.from_lon]) <= 0.45
    ) {
      canonicalFrom = originStation;
    } else if (ft.from_lat != null && ft.from_lon != null) {
      const revFt = await reverseGeocode(ft.from_lat, ft.from_lon);
      if (
        revFt &&
        revFt.station_name &&
        revFt.distance_m !== null &&
        revFt.distance_m <= 500
      ) {
        canonicalFrom = revFt.station_name;
      }
    }
    if (canonicalFrom) {
      ft.from = canonicalFrom;
      const firstTransitLeg = (itin.legs || []).find((l) => l.mode !== "WALK");
      if (firstTransitLeg && firstTransitLeg.from === rawFrom) {
        firstTransitLeg.from = canonicalFrom;
      }
    }
  }

  const endEp = itin.end_epoch || refEpoch + itin.duration_s;
  const minutesFromNow = Math.max(1, Math.round((endEp - refEpoch) / 60.0));
  const waitMin = Math.max(
    0,
    Math.round(((itin.start_epoch || refEpoch) - refEpoch) / 60.0)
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
    meteoswiss_url: meteoswissUrl,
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
  refEpoch,
  maxMinutesFromNow = null,
  departureEpoch = null,
  maxArrivalEpoch = null,
  {
    enforceDestSunset = false,
    minDaylightSec = MIN_DAYLIGHT_BEFORE_SUNSET_SEC,
    stats = null,
  } = {}
) {
  if (!pool.length) return [];
  const raw = await runWithConcurrency(pool, 3, (cand) =>
    routeCandidate(
      cand,
      originLat,
      originLon,
      originStation,
      originLabel,
      refEpoch,
      departureEpoch
    )
  );
  const refDate = new Date(refEpoch * 1000);
  const results = raw.filter((res) => {
    if (!res) return false;
    if (
      maxMinutesFromNow !== null &&
      res.minutes_from_now > maxMinutesFromNow
    ) {
      return false;
    }
    const endEp = res.itinerary && res.itinerary.end_epoch;
    if (maxArrivalEpoch !== null && endEp && endEp > maxArrivalEpoch) {
      return false;
    }
    if (enforceDestSunset && endEp) {
      const destSunset = getSolarStatus(res.lat, res.lon, refDate).sunset_epoch;
      if (destSunset && endEp > destSunset - minDaylightSec) {
        if (stats) stats.sunsetRejected += 1;
        return false;
      }
    }
    return true;
  });
  results.sort(
    (a, b) => a.rank_score - b.rank_score || a.minutes_from_now - b.minutes_from_now
  );
  return results;
}

export function applyArrivalForecastAdjustment(cand, fc) {
  if (cand.is_forecast_only) {
    if (!fc) {
      return { ...cand, arrival_forecast: null, drop_clearing: false };
    }
    const exactSun10 = Math.round(((fc.sun_min_h / 60) * 10) * 10) / 10;
    const transfers = (cand.itinerary && cand.itinerary.transfers) || 0;
    const baseScore = cand.minutes_from_now - exactSun10 * 1.2 + transfers * 3.0;
    let penalty = 0;
    let label = "Sunnig prognostiziert";
    if (fc.trend === "fading") {
      penalty = fc.precip_mm >= 0.3 ? 75 : 45;
      label = "Eher bewölkt bi Akunft";
    } else if (fc.trend === "partly") {
      penalty = 10;
      label = "Wechselhaft bi Akunft";
    } else if (fc.trend === "sunny" && fc.sun_min_h >= 45) {
      penalty = -5;
    }
    return {
      ...cand,
      sun_min: exactSun10,
      effective_sun: exactSun10,
      temp_c:
        fc.temp_c !== null && fc.temp_c !== undefined ? fc.temp_c : cand.temp_c,
      precip_mm: fc.precip_mm,
      rank_score: Math.round((baseScore + penalty) * 100) / 100,
      arrival_forecast: { ...fc, label },
      drop_clearing: fc.trend === "fading",
    };
  }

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
    penalty = fc.precip_mm >= 0.3 ? 240 : 180;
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

export function filterAndSortByArrivalForecast(candidates) {
  const nonDropped = candidates.filter((r) => !r.drop_clearing);
  const nonFading = nonDropped.filter(
    (r) => !(r.arrival_forecast && r.arrival_forecast.trend === "fading")
  );
  const pool = nonFading.length
    ? nonFading
    : nonDropped.length
    ? nonDropped
    : candidates;
  return [...pool].sort((a, b) => {
    const aFading =
      a.arrival_forecast && a.arrival_forecast.trend === "fading" ? 1 : 0;
    const bFading =
      b.arrival_forecast && b.arrival_forecast.trend === "fading" ? 1 : 0;
    return (
      aFading - bFading ||
      a.rank_score - b.rank_score ||
      a.minutes_from_now - b.minutes_from_now
    );
  });
}

async function attachArrivalForecasts(
  routed,
  simulateFog,
  refEpoch,
  curatedForecastById = null,
  forecastHours = 10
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
      missingIndices.map((i) => ({ lat: routed[i].lat, lon: routed[i].lon })),
      { forecastHours }
    );
    missingIndices.forEach((origIdx, k) => {
      rawByIdx[origIdx] = fetched[k] || null;
    });
  }

  const adjusted = routed.map((res, idx) => {
    const arrEp =
      (res.itinerary && res.itinerary.end_epoch) ||
      refEpoch + ((res.itinerary && res.itinerary.duration_s) || 0);
    const spotSunset = getSolarStatus(
      res.lat,
      res.lon,
      new Date(arrEp * 1000)
    ).sunset_epoch;
    const fc = evaluateArrivalForecast(rawByIdx[idx], arrEp, {
      sunsetEpochSec: spotSunset,
    });
    const adj = applyArrivalForecastAdjustment(res, fc);
    const candClearing =
      res.is_forecast_clearing || res.is_forecast_only
        ? findOriginClearingTime(
            rawByIdx[idx],
            res.is_forecast_only ? refEpoch - 1 : refEpoch
          )
        : null;
    return {
      ...adj,
      clearing_epoch: candClearing ? candClearing.epoch : null,
    };
  });

  return filterAndSortByArrivalForecast(adjusted);
}

export function isOriginClearingFaster(originClearing, bestCandidate) {
  if (!originClearing || !bestCandidate || !bestCandidate.itinerary) {
    return false;
  }
  const bestEndEpoch = bestCandidate.itinerary.end_epoch || null;
  if (!bestEndEpoch) return false;
  const effectiveSunEpoch =
    (bestCandidate.is_forecast_clearing || bestCandidate.is_forecast_only) &&
    bestCandidate.clearing_epoch
      ? Math.max(bestEndEpoch, bestCandidate.clearing_epoch)
      : bestEndEpoch;
  return originClearing.epoch <= effectiveSunEpoch;
}

export async function findSunEscape({
  lat,
  lon,
  label = "",
  forceSearch = false,
  simulateFog = false,
  nextDay = false,
  departureHour = 9,
  nowDate = null,
}) {
  const effectiveNow = nowDate ? new Date(nowDate) : new Date();
  const isNextDay = Boolean(nextDay && !simulateFog);

  if (isNextDay) {
    const nextDep = getNextDayDepartureInfo(lat, lon, departureHour, effectiveNow);
    const forecastDay = {
      date: nextDep.ymd,
      label: nextDep.label,
      is_today: nextDep.is_today,
      departure_hour: nextDep.departure_hour,
      departure_local: nextDep.departure_local,
      departure_epoch: nextDep.epoch,
    };

    const [rev, forecastBatch] = await Promise.all([
      reverseGeocode(lat, lon),
      fetchIconChForecastBatch([{ lat, lon }, ...CURATED_SPOTS], {
        forecastHours: 48,
      }),
    ]);

    const originRawFc = forecastBatch[0] || null;
    const curatedForecastById = new Map();
    for (let i = 0; i < CURATED_SPOTS.length; i++) {
      if (forecastBatch[i + 1]) {
        curatedForecastById.set(CURATED_SPOTS[i].id, forecastBatch[i + 1]);
      }
    }
    if (curatedForecastById.size === 0) {
      throw new Error("MeteoSchweiz ICON-CH Prognose isch grad nöd erreichbar.");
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

    const targetSolar = getSolarStatus(lat, lon, nextDep.date);
    const maxArrivalEpoch = targetSolar.sunset_epoch
      ? targetSolar.sunset_epoch - 25 * 60
      : null;

    const originFc = evaluateArrivalForecast(originRawFc, nextDep.epoch + 1800, {
      sunsetEpochSec: targetSolar.sunset_epoch,
    });
    const originWeather = {
      sun_min: originFc
        ? Math.round(((originFc.sun_min_h / 60) * 10) * 10) / 10
        : null,
      sun_pct: originFc ? originFc.sun_pct : null,
      temp_c: originFc ? originFc.temp_c : null,
      humidity_pct: null,
      precip_mm: originFc ? originFc.precip_mm : 0.0,
      nearest_station: null,
    };

    const forecastStations = buildForecastMapStations(
      curatedForecastById,
      nextDep.epoch + 3600
    );
    const fogCeiling = estimateFogCeiling(forecastStations);

    if (
      !forceSearch &&
      originFc &&
      originFc.sun_min_h >= 40 &&
      originFc.precip_mm < 0.1
    ) {
      return {
        status: "already_sunny",
        simulate_fog: false,
        forecast_day: forecastDay,
        obs_time_local: "",
        origin,
        origin_weather: originWeather,
        fog_ceiling: fogCeiling,
        solar: targetSolar,
        message: `Luut ICON-CH Prognose schiint d'Sunne ${
          nextDep.is_today ? "hüt" : "morn"
        } ab ${nextDep.departure_local} bi dir (${originLabel}) scho (~${
          originFc.sun_pct
        }% Sunne)! Oder willsch glich no wiiter ufe?`,
        stations: forecastStations,
      };
    }

    const refEpoch = nextDep.epoch;
    const originClearing = findOriginClearingTime(originRawFc, refEpoch, {
      maxEpochSec: maxArrivalEpoch,
    });
    const candidates = buildForecastCandidates(
      lat,
      lon,
      curatedForecastById,
      refEpoch
    );
    const MIN_OPTIONS = 4;

    const sunnyPool = candidates.filter(
      (c) => c.effective_sun >= 5.0 && c.precip_mm < 0.2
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
        refEpoch,
        maxMin,
        nextDep.epoch,
        maxArrivalEpoch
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
      if (!forceSearch && originClearing) {
        return {
          status: "clearing_soon",
          simulate_fog: false,
          forecast_day: forecastDay,
          obs_time_local: "",
          origin,
          origin_weather: originWeather,
          origin_clearing: originClearing,
          fog_ceiling: fogCeiling,
          solar: targetSolar,
          message: `Luut MeteoSchweiz ICON-CH söll's ${
            nextDep.is_today ? "hüt" : "morn"
          } bi dir (${originLabel}) scho ca. am ${originClearing.local_time} sunnig werde (~${originClearing.sun_pct}% Sunne). Blib ruhig dihei!`,
          best: null,
          alternatives: [],
          stations: forecastStations,
        };
      }
      return {
        status: "no_sun_anywhere",
        simulate_fog: false,
        forecast_day: forecastDay,
        obs_time_local: "",
        origin,
        origin_weather: originWeather,
        fog_ceiling: fogCeiling,
        solar: targetSolar,
        message: `Luut ICON-CH Prognose isch ${
          nextDep.is_today ? "hüt" : "morn"
        } ab ${
          nextDep.departure_local
        } i de ganze Schwiiz alles grau — vo Schaffhuuse bis is Tessin. Probier e spöteri Ziit obe oder mach es Fondue!`,
        stations: forecastStations,
      };
    }

    routed = await attachArrivalForecasts(
      routed,
      false,
      refEpoch,
      curatedForecastById,
      48
    );

    if (
      hadRegional &&
      !ranNational &&
      routed.filter(
        (r) => !(r.arrival_forecast && r.arrival_forecast.trend === "fading")
      ).length < MIN_OPTIONS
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
          false,
          refEpoch,
          curatedForecastById,
          48
        );
        routed = filterAndSortByArrivalForecast(routed.concat(natWithFc));
      }
    }

    const expandedNational =
      (!hadRegional || routed.every((r) => r.region === "national")) &&
      routed.length > 0;

    if (!forceSearch && isOriginClearingFaster(originClearing, routed[0])) {
      const timingPhrase =
        routed[0].itinerary &&
        routed[0].itinerary.end_epoch &&
        originClearing.epoch <= routed[0].itinerary.end_epoch
          ? `— schneller als d'Reis uf ${routed[0].name} (Akunft ${routed[0].itinerary.arr_time})`
          : `— gliich schnäll wie z'${routed[0].name}`;
      return {
        status: "clearing_soon",
        expanded_national: expandedNational,
        simulate_fog: false,
        forecast_day: forecastDay,
        obs_time_local: "",
        origin,
        origin_weather: originWeather,
        origin_clearing: originClearing,
        fog_ceiling: fogCeiling,
        solar: targetSolar,
        message: `Luut MeteoSchweiz ICON-CH söll's ${
          nextDep.is_today ? "hüt" : "morn"
        } bi dir (${originLabel}) scho ca. am ${originClearing.local_time} sunnig werde (~${originClearing.sun_pct}% Sunne) ${timingPhrase}. Blib ruhig dihei!`,
        best: routed[0],
        alternatives: routed.slice(1, 5),
        stations: forecastStations,
      };
    }

    return {
      status: "found",
      expanded_national: expandedNational,
      simulate_fog: false,
      forecast_day: forecastDay,
      obs_time_local: "",
      origin,
      origin_weather: originWeather,
      origin_clearing: originClearing,
      fog_ceiling: fogCeiling,
      solar: targetSolar,
      best: routed[0],
      alternatives: routed.slice(1, 5),
      stations: forecastStations,
    };
  }

  const solar = getSolarStatus(lat, lon, effectiveNow);
  if (!simulateFog && (solar.is_night || solar.too_close_to_sunset)) {
    const trimmedLabel = (label || "").trim();
    const revNight = trimmedLabel
      ? null
      : await reverseGeocode(lat, lon).catch(() => null);
    const originStation =
      (revNight && revNight.station_name) ||
      trimmedLabel ||
      `${lat.toFixed(4)},${lon.toFixed(4)}`;
    const originLabel =
      trimmedLabel || (revNight && revNight.name) || originStation;
    const origin = {
      label: originLabel,
      station_name: originStation,
      lat: Math.round(lat * 1e5) / 1e5,
      lon: Math.round(lon * 1e5) / 1e5,
    };

    let msg;
    if (solar.is_night && solar.next_day_is_today) {
      msg = `Es isch no Nacht! D'Sunne gaht hüt am ${
        solar.sunrise_local || "Morge"
      } uf. Lueg scho mol d'Prognose für hüt Morge aa, oder schalt de Test-Modus ii.`;
    } else if (solar.is_night) {
      msg = `Es isch Nacht, du Held! D'Sunne isch scho lang im Bett (Sunneufgang morn am ${
        solar.sunrise_local || "Morge"
      }). Lueg scho mol, wo's morn sunnig wird — oder mach der es Fondue.`;
    } else {
      msg = `Bis du dört bisch, isch d'Sunne scho wäg — sie gaht hüt scho am ${
        solar.sunset_local
      } under (no ${Math.max(
        0,
        solar.minutes_to_sunset
      )} Min). Lueg scho mol, wo's morn sunnig wird!`;
    }
    return {
      status: "night",
      simulate_fog: false,
      forecast_day: null,
      obs_time_local: "",
      origin,
      solar,
      message: msg,
      stations: [],
    };
  }

  const [rev, originElevM, rawStations] = await Promise.all([
    reverseGeocode(lat, lon),
    fetchElevation(lat, lon),
    fetchLiveStations(),
  ]);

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
  let obsTimeLocal = "";
  let bestObsTs = "";
  for (const s of stations) {
    if (s.obs_ts_utc && s.obs_ts_utc >= bestObsTs) {
      bestObsTs = s.obs_ts_utc;
      obsTimeLocal = s.obs_local || obsTimeLocal;
    }
  }
  if (!obsTimeLocal) {
    const obsTimes = stations.map((s) => s.obs_local).filter(Boolean);
    obsTimeLocal = obsTimes.length ? obsTimes[0] : "";
  }
  const compact = compactStations(stations);

  const originWeather = estimateOriginWeather(lat, lon, stations, originElevM);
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
      forecast_day: null,
      obs_time_local: obsTimeLocal,
      origin,
      origin_weather: originWeather,
      fog_ceiling: fogCeiling,
      solar,
      message: `Lueg mol usem Fänschter — bi dir (${originLabel}) schiint d'Sunne grad scho (${Math.round(originWeather.sun_min)}/10 Min)! Oder willsch glich no wiiter ufe?`,
      stations: compact,
    };
  }

  const forecastBatch = simulateFog
    ? []
    : await fetchIconChForecastBatch([{ lat, lon }, ...CURATED_SPOTS]);

  const originRawFc = !simulateFog && forecastBatch.length ? forecastBatch[0] : null;
  const curatedForecastById = new Map();
  if (!simulateFog && forecastBatch.length === CURATED_SPOTS.length + 1) {
    for (let i = 0; i < CURATED_SPOTS.length; i++) {
      if (forecastBatch[i + 1]) {
        curatedForecastById.set(CURATED_SPOTS[i].id, forecastBatch[i + 1]);
      }
    }
  }

  const nowEpoch = effectiveNow.getTime() / 1000.0;
  const originClearing = simulateFog
    ? null
    : findOriginClearingTime(originRawFc, nowEpoch, {
        maxEpochSec: solar.sunset_epoch ? solar.sunset_epoch - 20 * 60 : null,
        liveSunMin: originWeather.sun_min,
        fogDetected: Boolean(fogCeiling && fogCeiling.detected),
        solarElevationDegVal: solar.elevation_deg,
      });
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
  const sunsetStats = { sunsetRejected: 0 };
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
      maxMin,
      null,
      null,
      { enforceDestSunset: !simulateFog, stats: sunsetStats }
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
    if (!forceSearch && !simulateFog && originClearing) {
      return {
        status: "clearing_soon",
        simulate_fog: false,
        forecast_day: null,
        obs_time_local: obsTimeLocal,
        origin,
        origin_weather: originWeather,
        origin_clearing: originClearing,
        fog_ceiling: fogCeiling,
        solar,
        message: `Luut MeteoSchweiz ICON-CH söll's bi dir (${originLabel}) scho ca. am ${originClearing.local_time} sunnig werde (~${originClearing.sun_pct}% Sunne). Blib ruhig dihei!`,
        best: null,
        alternatives: [],
        stations: compact,
      };
    }
    if (!simulateFog && sunsetStats.sunsetRejected > 0) {
      return {
        status: "night",
        simulate_fog: false,
        forecast_day: null,
        obs_time_local: obsTimeLocal,
        origin,
        origin_weather: originWeather,
        fog_ceiling: fogCeiling,
        solar: { ...solar, too_close_to_sunset: true },
        message: `Für die sunnige Plätz langet's hüt leider nüm vor em Sunneundergang (ca. ${
          solar.sunset_local || "bald"
        }). Lueg scho mol, wo's morn sunnig wird!`,
        stations: compact,
      };
    }
    return {
      status: "no_sun_anywhere",
      simulate_fog: simulateFog,
      forecast_day: null,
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

  // If fewer than MIN_OPTIONS non-fading options remain, pull national sunny spots too
  if (
    hadRegional &&
    !ranNational &&
    routed.filter(
      (r) => !(r.arrival_forecast && r.arrival_forecast.trend === "fading")
    ).length < MIN_OPTIONS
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
      routed = filterAndSortByArrivalForecast(routed.concat(natWithFc));
    }
  }

  const expandedNational =
    (!hadRegional || routed.every((r) => r.region === "national")) &&
    routed.length > 0;

  if (!forceSearch && !simulateFog && isOriginClearingFaster(originClearing, routed[0])) {
    const timingPhrase =
      routed[0].itinerary &&
      routed[0].itinerary.end_epoch &&
      originClearing.epoch <= routed[0].itinerary.end_epoch
        ? `— schneller als d'Reis uf ${routed[0].name} (Akunft ${routed[0].itinerary.arr_time})`
        : `— gliich schnäll wie z'${routed[0].name}`;
    return {
      status: "clearing_soon",
      expanded_national: expandedNational,
      simulate_fog: false,
      forecast_day: null,
      obs_time_local: obsTimeLocal,
      origin,
      origin_weather: originWeather,
      origin_clearing: originClearing,
      fog_ceiling: fogCeiling,
      solar,
      message: `Luut MeteoSchweiz ICON-CH söll's bi dir (${originLabel}) scho ca. am ${originClearing.local_time} sunnig werde (~${originClearing.sun_pct}% Sunne) ${timingPhrase}. Blib ruhig dihei!`,
      best: routed[0],
      alternatives: routed.slice(1, 5),
      stations: compact,
    };
  }

  return {
    status: "found",
    expanded_national: expandedNational,
    simulate_fog: simulateFog,
    forecast_day: null,
    obs_time_local: obsTimeLocal,
    origin,
    origin_weather: originWeather,
    origin_clearing: originClearing,
    fog_ceiling: fogCeiling,
    solar,
    best: routed[0],
    alternatives: routed.slice(1, 5),
    stations: compact,
  };
}
