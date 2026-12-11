#!/usr/bin/env python3
"""Zero-dependency HTTP server for Muess id Sunne."""

from __future__ import annotations

import argparse
import http.server
import json
import os
import socketserver
import traceback
import urllib.parse
from typing import Any

from meteoswiss import start_background_forecast_loader
from spots import CURATED_SPOTS
from sun_finder import find_sun_escape
from transit_router import geocode_suggestions, reverse_geocode

STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class SunEscapeHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=STATIC_DIR, **kwargs)

    def _send_json(self, status_code: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        qs = urllib.parse.parse_qs(parsed.query)

        if parsed.path == "/api/health":
            self._send_json(200, {"status": "ok"})
            return

        if parsed.path == "/api/geocode":
            q = (qs.get("q") or [""])[0]
            try:
                suggestions = geocode_suggestions(q, limit=7)
                self._send_json(200, {"status": "ok", "suggestions": suggestions})
            except Exception as e:
                self._send_json(500, {"status": "error", "message": str(e)})
            return

        if parsed.path == "/api/reverse-geocode":
            try:
                lat = float((qs.get("lat") or [""])[0])
                lon = float((qs.get("lon") or [""])[0])
                place = reverse_geocode(lat, lon)
                self._send_json(200, {"status": "ok", "place": place})
            except Exception as e:
                self._send_json(400, {"status": "error", "message": str(e)})
            return

        if parsed.path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/escape":
            try:
                length = int(self.headers.get("Content-Length") or 0)
                raw_body = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
                payload = json.loads(raw_body)
                lat = float(payload["lat"])
                lon = float(payload["lon"])
                label = payload.get("label")
                force_search = bool(payload.get("force_search", False))
                simulate_fog = bool(payload.get("simulate_fog", False))

                result = find_sun_escape(
                    lat=lat,
                    lon=lon,
                    label=label,
                    force_search=force_search,
                    simulate_fog=simulate_fog,
                )
                self._send_json(200, {"status": "ok", "data": result})
            except KeyError as e:
                self._send_json(400, {"status": "error", "message": f"Fählendi Koordinate: {e}"})
            except Exception as e:
                traceback.print_exc()
                self._send_json(500, {"status": "error", "message": str(e)})
            return

        self._send_json(404, {"status": "error", "message": f"Unbekannte Endpoint {parsed.path}"})


def main() -> None:
    parser = argparse.ArgumentParser(description="Muess id Sunne — Swiss Fog Escape Server")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8766, help="Port to listen on (default: 8766)")
    args = parser.parse_args()

    target_coords = [(float(s["lat"]), float(s["lon"])) for s in CURATED_SPOTS]
    start_background_forecast_loader(target_coords)

    with ThreadingHTTPServer((args.host, args.port), SunEscapeHandler) as httpd:
        print(f"☀️  Muess id Sunne lauft uf http://{args.host}:{args.port}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nServer wird abgstellt...")


if __name__ == "__main__":
    main()
