/* Frontend logic for Muess id Sunne (SBB Lyne minimal static UI) */

import { findSunEscape } from "./sun_finder.js";
import { geocodeSuggestions } from "./transit_router.js";

const LOADING_QUIPS = [
  "Sueche s'nächste Loch im Hochnebel...",
  "Fröge MeteoSchweiz, wo's grad nöd grau isch...",
  "Luege, ob de Uetliberg oder d'Rigi über em Deckel sind...",
  "Rechne di schnällschti ÖV-Verbindig id Sunne...",
];

const NEXT_DAY_LOADING_QUIPS = [
  "Fröge s'ICON-CH Modäll vo MeteoSchweiz für d'Prognose...",
  "Sueche, wo's ab em Morge am sunnigschte wird...",
  "Rechne d'ÖV-Verbindige für d'Abfahrt...",
];

const ICONS = {
  sun: `<svg class="sun-svg" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="3" fill="currentColor" stroke="none"/><path d="M8 1.5v1.6M8 12.9v1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M1.5 8h1.6M12.9 8h1.6M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"/></svg>`,
  walk: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8.5" cy="2.6" r="1.2" fill="currentColor" stroke="none"/><path d="M6.5 6.2 8.4 5l1.7 1.6 1.9.7M8.4 5l-.8 4-2.1 4.2M7.6 9l2.4 1.6.6 2.6"/></svg>`,
  bus: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="2.5" width="10" height="9.5" rx="2"/><path d="M3 7.5h10M5.2 12v1.5M10.8 12v1.5"/></svg>`,
  tram: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M6 2h4M8 2v2"/><rect x="3.5" y="4" width="9" height="8" rx="2"/><path d="M3.5 8h9M5.5 12 4.5 14M10.5 12l1 2"/></svg>`,
  cable: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M1.5 4.5 14.5 2M8 3.3V6"/><rect x="4" y="6" width="8" height="6.5" rx="1.5"/><path d="M4 9h8"/></svg>`,
  ferry: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M3 9.5 4.5 5h7L13 9.5M2 12.5c1.5.8 3 .8 4.5 0s3-.8 4.5 0 3 .8 3 0M6.5 5V3h3v2"/></svg>`,
  station: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="2.5" width="10" height="9.5" rx="2"/><path d="M3 8h10M5.5 12 4 14M10.5 12l1.5 2"/></svg>`,
  pin: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 14s4.5-4.3 4.5-7.8a4.5 4.5 0 1 0-9 0C3.5 9.7 8 14 8 14Z"/><circle cx="8" cy="6.2" r="1.4"/></svg>`,
  external: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5H3.5v9h9v-3M9.5 2.5h4v4M13.5 2.5l-6 6"/></svg>`,
  moon: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/></svg>`,
  cloud: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M7 18h10a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7 9a4.5 4.5 0 0 0 0 9Z"/></svg>`,
  alert: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.5"/></svg>`,
};

const state = {
  view: "start",
  simulateFog: false,
  nextDay: false,
  nextDayHour: 9,
  lastOrigin: null,
  resultData: null,
  selectedCandidateId: null,
  mapExpanded: false,
  map: null,
  mapLayers: null,
  suggestions: [],
  activeSuggestionIdx: -1,
  quipTimer: null,
};

const els = {
  views: {
    start: document.getElementById("view-start"),
    loading: document.getElementById("view-loading"),
    location: document.getElementById("view-location"),
    results: document.getElementById("view-results"),
  },
  btnHeroStart: document.getElementById("btn-hero-start"),
  btnHeroGuest: document.getElementById("btn-hero-guest"),
  loadingQuip: document.getElementById("loading-quip"),
  btnCancelGps: document.getElementById("btn-cancel-gps"),
  gpsNotice: document.getElementById("gps-notice"),
  locationForm: document.getElementById("location-form"),
  locationInput: document.getElementById("location-input"),
  btnClearInput: document.getElementById("btn-clear-input"),
  dropdown: document.getElementById("geocode-dropdown"),
  btnRetryGps: document.getElementById("btn-retry-gps"),
  btnChangeLocation: document.getElementById("btn-change-location"),
  topbarOriginLabel: document.getElementById("topbar-origin-label"),
  topbarWeather: document.getElementById("topbar-weather"),
  simStrip: document.getElementById("sim-strip"),
  btnExitSim: document.getElementById("btn-exit-sim"),
  forecastStrip: document.getElementById("forecast-strip"),
  forecastStripLabel: document.getElementById("forecast-strip-label"),
  btnExitForecast: document.getElementById("btn-exit-forecast"),
  resultsContent: document.getElementById("results-content"),
  mapPanel: document.getElementById("map-panel"),
  btnToggleMap: document.getElementById("btn-toggle-map"),
  mapContainerWrap: document.getElementById("map-container-wrap"),
  mapLegendSun: document.getElementById("map-legend-sun"),
  footerMeta: document.getElementById("footer-meta"),
  btnToggleSim: document.getElementById("btn-toggle-sim"),
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isMobileDevice() {
  return (
    typeof navigator !== "undefined" &&
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "")
  );
}

