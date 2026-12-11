"""Unified Swiss geocoder (Swisstopo + OpenDataCH) and live door-to-door ÖV router (MOTIS + OpenDataCH)."""

from __future__ import annotations

import concurrent.futures
import datetime
import html
import json
import math
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Sequence
from zoneinfo import ZoneInfo

from cache import GLOBAL_CACHE

ZURICH_TZ = ZoneInfo("Europe/Zurich")
UTC_TZ = ZoneInfo("UTC")

MOTIS_MIRRORS = [
    "https://api.transitous.org",
    "https://europe.motis-project.de",
]
OPENDATA_CH_BASE = "https://transport.opendata.ch"
SWISSTOPO_SEARCH_URL = "https://api3.geo.admin.ch/rest/services/api/SearchServer"
USER_AGENT = "muess-id-sunne/1.0"

LATLNG_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$")
HTML_TAG_RE = re.compile(r"<[^>]+>")

MODE_EMOJI = {
    "HIGHSPEED_RAIL": "🚄",
    "LONG_DISTANCE": "🚆",
    "NIGHT_RAIL": "🚆",
    "REGIONAL_RAIL": "🚆",
    "REGIONAL_FAST_RAIL": "🚆",
    "RAIL": "🚆",
    "METRO": "🚆",
    "SUBWAY": "🚇",
    "TRAM": "🚋",
    "BUS": "🚌",
    "COACH": "🚌",
    "FERRY": "⛴️",
    "AREAL_LIFT": "🚡",
    "FUNICULAR": "🚡",
    "CABLE_CAR": "🚡",
    "GONDOLA": "🚡",
    "WALK": "🥾",
}

SWISS_ALIASES: dict[str, tuple[str, float, float, str]] = {
    "zurich": ("Zürich HB", 47.37785, 8.54035, "Bahnhof"),
    "zürich": ("Zürich HB", 47.37785, 8.54035, "Bahnhof"),
    "zurich hb": ("Zürich HB", 47.37785, 8.54035, "Bahnhof"),
    "zürich hb": ("Zürich HB", 47.37785, 8.54035, "Bahnhof"),
    "zürich oerlikon": ("Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"),
    "zurich oerlikon": ("Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"),
    "oerlikon": ("Zürich Oerlikon", 47.41153, 8.54412, "Bahnhof"),
    "zürich stadelhofen": ("Zürich Stadelhofen", 47.36661, 8.54849, "Bahnhof"),
    "stadelhofen": ("Zürich Stadelhofen", 47.36661, 8.54849, "Bahnhof"),
    "zürich hardbrücke": ("Zürich Hardbrücke", 47.38519, 8.51769, "Bahnhof"),
    "hardbrücke": ("Zürich Hardbrücke", 47.38519, 8.51769, "Bahnhof"),
    "zürich altstetten": ("Zürich Altstetten", 47.39148, 8.48894, "Bahnhof"),
    "altstetten": ("Zürich Altstetten", 47.39148, 8.48894, "Bahnhof"),
    "schaffhausen": ("Schaffhausen", 47.69835, 8.63275, "Bahnhof"),
    "schaffhausen bahnhof": ("Schaffhausen", 47.69835, 8.63275, "Bahnhof"),
    "neuhausen": ("Neuhausen", 47.68344, 8.61306, "Bahnhof"),
    "winterthur": ("Winterthur", 47.50034, 8.72382, "Bahnhof"),
    "winterthur hb": ("Winterthur", 47.50034, 8.72382, "Bahnhof"),
    "bülach": ("Bülach", 47.52431, 8.53723, "Bahnhof"),
    "buelach": ("Bülach", 47.52431, 8.53723, "Bahnhof"),
    "kloten": ("Kloten", 47.44853, 8.58333, "Bahnhof"),
    "uster": ("Uster", 47.35022, 8.71802, "Bahnhof"),
    "wetzikon": ("Wetzikon", 47.31932, 8.79355, "Bahnhof"),
    "zug": ("Zug", 47.17362, 8.51529, "Bahnhof"),
    "baden": ("Baden", 47.47642, 8.30769, "Bahnhof"),
    "frauenfeld": ("Frauenfeld", 47.55825, 8.89652, "Bahnhof"),
    "thalwil": ("Thalwil", 47.29596, 8.56422, "Bahnhof"),
}


