# Muess id Sunne

E chliini, minimalistischi Webapp für d'Familie Gallmann, zum per ÖV uf em schnällschte Wäg us em Zürcher oder Schaffhuuser Hochnebel id Sunne z'cho.

## Lokal starte

Ohni irgendwelchi Dependencies (nur Python 3):

```bash
python3 server.py
```

Denn im Browser ufmache:

```
http://127.0.0.1:8766
```

## Datesource

- **MeteoSchweiz Open Data (OGD)**: Live 10-Minute-Wätterdate (`VQHA80.csv`), Stations-Metadate (`ogd-smn`) und stündlichi Lokalprognoose (`ogd-local-forecasting`).
- **ÖV-Routing & Geokodierig**: [Transitous / MOTIS](https://transitous.org/), [transport.opendata.ch](https://transport.opendata.ch/) und [Swisstopo SearchServer](https://api3.geo.admin.ch/).
- **Charte**: Leaflet + Swisstopo Pixelkarte / CARTO.

## Tests

```bash
python3 -m unittest discover -s tests -v
```