function showView(name) {
  state.view = name;
  Object.entries(els.views).forEach(([k, el]) => {
    const active = k === name;
    el.hidden = !active;
    el.classList.toggle("active", active);
  });
  if (name !== "loading" && state.quipTimer) {
    clearInterval(state.quipTimer);
    state.quipTimer = null;
  }
}

function startLoading(allowManualShortcut = false) {
  showView("loading");
  els.btnCancelGps.hidden = !allowManualShortcut;
  const quips = state.nextDay ? NEXT_DAY_LOADING_QUIPS : LOADING_QUIPS;
  let idx = 0;
  els.loadingQuip.textContent = quips[0];
  if (state.quipTimer) clearInterval(state.quipTimer);
  state.quipTimer = setInterval(() => {
    idx = (idx + 1) % quips.length;
    els.loadingQuip.textContent = quips[idx];
  }, 1900);
}

function showManualLocation(noticeText = "") {
  if (noticeText) {
    els.gpsNotice.textContent = noticeText;
    els.gpsNotice.hidden = false;
  } else {
    els.gpsNotice.hidden = true;
  }
  showView("location");
  setTimeout(() => els.locationInput.focus(), 50);
}

function requestGpsAndSearch() {
  if (!navigator.geolocation) {
    showManualLocation("Din Browser kennt kei GPS – gib din Standort vo Hand ii.");
    return;
  }

  let settled = false;
  startLoading(true);

  els.btnCancelGps.onclick = () => {
    if (settled) return;
    settled = true;
    showManualLocation("");
  };

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      if (settled) return;
      settled = true;
      els.btnCancelGps.hidden = true;
      runEscapeSearch({
        lat: pos.coords.latitude,
        lon: pos.coords.longitude,
        label: "",
      });
    },
    (err) => {
      if (settled) return;
      settled = true;
      let msg = "Standort-Abfrag het nöd klappet – gib din Standort vo Hand ii.";
      if (err && err.code === 1) {
        msg = "Standort nöd freigäh – wähl eifach dini Haltestell oder Adrässe:";
      } else if (err && err.code === 3) {
        msg = "GPS bruucht z'lang – wähl schnell din Standort vo Hand:";
      }
      showManualLocation(msg);
    },
    { enableHighAccuracy: false, timeout: 7000, maximumAge: 180000 }
  );
}

async function runEscapeSearch({ lat, lon, label, forceSearch = false }) {
  state.lastOrigin = { lat, lon, label: label || "" };
  startLoading(false);

  try {
    const data = await findSunEscape({
      lat,
      lon,
      label: label || "",
      forceSearch,
      simulateFog: state.simulateFog,
      nextDay: state.nextDay,
      departureHour: state.nextDayHour,
    });
    state.resultData = data;
    state.selectedCandidateId = data.best ? data.best.id : null;
    renderResults(data);
  } catch (err) {
    showView("results");
    els.resultsContent.innerHTML = `
      <div class="sbb-panel status-card">
        <div class="status-icon-wrap">${ICONS.alert}</div>
        <h2>Verbindig fehlgschlage</h2>
        <p>${escapeHtml(err.message || "MeteoSchweiz oder ÖV-API het grad nöd gantwortet.")}</p>
        <div class="status-actions">
          <button type="button" class="sbb-btn-primary" id="btn-retry-search">Nomol probiere</button>
          <button type="button" class="sbb-btn-outline" id="btn-back-manual">Standort änderä</button>
        </div>
      </div>
    `;
    els.mapPanel.hidden = true;
    document.getElementById("btn-retry-search").onclick = () => runEscapeSearch(state.lastOrigin);
    document.getElementById("btn-back-manual").onclick = () => showManualLocation("");
  }
}

function updateSimButtons() {
  els.btnToggleSim.classList.toggle("active", state.simulateFog);
  els.btnToggleSim.textContent = state.simulateFog
    ? "Test-Modus aktiv (Hochnebel ca. 820 m) · Usstelle"
    : "Test-Modus (Hochnebel simulieren)";
  els.simStrip.hidden = !state.simulateFog;
}