def dist_km(a: Sequence[float], b: Sequence[float]) -> float:
    """Approximate great-circle distance in km between two [lat, lon] points."""
    mean_lat_rad = math.radians((a[0] + b[0]) * 0.5)
    d_lat = (b[0] - a[0]) * 111.32
    d_lng = (b[1] - a[1]) * 111.32 * math.cos(mean_lat_rad)
    return math.hypot(d_lat, d_lng)


def decode_polyline(encoded: str, precision: int = 7) -> list[list[float]]:
    """Decode a Google/MOTIS encoded polyline string into [[lat, lon], ...]."""
    if not encoded:
        return []
    factor = 10.0**precision
    index = 0
    lat = 0
    lng = 0
    coordinates: list[list[float]] = []
    length = len(encoded)

    while index < length:
        shift = 0
        result = 0
        while True:
            b = ord(encoded[index]) - 63
            index += 1
            result |= (b & 0x1F) << shift
            shift += 5
            if b < 0x20:
                break
        dlat = ~(result >> 1) if (result & 1) else (result >> 1)
        lat += dlat

        shift = 0
        result = 0
        while True:
            b = ord(encoded[index]) - 63
            index += 1
            result |= (b & 0x1F) << shift
            shift += 5
            if b < 0x20:
                break
        dlng = ~(result >> 1) if (result & 1) else (result >> 1)
        lng += dlng

        coordinates.append([round(lat / factor, 5), round(lng / factor, 5)])

    return coordinates


def rdp_simplify(points: Sequence[Sequence[float]], epsilon: float = 0.00025) -> list[list[float]]:
    """Ramer-Douglas-Peucker polyline simplification on [lat, lon] coordinates."""
    if len(points) <= 2:
        return [[round(p[0], 5), round(p[1], 5)] for p in points]

    x1, y1 = points[0][0], points[0][1]
    x2, y2 = points[-1][0], points[-1][1]
    dx, dy = x2 - x1, y2 - y1
    denom = math.hypot(dx, dy)

    max_d = -1.0
    idx = 0
    for i in range(1, len(points) - 1):
        px, py = points[i][0], points[i][1]
        d = math.hypot(px - x1, py - y1) if denom == 0 else abs(dy * px - dx * py + x2 * y1 - y2 * x1) / denom
        if d > max_d:
            max_d = d
            idx = i

    if max_d > epsilon:
        left = rdp_simplify(points[: idx + 1], epsilon)
        right = rdp_simplify(points[idx:], epsilon)
        return left[:-1] + right
    return [[round(x1, 5), round(y1, 5)], [round(x2, 5), round(y2, 5)]]


def fmt_duration(seconds: int | float) -> str:
    mins = max(1, int(round(seconds / 60.0)))
    h, m = divmod(mins, 60)
    if h == 0:
        return f"{m} Min"
    if m == 0:
        return f"{h}h"
    return f"{h}h {m:02d}m"


def iso_to_local_hhmm(iso_str: str) -> str:
    if not iso_str:
        return ""
    try:
        dt = datetime.datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        return dt.astimezone(ZURICH_TZ).strftime("%H:%M")
    except ValueError:
        return iso_str[11:16] if len(iso_str) >= 16 else iso_str


def iso_to_epoch(iso_str: str) -> float:
    if not iso_str:
        return 0.0
    try:
        dt = datetime.datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        return dt.timestamp()
    except ValueError:
        return 0.0


