# Muess id Sunne

E chliini, minimalistischi Webapp für d'Familie Gallmann, zum per ÖV uf em schnällschte Wäg us em Zürcher oder Schaffhuuser Hochnebel id Sunne z'cho — 100% statisch im Browser, ohni Backend.

## Lokal starte

Mit irgend emne statische HTTP-Server (z.B. Python):

```bash
python3 -m http.server 8766 --bind 127.0.0.1
```

Denn im Browser ufmache:

```
http://127.0.0.1:8766
```

## Uf GitHub Pages hoste

1. Repository uf GitHub pushe (`main` Branch).
2. Under **Settings → Pages**:
   - **Source**: `Deploy from a branch`
   - **Branch**: `main` / `/ (root)`
3. Speichere — nach ca. 1 Minute lauft d'App direkt über HTTPS (inkl. GPS uf em Handy).

## Datesource

- **MeteoSchweiz Open Data (OGD)**: Live 10-Minute-Wätterdate (`VQHA80.csv`) und Stations-Metadate (`ogd-smn`).
- **ÖV-Routing & Geokodierig**: [Transitous / MOTIS](https://transitous.org/), [transport.opendata.ch](https://transport.opendata.ch/) und [Swisstopo SearchServer](https://api3.geo.admin.ch/).
- **Charte**: Leaflet + Swisstopo Pixelkarte.

## Tests

```bash
node --test tests/core.test.mjs
```