function updateForecastStrip(forecastDay) {
  if (!forecastDay) {
    els.forecastStrip.hidden = true;
    return;
  }
  els.forecastStrip.hidden = false;
  const dayWord = forecastDay.is_today ? "hüt" : "morn";
  els.forecastStripLabel.textContent = `Prognose für ${dayWord} (${forecastDay.label})`;
  document.querySelectorAll(".time-pill").forEach((pill) => {
    const h = Number(pill.getAttribute("data-hour"));
    const isActive = h === forecastDay.departure_hour;
    pill.classList.toggle("active", isActive);
    pill.setAttribute("aria-pressed", isActive ? "true" : "false");
  });
}

function renderSbbBadge(badge) {
  const kind = badge.product_kind || "sbahn";
  const icon =
    kind === "bus"
      ? ICONS.bus
      : kind === "tram"
      ? ICONS.tram
      : kind === "cable"
      ? ICONS.cable
      : kind === "ferry"
      ? ICONS.ferry
      : "";
  return `<span class="sbb-badge ${escapeHtml(kind)}">${icon}${escapeHtml(badge.route)}</span>`;
}

function renderPearlChain(segments) {
  if (!segments || !segments.length) return "";
  const segHtml = segments
    .map((seg, i) => {
      const pct = Math.max(6, Math.round((seg.ratio || 0.2) * 1000) / 10);
      const cls = seg.kind === "walk" ? "walk" : "transit";
      const pearl = i > 0 ? `<span class="pearl-node transfer"></span>` : "";
      return `${pearl}<span class="pearl-seg ${cls}" style="flex:${pct} 1 0%"></span>`;
    })
    .join("");
  return `
    <div class="pearl-chain" aria-hidden="true">
      <span class="pearl-node endpoint"></span>
      ${segHtml}
      <span class="pearl-node endpoint"></span>
    </div>
  `;
}

function renderTimeline(legs) {
  if (!legs || !legs.length) return "";
  const rows = legs
    .map((leg) => {
      if (leg.mode === "WALK") {
        const distPart = leg.distance_m ? ` (${leg.distance_m} m)` : "";
        if (leg.is_transfer) {
          const trackNote =
            leg.from_track && leg.to_track && leg.from_track !== leg.to_track
              ? ` · Gl. ${escapeHtml(leg.from_track)} → Gl. ${escapeHtml(leg.to_track)}`
              : "";
          return `
            <div class="tl-walk-row">
              <span class="tl-time-muted">${escapeHtml(leg.duration_str)}</span>
              <span class="tl-rail-col"><span class="tl-line-dotted"></span></span>
              <span class="tl-walk-text">${ICONS.walk}<span>Umstiige${trackNote}${escapeHtml(distPart)}</span></span>
              <span></span>
            </div>
          `;
        }
        return `
          <div class="tl-walk-row">
            <span class="tl-time-muted">${escapeHtml(leg.dep_time)}</span>
            <span class="tl-rail-col"><span class="tl-line-dotted"></span></span>
            <span class="tl-walk-text">${ICONS.walk}<span>${escapeHtml(leg.duration_str)} z'Fuess${escapeHtml(distPart)} bis <strong>${escapeHtml(leg.to)}</strong></span></span>
            <span></span>
          </div>
        `;
      }

      const isLd = leg.product_kind === "long_distance";
      const fromTrack = leg.from_track ? `Gl. ${escapeHtml(leg.from_track)}` : "";
      const toTrack = leg.to_track ? `Gl. ${escapeHtml(leg.to_track)}` : "";
      const badge = renderSbbBadge({
        route: leg.route || leg.mode,
        product_kind: leg.product_kind || "sbahn",
      });
      const dirTxt = leg.headsign ? `<span class="tl-mid-dir">Richtung ${escapeHtml(leg.headsign)}</span>` : "";

      return `
        <div class="tl-leg ${isLd ? "is-ld" : ""}">
          <span class="tl-leg-time">${escapeHtml(leg.dep_time)}</span>
          <span class="tl-node-cell"><span class="tl-node-dot"></span><span class="tl-track-seg"></span></span>
          <span class="tl-leg-stop">${escapeHtml(leg.from)}</span>
          <span class="tl-leg-track">${fromTrack}</span>

          <span></span>
          <span class="tl-node-cell"><span class="tl-track-seg"></span></span>
          <div class="tl-mid-row">${badge}${dirTxt}<span class="tl-mid-dur">${escapeHtml(leg.duration_str)}</span></div>
          <span></span>

          <span class="tl-leg-time">${escapeHtml(leg.arr_time)}</span>
          <span class="tl-node-cell"><span class="tl-track-seg" style="flex:0 0 6px"></span><span class="tl-node-dot" style="margin-top:0"></span></span>
          <span class="tl-leg-stop">${escapeHtml(leg.to)}</span>
          <span class="tl-leg-track">${toTrack}</span>
        </div>
      `;
    })
    .join("");

  return `<div class="journey-timeline">${rows}</div>`;
}