def _http_get_json(url: str, timeout: int = 8) -> Any:
    urls_to_try = [url]
    for mirror in MOTIS_MIRRORS:
        if url.startswith(mirror):
            other = [m for m in MOTIS_MIRRORS if m != mirror][0]
            urls_to_try.append(url.replace(mirror, other, 1))
            break

    last_err: Exception | None = None
    for attempt, target_url in enumerate(urls_to_try):
        if attempt > 0:
            time.sleep(0.2)
        req = urllib.request.Request(target_url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            last_err = e
            e.close()
            if e.code in (429, 502, 503, 504):
                continue
            raise
        except urllib.error.URLError as e:
            last_err = e
            continue
    if last_err:
        raise last_err
    raise RuntimeError(f"Failed to fetch {url}")


def _clean_swisstopo_label(raw_label: str) -> str:
    no_tags = HTML_TAG_RE.sub("", raw_label or "")
    return html.unescape(re.sub(r"\s+", " ", no_tags)).strip()


def _fetch_opendata_stations(query: str, limit: int) -> list[dict[str, Any]]:
    try:
        enc = urllib.parse.quote(query)
        data = _http_get_json(f"{OPENDATA_CH_BASE}/v1/locations?query={enc}&type=station", timeout=5)
        out: list[dict[str, Any]] = []
        for st in (data.get("stations") or [])[:limit]:
            coord = st.get("coordinate") or {}
            name = str(st.get("name") or "").strip()
            if coord.get("x") and coord.get("y") and name:
                out.append(
                    {
                        "name": name,
                        "lat": round(float(coord["x"]), 5),
                        "lon": round(float(coord["y"]), 5),
                        "area": "ÖV-Haltestell",
                        "kind": "station",
                    }
                )
        return out
    except Exception:
        return []


def _fetch_swisstopo_addresses(query: str, limit: int) -> list[dict[str, Any]]:
    try:
        params = urllib.parse.urlencode(
            {
                "searchText": query,
                "type": "locations",
                "limit": str(limit),
                "sr": "4326",
            }
        )
        data = _http_get_json(f"{SWISSTOPO_SEARCH_URL}?{params}", timeout=5)
        out: list[dict[str, Any]] = []
        for item in (data.get("results") or [])[:limit]:
            attrs = item.get("attrs") or {}
            lat = attrs.get("lat")
            lon = attrs.get("lon")
            label = _clean_swisstopo_label(str(attrs.get("label") or ""))
            if label and lat is not None and lon is not None:
                origin_type = str(attrs.get("origin") or "")
                area = "Adrässe" if origin_type in ("address", "building") else "Ort"
                out.append(
                    {
                        "name": label,
                        "lat": round(float(lat), 5),
                        "lon": round(float(lon), 5),
                        "area": area,
                        "kind": "address",
                    }
                )
        return out
    except Exception:
        return []


def geocode_suggestions(query: str, limit: int = 7) -> list[dict[str, Any]]:
    """Return unified Swiss autocomplete suggestions combining ÖV stops and Swisstopo addresses."""
    q = query.strip()
    if not q:
        return []

    m = LATLNG_RE.match(q)
    if m:
        lat, lon = float(m.group(1)), float(m.group(2))
        return [{"name": f"{lat:.4f}, {lon:.4f}", "lat": lat, "lon": lon, "area": "Koordinate", "kind": "coords"}]

    cache_key = f"suggest_v2:{q.lower()}:{limit}"
    cached = GLOBAL_CACHE.get("geocode", cache_key, ttl_seconds=86400 * 14)
    if cached is not None:
        return cached

    results: list[dict[str, Any]] = []
    q_low = q.lower()
    for alias_k, (alias_name, alat, alon, area) in SWISS_ALIASES.items():
        if q_low == alias_k or alias_name.lower().startswith(q_low):
            if not any(r["name"].lower() == alias_name.lower() for r in results):
                results.append(
                    {"name": alias_name, "lat": alat, "lon": alon, "area": area, "kind": "station"}
                )

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        fut_st = ex.submit(_fetch_opendata_stations, q, limit)
        fut_addr = ex.submit(_fetch_swisstopo_addresses, q, limit)
        stations = fut_st.result()
        addresses = fut_addr.result()

    # Interleave addresses and stations if query looks like a street/number, otherwise stations first
    has_digit = any(ch.isdigit() for ch in q)
    ordered = (addresses + stations) if has_digit else (stations[:4] + addresses + stations[4:])

    for item in ordered:
        name_low = item["name"].lower()
        if any(r["name"].lower() == name_low for r in results):
            continue
        results.append(item)

    out = results[:limit]
    if out:
        GLOBAL_CACHE.set("geocode", cache_key, out)
    return out


def reverse_geocode(lat: float, lon: float) -> dict[str, Any]:
    """Find the nearest Swiss public transport stop to (lat, lon)."""
    cache_key = f"rev:{lat:.4f},{lon:.4f}"
    cached = GLOBAL_CACHE.get("geocode", cache_key, ttl_seconds=86400 * 14)
    if cached is not None:
        return cached

    fallback = {
        "name": f"{lat:.4f}, {lon:.4f}",
        "station_name": f"{lat:.4f}, {lon:.4f}",
        "distance_m": None,
        "lat": lat,
        "lon": lon,
    }
    try:
        data = _http_get_json(f"{OPENDATA_CH_BASE}/v1/locations?x={lat:.6f}&y={lon:.6f}&type=station", timeout=5)
        stations = data.get("stations") or []
        for st in stations:
            name = str(st.get("name") or "").strip()
            if not name:
                continue
            coord = st.get("coordinate") or {}
            st_lat = float(coord["x"]) if coord.get("x") else lat
            st_lon = float(coord["y"]) if coord.get("y") else lon
            dist_val = st.get("distance")
            dist_m = float(dist_val) if dist_val is not None else round(dist_km([lat, lon], [st_lat, st_lon]) * 1000.0)
            res = {
                "name": f"Bi {name}" if dist_m > 120 else name,
                "station_name": name,
                "distance_m": round(dist_m),
                "lat": st_lat,
                "lon": st_lon,
            }
            GLOBAL_CACHE.set("geocode", cache_key, res)
            return res
    except Exception:
        pass
    return fallback


def build_sbb_link(from_name: str, to_name: str) -> str:
    params = urllib.parse.urlencode({"von": from_name, "nach": to_name})
    return f"https://www.sbb.ch/de/kaufen/pages/fahrplan/fahrplan.xhtml?{params}"


def _classify_product_kind(mode: str, route: str) -> str:
    """Classify transit leg into SBB product styling category."""
    if mode == "WALK":
        return "walk"
    r = (route or "").strip().upper()
    if mode in ("AREAL_LIFT", "FUNICULAR", "CABLE_CAR", "GONDOLA"):
        return "cable"
    if mode == "FERRY":
        return "ferry"
    if mode == "TRAM":
        return "tram"
    if mode in ("BUS", "COACH"):
        return "bus"
    if re.match(r"^(IC|IR|RE|EC|ICE|TGV|RJX|PE|ECN|NJ)\b", r) or re.match(
        r"^(IC|IR|RE|EC|ICE|TGV|RJX|PE)\d", r
    ) or mode in ("HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL"):
        return "long_distance"
    if re.match(r"^[SR]\d+", r) or mode in (
        "REGIONAL_RAIL",
        "REGIONAL_FAST_RAIL",
        "RAIL",
        "METRO",
        "SUBWAY",
    ):
        return "sbahn"
    return "sbahn"


def _parse_motis_itinerary(raw_itin: dict[str, Any]) -> dict[str, Any]:
    legs: list[dict[str, Any]] = []
    for raw_leg in raw_itin.get("legs") or []:
        mode = str(raw_leg.get("mode", "WALK"))
        route_short = str(raw_leg.get("routeShortName") or raw_leg.get("displayName") or "").strip()
        headsign = str(raw_leg.get("headsign") or "").strip()
        fr_obj = raw_leg.get("from") or {}
        to_obj = raw_leg.get("to") or {}
        from_track = str(fr_obj.get("track") or "").strip()
        to_track = str(to_obj.get("track") or "").strip()
        raw_dist = raw_leg.get("distance")
        distance_m = int(round(float(raw_dist))) if raw_dist is not None else None
        start_iso = str(raw_leg.get("startTime") or "")
        end_iso = str(raw_leg.get("endTime") or "")
        dur_s = int(raw_leg.get("duration") or 0)

        geom_obj = raw_leg.get("legGeometry") or {}
        pts_enc = str(geom_obj.get("points") or "")
        prec = int(geom_obj.get("precision") or 7)
        coords = decode_polyline(pts_enc, precision=prec) if pts_enc else []
        if not coords and fr_obj.get("lat") and to_obj.get("lat"):
            coords = [
                [round(float(fr_obj["lat"]), 5), round(float(fr_obj["lon"]), 5)],
                [round(float(to_obj["lat"]), 5), round(float(to_obj["lon"]), 5)],
            ]
        if len(coords) > 4:
            coords = rdp_simplify(coords, epsilon=0.00025)

        legs.append(
            {
                "mode": mode,
                "product_kind": _classify_product_kind(mode, route_short),
                "emoji": MODE_EMOJI.get(mode, "🚆"),
                "route": route_short,
                "headsign": headsign,
                "from": str(fr_obj.get("name") or "Start"),
                "to": str(to_obj.get("name") or "Ziel"),
                "from_track": from_track,
                "to_track": to_track,
                "distance_m": distance_m,
                "dep_time": iso_to_local_hhmm(start_iso),
                "arr_time": iso_to_local_hhmm(end_iso),
                "duration_s": dur_s,
                "duration_str": fmt_duration(dur_s),
                "coords": coords,
            }
        )

    return _finalize_itinerary(
        start_iso=str(raw_itin.get("startTime") or ""),
        end_iso=str(raw_itin.get("endTime") or ""),
        dur_s=int(raw_itin.get("duration") or sum(l["duration_s"] for l in legs)),
        legs=legs,
        source="motis",
    )


def _finalize_itinerary(
    start_iso: str,
    end_iso: str,
    dur_s: int,
    legs: list[dict[str, Any]],
    source: str,
) -> dict[str, Any]:
    walk_s = sum(l["duration_s"] for l in legs if l["mode"] == "WALK")
    transit_indices = [i for i, l in enumerate(legs) if l["mode"] != "WALK"]
    transit_legs = [legs[i] for i in transit_indices]

    first_t_idx = transit_indices[0] if transit_indices else -1
    last_t_idx = transit_indices[-1] if transit_indices else -1

    for i, l in enumerate(legs):
        l["is_transfer"] = bool(
            l["mode"] == "WALK" and first_t_idx != -1 and first_t_idx < i < last_t_idx
        )
        if "product_kind" not in l:
            l["product_kind"] = _classify_product_kind(l["mode"], l.get("route", ""))
        l.setdefault("headsign", "")
        l.setdefault("from_track", "")
        l.setdefault("to_track", "")
        l.setdefault("distance_m", None)

    pre_walk_min = (
        max(1, int(round(legs[0]["duration_s"] / 60.0)))
        if legs and legs[0]["mode"] == "WALK" and not legs[0]["is_transfer"] and legs[0]["duration_s"] >= 60 and transit_legs
        else 0
    )
    post_walk_min = (
        max(1, int(round(legs[-1]["duration_s"] / 60.0)))
        if legs and legs[-1]["mode"] == "WALK" and not legs[-1]["is_transfer"] and legs[-1]["duration_s"] >= 60 and transit_legs
        else 0
    )

    first_transit = None
    if transit_legs:
        ft = transit_legs[0]
        first_transit = {
            "route": ft["route"] or ft["mode"].replace("_", " ").title(),
            "product_kind": ft["product_kind"],
            "mode": ft["mode"],
            "from": ft["from"],
            "from_track": ft["from_track"],
            "headsign": ft["headsign"],
            "dep_time": ft["dep_time"],
        }

    transit_badges = [
        {
            "route": l["route"] or l["mode"].replace("_", " ").title(),
            "product_kind": l["product_kind"],
            "mode": l["mode"],
        }
        for l in transit_legs
    ]

    # Proportional segments for the horizontal SBB Pearl Chain
    pearl_raw: list[dict[str, Any]] = []
    for l in legs:
        if l["mode"] == "WALK" and l["duration_s"] < 60 and len(legs) > 1:
            continue
        pearl_raw.append(
            {
                "kind": "walk" if l["mode"] == "WALK" else "transit",
                "product_kind": l["product_kind"],
                "dur_s": max(60, int(l["duration_s"])),
            }
        )
    if not pearl_raw:
        pearl_raw = [{"kind": "walk", "product_kind": "walk", "dur_s": max(60, dur_s)}]

    total_pearl_s = sum(p["dur_s"] for p in pearl_raw) or 1
    raw_ratios = [max(0.06, p["dur_s"] / total_pearl_s) for p in pearl_raw]
    ratio_sum = sum(raw_ratios) or 1.0
    pearl_segments = [
        {
            "kind": p["kind"],
            "product_kind": p["product_kind"],
            "ratio": round(r / ratio_sum, 4),
        }
        for p, r in zip(pearl_raw, raw_ratios)
    ]

    chain_parts: list[str] = []
    for l in legs:
        if l["mode"] == "WALK" and l["duration_s"] < 150 and len(legs) > 1:
            continue
        if l["mode"] == "WALK":
            chain_parts.append(f"{fmt_duration(l['duration_s'])} z'Fuess")
        else:
            label = l["route"] or l["mode"].replace("_", " ").title()
            chain_parts.append(label)

    return {
        "dep_time": iso_to_local_hhmm(start_iso),
        "arr_time": iso_to_local_hhmm(end_iso),
        "start_epoch": iso_to_epoch(start_iso),
        "end_epoch": iso_to_epoch(end_iso),
        "duration_s": dur_s,
        "duration_min": max(1, int(round(dur_s / 60.0))),
        "duration_str": fmt_duration(dur_s),
        "walk_s": walk_s,
        "walk_min": int(round(walk_s / 60.0)),
        "pre_walk_min": pre_walk_min,
        "post_walk_min": post_walk_min,
        "transfers": max(0, len(transit_legs) - 1),
        "first_transit": first_transit,
        "transit_badges": transit_badges,
        "pearl_segments": pearl_segments,
        "mode_chain": " → ".join(chain_parts) if chain_parts else "Z'Fuess",
        "legs": legs,
        "source": source,
    }


def _parse_opendata_duration(dur_str: str) -> int:
    # Format e.g. "00d00:34:00"
    m = re.match(r"(\d+)d(\d+):(\d+):(\d+)", dur_str or "")
    if not m:
        return 0
    days, hh, mm, ss = [int(x) for x in m.groups()]
    return days * 86400 + hh * 3600 + mm * 60 + ss


def _plan_via_opendata(fr_station: str, to_station: str) -> dict[str, Any] | None:
    try:
        params = urllib.parse.urlencode({"from": fr_station, "to": to_station, "limit": "3"})
        data = _http_get_json(f"{OPENDATA_CH_BASE}/v1/connections?{params}", timeout=7)
        conns = data.get("connections") or []
        if not conns:
            return None

        parsed: list[dict[str, Any]] = []
        for conn in conns:
            fr = conn.get("from") or {}
            to = conn.get("to") or {}
            start_iso = str(fr.get("departure") or "")
            end_iso = str(to.get("arrival") or "")
            dur_s = _parse_opendata_duration(str(conn.get("duration") or ""))
            legs: list[dict[str, Any]] = []
            for sec in conn.get("sections") or []:
                dep = sec.get("departure") or {}
                arr = sec.get("arrival") or {}
                journey = sec.get("journey")
                walk = sec.get("walk")
                dep_iso = str(dep.get("departure") or "")
                arr_iso = str(arr.get("arrival") or "")
                sec_dur = max(60, int(round(iso_to_epoch(arr_iso) - iso_to_epoch(dep_iso))))
                if walk and not journey:
                    sec_dur = int(walk.get("duration") or sec_dur)
                    mode = "WALK"
                    route = "Fuesswäg"
                    emoji = "🥾"
                else:
                    cat = str((journey or {}).get("category") or "").upper()
                    num = str((journey or {}).get("number") or "").strip()
                    if cat in ("T", "TRAM"):
                        mode, emoji = "TRAM", "🚋"
                    elif cat in ("B", "BUS", "NFB", "PAG"):
                        mode, emoji = "BUS", "🚌"
                    elif cat in ("BAT", "SCHIFF"):
                        mode, emoji = "FERRY", "⛴️"
                    elif cat in ("FUN", "GB", "PB", "SL", "LB"):
                        mode, emoji = "AREAL_LIFT", "🚡"
                    else:
                        mode, emoji = "RAIL", "🚆"
                    route = f"{cat}{num}".strip() if cat and num and not num.startswith(cat) else (num or cat)

                dep_st = dep.get("station") or {}
                arr_st = arr.get("station") or {}
                dep_c = dep_st.get("coordinate") or {}
                arr_c = arr_st.get("coordinate") or {}
                coords = []
                if dep_c.get("x") and dep_c.get("y") and arr_c.get("x") and arr_c.get("y"):
                    coords = [
                        [round(float(dep_c["x"]), 5), round(float(dep_c["y"]), 5)],
                        [round(float(arr_c["x"]), 5), round(float(arr_c["y"]), 5)],
                    ]

                legs.append(
                    {
                        "mode": mode,
                        "product_kind": _classify_product_kind(mode, route),
                        "emoji": emoji,
                        "route": route,
                        "headsign": str((journey or {}).get("to") or "").strip(),
                        "from": str(dep_st.get("name") or "Start"),
                        "to": str(arr_st.get("name") or "Ziel"),
                        "from_track": str(dep.get("platform") or "").strip(),
                        "to_track": str(arr.get("platform") or "").strip(),
                        "distance_m": None,
                        "dep_time": iso_to_local_hhmm(dep_iso),
                        "arr_time": iso_to_local_hhmm(arr_iso),
                        "duration_s": sec_dur,
                        "duration_str": fmt_duration(sec_dur),
                        "coords": coords,
                    }
                )
            if legs:
                parsed.append(_finalize_itinerary(start_iso, end_iso, dur_s, legs, source="opendata"))

        if not parsed:
            return None
        return min(parsed, key=lambda it: it["end_epoch"] or float("inf"))
    except Exception:
        return None


def plan_transit_now(
    fr_lat: float,
    fr_lon: float,
    to_lat: float,
    to_lon: float,
    sbb_dest_name: str | None = None,
    fr_station_name: str | None = None,
    max_walk_s: int = 2400,
) -> dict[str, Any] | None:
    """Find the earliest-arrival live ÖV itinerary from (fr_lat, fr_lon) to (to_lat, to_lon)."""
    now_epoch = time.time()
    bucket_5m = int(now_epoch // 300)
    cache_key = f"v2:{fr_lat:.4f},{fr_lon:.4f}->{to_lat:.4f},{to_lon:.4f}@{bucket_5m}:w={max_walk_s}"
    cached = GLOBAL_CACHE.get("transit_now", cache_key, ttl_seconds=180)
    if cached is not None:
        return cached

    # Very short walk shortcut (< 350m)
    direct_km = dist_km([fr_lat, fr_lon], [to_lat, to_lon])
    if direct_km < 0.35:
        walk_s = max(60, int(round(direct_km * 1000 / 1.25)))
        start_dt = datetime.datetime.now(ZURICH_TZ)
        end_dt = start_dt + datetime.timedelta(seconds=walk_s)
        res = _finalize_itinerary(
            start_iso=start_dt.isoformat(),
            end_iso=end_dt.isoformat(),
            dur_s=walk_s,
            legs=[
                {
                    "mode": "WALK",
                    "product_kind": "walk",
                    "emoji": "🥾",
                    "route": "Fuesswäg",
                    "headsign": "",
                    "from": fr_station_name or "Standort",
                    "to": sbb_dest_name or "Ziel",
                    "from_track": "",
                    "to_track": "",
                    "distance_m": int(round(direct_km * 1000)),
                    "dep_time": start_dt.strftime("%H:%M"),
                    "arr_time": end_dt.strftime("%H:%M"),
                    "duration_s": walk_s,
                    "duration_str": fmt_duration(walk_s),
                    "coords": [[round(fr_lat, 5), round(fr_lon, 5)], [round(to_lat, 5), round(to_lon, 5)]],
                }
            ],
            source="walk",
        )
        GLOBAL_CACHE.set("transit_now", cache_key, res)
        return res

    utc_iso = datetime.datetime.now(UTC_TZ).strftime("%Y-%m-%dT%H:%M:%SZ")
    url = (
        f"{MOTIS_MIRRORS[0]}/api/v1/plan?"
        f"fromPlace={fr_lat:.5f},{fr_lon:.5f}&"
        f"toPlace={to_lat:.5f},{to_lon:.5f}&"
        f"time={utc_iso}&"
        f"arriveBy=false&"
        f"numItineraries=5&"
        f"maxPreTransitTime=1800&"
        f"maxPostTransitTime={max_walk_s}"
    )

    best: dict[str, Any] | None = None
    try:
        data = _http_get_json(url, timeout=8)
        raw_itins = data.get("itineraries") or []
        if raw_itins:
            parsed = [_parse_motis_itinerary(it) for it in raw_itins]
            within_walk = [it for it in parsed if it["walk_s"] <= max_walk_s]
            pool = within_walk if within_walk else parsed
            soon = [it for it in pool if it["start_epoch"] <= now_epoch + 3600]
            if soon:
                pool = soon
            best = min(pool, key=lambda it: (it["end_epoch"], it["transfers"], it["walk_s"]))
    except Exception:
        best = None

    if best is None and fr_station_name and sbb_dest_name:
        best = _plan_via_opendata(fr_station_name, sbb_dest_name)

    if best is not None and best.get("source") != "opendata":
        GLOBAL_CACHE.set("transit_now", cache_key, best)
    return best