function renderConnectionCard(cand, isHero, forecastDay = null) {
  const itin = cand.itinerary;
  const badgesHtml = (itin.transit_badges || []).map(renderSbbBadge).join("");
  const ft = itin.first_transit;
  const headsignTxt = ft && ft.headsign ? `<span class="conn-headsign">Richtung ${escapeHtml(ft.headsign)}</span>` : "";

  const preWalk = itin.pre_walk_min > 0 ? `<span class="pearl-walk-tag">${ICONS.walk}${itin.pre_walk_min}'</span>` : "";
  const postWalk = itin.post_walk_min > 0 ? `<span class="pearl-walk-tag">${ICONS.walk}${itin.post_walk_min}'</span>` : "";

  const tempTxt = cand.temp_c !== null && cand.temp_c !== undefined ? ` · ${escapeHtml(cand.temp_c)}°C` : "";
  const extraTag = cand.ticket_type === "extra" ? `<span class="conn-ticket-tag">Bergbahn Extra</span>` : "";

  const fc = cand.arrival_forecast;
  const weatherLabel =
    cand.is_forecast_only && fc
      ? `~${escapeHtml(fc.sun_pct)}%${tempTxt}`
      : fc && fc.trend === "clearing"
      ? `Prognose ~${escapeHtml(fc.sun_pct)}%${tempTxt}`
      : `${Math.round(cand.sun_min)}/10${tempTxt}`;
  const forecastHtml = fc
    ? cand.is_forecast_only
      ? fc.trend === "fading"
        ? `<div class="conn-forecast-warn">Prognose bi Akunft (${escapeHtml(itin.arr_time)}): eher bewölkt (${escapeHtml(fc.sun_min_h)} Min/h)</div>`
        : fc.trend === "partly"
        ? `<div class="conn-forecast-ok">Prognose bi Akunft (${escapeHtml(itin.arr_time)}): wechselhaft (~${escapeHtml(fc.sun_pct)}% Sunne)</div>`
        : `<div class="conn-forecast-ok">Prognose bi Akunft (${escapeHtml(itin.arr_time)}): sunnig (~${escapeHtml(fc.sun_pct)}% Sunne)</div>`
      : fc.trend === "fading"
      ? `<div class="conn-forecast-warn">Bi Akunft (${escapeHtml(itin.arr_time)}): zieht vermuetlich zue (${escapeHtml(fc.sun_min_h)} Min/h)</div>`
      : fc.trend === "clearing"
      ? `<div class="conn-forecast-clearing">Jetzt na grau (${Math.round(cand.sun_min)}/10) · söll bis Akunft (${escapeHtml(itin.arr_time)}) ufmache</div>`
      : `<div class="conn-forecast-ok">${escapeHtml(fc.label)} · Bi Akunft (${escapeHtml(itin.arr_time)}) ~${escapeHtml(fc.sun_pct)}% Sunne</div>`
    : "";

  const metaParts = [];
  if (ft && ft.from_track) metaParts.push(`<span class="conn-platform">Gl. ${escapeHtml(ft.from_track)}</span>`);
  metaParts.push(itin.transfers === 0 ? "Direkt" : `${itin.transfers}× umstiige`);
  if (ft && ft.from) metaParts.push(`ab ${escapeHtml(ft.from)}`);
  const metaLeft = metaParts.join(" · ");

  const kickerText = forecastDay
    ? `Schnällschti Flucht ${forecastDay.is_today ? "hüt" : "morn"}`
    : "Schnällschti Flucht";
  const kicker = isHero ? `<div class="conn-kicker">${kickerText}</div>` : "";
  const vibe = isHero && cand.vibe ? `<p class="conn-vibe">${escapeHtml(cand.vibe)}</p>` : "";

  const sbbActionsHtml = isMobileDevice()
    ? `
          <a class="sbb-btn-dark" href="${escapeHtml(cand.sbb_app_url || cand.sbb_url)}" onclick="event.stopPropagation()">
            <span>SBB App</span>
            ${ICONS.external}
          </a>
          <a class="sbb-btn-outline" href="${escapeHtml(cand.sbb_url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">
            <span>sbb.ch</span>
          </a>`
    : `
          <a class="sbb-btn-dark" href="${escapeHtml(cand.sbb_url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">
            <span>SBB Fahrplan</span>
            ${ICONS.external}
          </a>`;

  return `
    <article class="sbb-conn-card ${isHero ? "is-hero expanded" : "is-alt"}" data-cand-id="${escapeHtml(cand.id)}">
      ${kicker}
      <div class="conn-dest-row">
        <div class="conn-dest-main">
          <h2 class="conn-dest-name">${escapeHtml(cand.name)}</h2>
          <span class="conn-elev">${escapeHtml(cand.elevation_m)} m</span>
          ${extraTag}
        </div>
        <div class="conn-weather">
          ${ICONS.sun}
          <span>${weatherLabel}</span>
        </div>
      </div>
      ${vibe}

      <div class="conn-products-row">
        ${badgesHtml || `<span class="sbb-badge bus">Fuesswäg</span>`}
        ${headsignTxt}
      </div>

      <div class="pearl-row">
        <div class="pearl-time-block">
          <span class="pearl-time">${escapeHtml(itin.dep_time)}</span>
          ${preWalk}
        </div>
        ${renderPearlChain(itin.pearl_segments)}
        <div class="pearl-time-block">
          ${postWalk}
          <span class="pearl-time">${escapeHtml(itin.arr_time)}</span>
        </div>
      </div>

      <div class="conn-meta-row">
        <span class="conn-meta-left">${metaLeft}</span>
        <span class="conn-dur">${escapeHtml(itin.duration_str)}</span>
      </div>
      ${forecastHtml}

      <div class="conn-details" ${isHero ? "" : "hidden"}>
        ${renderTimeline(itin.legs)}
        <div class="tl-actions">${sbbActionsHtml}
          <button type="button" class="sbb-btn-outline js-show-map" data-cand-id="${escapeHtml(cand.id)}" onclick="event.stopPropagation()">
            Uf de Charte
          </button>
        </div>
      </div>
    </article>
  `;
}

function renderResults(data) {
  showView("results");
  updateSimButtons();
  updateForecastStrip(data.forecast_day || null);

  const originLabel = (data.origin && data.origin.label) || "Standort";
  els.topbarOriginLabel.textContent = `Ab ${originLabel}`;
  if (data.forecast_day) {
    els.footerMeta.textContent = "Prognose: MeteoSchweiz ICON-CH · ÖV: Transitous / OpenDataCH";
  } else if (data.obs_time_local) {
    els.footerMeta.textContent = `MeteoSchweiz ${data.obs_time_local} (OGD & ICON-CH) · Transitous / OpenDataCH`;
  } else {
    els.footerMeta.textContent = "Daten: MeteoSchweiz (OGD & ICON-CH) & Transitous / OpenDataCH";
  }

  if (data.fog_ceiling && data.fog_ceiling.detected && data.fog_ceiling.ceiling_m) {
    els.topbarWeather.textContent = data.forecast_day
      ? `Prognose Näbel ca. ${data.fog_ceiling.ceiling_m} m`
      : `Näbelgränze ca. ${data.fog_ceiling.ceiling_m} m`;
    els.topbarWeather.hidden = false;
  } else if (data.origin_weather && data.origin_weather.sun_min !== null) {
    const ow = data.origin_weather;
    const tempPart = ow.temp_c !== null ? ` · ${ow.temp_c}°C` : "";
    els.topbarWeather.textContent =
      data.forecast_day && ow.sun_pct !== null
        ? `Bi dir: ~${ow.sun_pct}% Sunne${tempPart}`
        : `Bi dir: ${Math.round(ow.sun_min)}/10 Sunne${tempPart}`;
    els.topbarWeather.hidden = false;
  } else {
    els.topbarWeather.hidden = true;
  }

  if (els.mapLegendSun) {
    els.mapLegendSun.textContent = data.forecast_day ? "Sunne (≥50%)" : "Sunne (≥5/10)";
  }

  if (data.status === "night") {
    const isTooLate = Boolean(data.solar && data.solar.too_close_to_sunset);
    const isTodayMorning = Boolean(data.solar && data.solar.next_day_is_today);
    const nightTitle = isTooLate ? "D'Sunne gaht gli under!" : "Es isch Nacht, du Held!";
    const nextDayBtnLabel = isTodayMorning
      ? "Prognose für hüt Morge luege"
      : "Prognose für morn luege";
    els.resultsContent.innerHTML = `
      <div class="sbb-panel status-card">
        <div class="status-icon-wrap">${ICONS.moon}</div>
        <h2>${nightTitle}</h2>
        <p>${escapeHtml(data.message)}</p>
        <div class="status-actions">
          <button type="button" class="sbb-btn-primary" id="btn-night-next-day">
            ${nextDayBtnLabel}
          </button>
          <button type="button" class="sbb-btn-outline" id="btn-night-sim">
            Test-Modus (Hochnebel simulieren)
          </button>
        </div>
      </div>
    `;
    document.getElementById("btn-night-next-day").onclick = () => {
      state.simulateFog = false;
      state.nextDay = true;
      state.nextDayHour = 9;
      runEscapeSearch(state.lastOrigin);
    };
    document.getElementById("btn-night-sim").onclick = () => {
      state.nextDay = false;
      state.simulateFog = true;
      runEscapeSearch(state.lastOrigin);
    };
  } else if (data.status === "already_sunny") {
    const sunnyTitle = data.forecast_day
      ? `${data.forecast_day.is_today ? "Hüt" : "Morn"} isch's bi dir scho sunnig!`
      : "Du bisch scho ade Sunne!";
    els.resultsContent.innerHTML = `
      <div class="sbb-panel status-card">
        <div class="status-icon-wrap">${ICONS.sun}</div>
        <h2>${sunnyTitle}</h2>
        <p>${escapeHtml(data.message)}</p>
        <div class="status-actions">
          <button type="button" class="sbb-btn-primary" id="btn-force-search">
            Trotzdem sunnigeri Plätz sueche
          </button>
        </div>
      </div>
    `;
    document.getElementById("btn-force-search").onclick = () => {
      runEscapeSearch({ ...state.lastOrigin, forceSearch: true });
    };
  } else if (data.status === "no_sun_anywhere") {
    const noSunTitle = data.forecast_day
      ? `${data.forecast_day.is_today ? "Hüt" : "Morn"} überall grau — blib dihei!`
      : "Überall grau — blib dihei!";
    els.resultsContent.innerHTML = `
      <div class="sbb-panel status-card">
        <div class="status-icon-wrap">${ICONS.cloud}</div>
        <h2>${noSunTitle}</h2>
        <p>${escapeHtml(data.message)}</p>
      </div>
    `;
  } else if (data.status === "found" && data.best) {
    const dayWord = data.forecast_day ? (data.forecast_day.is_today ? "hüt" : "morn") : "";
    const nationalBanner = data.expanded_national
      ? `<div class="national-strip">
           <strong>Im Norde isch ${data.forecast_day ? `${dayWord} ` : ""}alles zue.</strong> Automatisch uf die ganz Schwiiz erwiteret:
         </div>`
      : "";

    const heroHtml = renderConnectionCard(data.best, true, data.forecast_day || null);
    const alts = data.alternatives || [];
    const altsHtml = alts.length
      ? `
        <h2 class="alt-section-title">Wiiteri Verbindige</h2>
        ${alts.map((alt) => renderConnectionCard(alt, false, data.forecast_day || null)).join("")}
      `
      : "";

    els.resultsContent.innerHTML = nationalBanner + heroHtml + altsHtml;

    els.resultsContent.querySelectorAll(".sbb-conn-card.is-alt").forEach((card) => {
      card.addEventListener("click", () => {
        const cid = card.getAttribute("data-cand-id");
        const details = card.querySelector(".conn-details");
        const wasHidden = details.hidden;
        els.resultsContent.querySelectorAll(".sbb-conn-card.is-alt").forEach((other) => {
          other.classList.remove("expanded");
          other.querySelector(".conn-details").hidden = true;
        });
        if (wasHidden) {
          card.classList.add("expanded");
          details.hidden = false;
          state.selectedCandidateId = cid;
        } else {
          state.selectedCandidateId = data.best.id;
        }
        if (state.mapExpanded) renderMapContent();
      });
    });

    els.resultsContent.querySelectorAll(".js-show-map").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedCandidateId = btn.getAttribute("data-cand-id");
        setMapExpanded(true);
        els.mapPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    });
  }

  const hasMapData = Boolean((data.stations && data.stations.length) || data.best);
  els.mapPanel.hidden = !hasMapData;
  if (hasMapData && state.mapExpanded) {
    renderMapContent();
  }
}

function setMapExpanded(expanded) {
  state.mapExpanded = expanded;
  els.btnToggleMap.setAttribute("aria-expanded", expanded ? "true" : "false");
  els.mapContainerWrap.hidden = !expanded;
  if (expanded) {
    setTimeout(() => {
      initOrResizeMap();
      renderMapContent();
    }, 30);
  }
}

function initOrResizeMap() {
  if (typeof L === "undefined") return;
  if (!state.map) {
    const swisstopo = L.tileLayer(
      "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg",
      {
        maxZoom: 19,
        attribution: "&copy; swisstopo",
      }
    );

    state.map = L.map("map", {
      center: [47.38, 8.54],
      zoom: 9,
      layers: [swisstopo],
    });

    state.mapLayers = {
      stations: L.layerGroup().addTo(state.map),
      route: L.layerGroup().addTo(state.map),
      pins: L.layerGroup().addTo(state.map),
    };
  }
  state.map.invalidateSize();
}

function renderMapContent() {
  if (!state.map || !state.resultData) return;
  const data = state.resultData;
  const { stations, route, pins } = state.mapLayers;
  stations.clearLayers();
  route.clearLayers();
  pins.clearLayers();

  (data.stations || []).forEach((s) => {
    const sun = s.sun_min;
    const isSunny = sun !== null && sun >= 5.0;
    const sunTxt =
      s.is_forecast || data.forecast_day
        ? `Prognose: ~${s.sun_pct ?? Math.round((sun || 0) * 10)}% Sunne`
        : sun !== null
        ? `Sunne: ${Math.round(sun)}/10 Min`
        : "Sunne: k.A.";
    const tempTxt = s.temp_c !== null && s.temp_c !== undefined ? `${s.temp_c}°C` : "–";
    L.circleMarker([s.lat, s.lon], {
      radius: isSunny ? 6 : 4,
      color: isSunny ? "#B45309" : "#686868",
      weight: isSunny ? 1.5 : 1,
      fillColor: isSunny ? "#E69A00" : "#A8A8A8",
      fillOpacity: isSunny ? 0.9 : 0.45,
    })
      .bindPopup(`<strong>${escapeHtml(s.name)}</strong> (${s.elevation_m} m)<br>${sunTxt}<br>Temp: ${tempTxt}`)
      .addTo(stations);
  });

  const bounds = [];
  if (data.origin) {
    const oPt = [data.origin.lat, data.origin.lon];
    bounds.push(oPt);
    L.circleMarker(oPt, {
      radius: 6.5,
      color: "#212121",
      weight: 2.5,
      fillColor: "#FFFFFF",
      fillOpacity: 1,
    })
      .bindPopup(`Start: <strong>${escapeHtml(data.origin.label)}</strong>`)
      .addTo(pins);
  }

  const allCands = [data.best, ...(data.alternatives || [])].filter(Boolean);
  const chosen = allCands.find((c) => c.id === state.selectedCandidateId) || data.best;
  if (chosen && chosen.itinerary) {
    (chosen.itinerary.legs || []).forEach((leg) => {
      if (!leg.coords || leg.coords.length < 2) return;
      const isWalk = leg.mode === "WALK";
      L.polyline(leg.coords, {
        color: isWalk ? "#686868" : "#EB0000",
        weight: isWalk ? 2.5 : 4,
        dashArray: isWalk ? "4, 6" : null,
        opacity: 0.92,
      }).addTo(route);
      leg.coords.forEach((pt) => bounds.push(pt));
    });

    const dPt = [chosen.lat, chosen.lon];
    bounds.push(dPt);
    L.circleMarker(dPt, {
      radius: 7.5,
      color: "#EB0000",
      weight: 2.5,
      fillColor: "#FFFFFF",
      fillOpacity: 1,
    })
      .bindPopup(`<strong>${escapeHtml(chosen.name)}</strong> (${chosen.elevation_m} m)<br>Akunft: ${escapeHtml(chosen.itinerary.arr_time)}`)
      .addTo(pins);
  }

  if (bounds.length >= 2) {
    state.map.fitBounds(bounds, { padding: [30, 30], maxZoom: 12 });
  } else if (bounds.length === 1) {
    state.map.setView(bounds[0], 11);
  }
}

// --- Autocomplete & Manual Location Logic ---
let geocodeTimer = null;

function closeDropdown() {
  els.dropdown.hidden = true;
  els.dropdown.innerHTML = "";
  state.suggestions = [];
  state.activeSuggestionIdx = -1;
}

function renderDropdown(items) {
  state.suggestions = items || [];
  state.activeSuggestionIdx = -1;
  if (!state.suggestions.length) {
    closeDropdown();
    return;
  }
  els.dropdown.innerHTML = state.suggestions
    .map((item, idx) => {
      const icon = item.kind === "station" ? ICONS.station : ICONS.pin;
      return `
        <li role="option" data-idx="${idx}">
          <span class="dropdown-left">${icon}<span class="dropdown-name">${escapeHtml(item.name)}</span></span>
          <span class="dropdown-area">${escapeHtml(item.area || "")}</span>
        </li>
      `;
    })
    .join("");
  els.dropdown.hidden = false;

  els.dropdown.querySelectorAll("li").forEach((li) => {
    li.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const idx = Number(li.getAttribute("data-idx"));
      selectSuggestion(state.suggestions[idx]);
    });
  });
}

function highlightSuggestion(newIdx) {
  const rows = Array.from(els.dropdown.querySelectorAll("li"));
  if (!rows.length) return;
  if (newIdx < 0) newIdx = rows.length - 1;
  if (newIdx >= rows.length) newIdx = 0;
  state.activeSuggestionIdx = newIdx;
  rows.forEach((r, i) => r.classList.toggle("active", i === newIdx));
}

function selectSuggestion(item) {
  if (!item) return;
  els.locationInput.value = item.name;
  els.btnClearInput.hidden = false;
  closeDropdown();
  runEscapeSearch({ lat: item.lat, lon: item.lon, label: item.name });
}

async function fetchGeocode(q) {
  return geocodeSuggestions(q, 7);
}

els.locationInput.addEventListener("input", () => {
  const q = els.locationInput.value.trim();
  els.btnClearInput.hidden = !q;
  if (geocodeTimer) clearTimeout(geocodeTimer);
  if (q.length < 2) {
    closeDropdown();
    return;
  }
  geocodeTimer = setTimeout(async () => {
    try {
      const items = await fetchGeocode(q);
      if (els.locationInput.value.trim() === q) {
        renderDropdown(items);
      }
    } catch {
      closeDropdown();
    }
  }, 190);
});

els.locationInput.addEventListener("keydown", (e) => {
  if (els.dropdown.hidden) return;
  if (e.key === "ArrowDown") {
    e.preventDefault();
    highlightSuggestion(state.activeSuggestionIdx + 1);
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    highlightSuggestion(state.activeSuggestionIdx - 1);
  } else if (e.key === "Enter" && state.activeSuggestionIdx >= 0) {
    e.preventDefault();
    selectSuggestion(state.suggestions[state.activeSuggestionIdx]);
  } else if (e.key === "Escape") {
    closeDropdown();
  }
});

els.btnClearInput.addEventListener("click", () => {
  els.locationInput.value = "";
  els.btnClearInput.hidden = true;
  closeDropdown();
  els.locationInput.focus();
});

els.locationForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.activeSuggestionIdx >= 0 && state.suggestions[state.activeSuggestionIdx]) {
    selectSuggestion(state.suggestions[state.activeSuggestionIdx]);
    return;
  }
  const q = els.locationInput.value.trim();
  if (!q) {
    els.locationInput.focus();
    return;
  }
  if (state.suggestions.length) {
    selectSuggestion(state.suggestions[0]);
    return;
  }
  try {
    const items = await fetchGeocode(q);
    if (items.length) {
      selectSuggestion(items[0]);
    } else {
      els.gpsNotice.textContent = `Nüüt gfunde für "${q}" – probier e bekannteri Adrässe oder Haltestell.`;
      els.gpsNotice.hidden = false;
    }
  } catch {
    els.gpsNotice.textContent = "Standort-Suechi het grad es Problem – probier en Schnellwahl-Chip.";
    els.gpsNotice.hidden = false;
  }
});

document.querySelectorAll(".chip-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const name = btn.getAttribute("data-name");
    const lat = parseFloat(btn.getAttribute("data-lat"));
    const lon = parseFloat(btn.getAttribute("data-lon"));
    closeDropdown();
    runEscapeSearch({ lat, lon, label: name });
  });
});

document.addEventListener("click", (e) => {
  if (!els.locationForm.contains(e.target)) closeDropdown();
});

// --- Main navigation, Next-day forecast & Test-Modus ---
els.btnHeroStart.addEventListener("click", () => requestGpsAndSearch());
els.btnHeroGuest.addEventListener("click", () => requestGpsAndSearch());
els.btnRetryGps.addEventListener("click", () => requestGpsAndSearch());
els.btnChangeLocation.addEventListener("click", () => showManualLocation(""));
els.btnToggleMap.addEventListener("click", () => setMapExpanded(!state.mapExpanded));

document.querySelectorAll(".time-pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    const hour = Number(pill.getAttribute("data-hour"));
    if (!Number.isFinite(hour)) return;
    state.nextDay = true;
    state.simulateFog = false;
    state.nextDayHour = hour;
    if (state.lastOrigin) {
      runEscapeSearch(state.lastOrigin);
    }
  });
});

els.btnExitForecast.addEventListener("click", () => {
  state.nextDay = false;
  updateForecastStrip(null);
  if (state.lastOrigin) {
    runEscapeSearch(state.lastOrigin);
  }
});

function toggleTestMode() {
  state.simulateFog = !state.simulateFog;
  if (state.simulateFog) {
    state.nextDay = false;
    updateForecastStrip(null);
  }
  updateSimButtons();
  if (state.lastOrigin) {
    runEscapeSearch(state.lastOrigin);
  } else if (state.view === "start") {
    showManualLocation("Test-Modus aktiv (Hochnebel ca. 820 m): Wähl en Startort zum Teste!");
  }
}

els.btnToggleSim.addEventListener("click", toggleTestMode);
els.btnExitSim.addEventListener("click", () => {
  state.simulateFog = false;
  updateSimButtons();
  if (state.lastOrigin) runEscapeSearch(state.lastOrigin);
});
