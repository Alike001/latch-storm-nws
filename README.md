# Latch NWS Storm Alert

A [Telegraph](https://anjoman.ai) Miner for **`STORM_ALERT_GENERAL`**: *is there an active or upcoming storm, high wind or severe-weather risk at this place?*

## Why it exists

Telegraph's storm questions often name places the way **National Weather Service alerts** do: "Boise Mountains area of Idaho", "Lower Lafourche", "San Luis Obispo County Beaches; Santa Barbara County Central Coast Beaches", "Simpson County, Mississippi". These are NWS forecast zones, not towns. Geocoders can't find them, and on 2026-12-29 the scoring logs showed several storm Miners failing exactly these questions with "could not be found as a place".

This Miner bundles an index of **all 12,350 NWS zones** (`data/zones.json`, built from `api.weather.gov/zones` by `scripts/build-zones.ts`) and resolves those names to zone ids first. It then reads the NWS directly:

1. **Alerts:** `api.weather.gov/alerts/active?zone=…`, every alert in force during the window. Non-weather alerts (child abduction, law enforcement, tests) are dropped.
2. **Forecast numbers:** the NWS gridded forecast at the zone's centre gives the peak wind gust (km/h) and the total precipitation (mm) over the window.

City names ("Miami, Florida") and `lat,lon` go through OpenStreetMap Nominatim, then the same NWS point alerts and grid. Outside NWS coverage, it scores MET Norway forecast winds and precipitation, and `coverage` says that no official alert feed was read.

- **Live:** https://latch-storm-nws.vercel.app
- **Hosting:** Vercel serverless (Node.js 22).

## The score

`risk_score` (0–1) is the largest of three components; `answer` names the one that won (`driver` and `components` under `&detail=full`):

| Component | Rule |
|---|---|
| Alerts | NWS severity: Extreme 0.95, Severe 0.8, Moderate 0.55, Minor 0.3. +0.05 if Observed/Likely, +0.05 if Immediate, −0.1 if only Possible |
| Gusts | Beaufort bands: hurricane force ≥118 km/h 0.95, violent storm ≥103 0.85, storm ≥89 0.75, strong gale ≥75 0.6, gale ≥62 0.45, ≥50 0.3, 40–50 ramps 0–0.2, under 40 km/h 0 |
| Precipitation | ≥100 mm 0.8, ≥50 0.6, ≥25 0.4, ≥10 0.2, 5–10 ramps 0–0.15, under 5 mm 0 |

`risk_level` uses the intent's grades: LOW < 0.3 ≤ MODERATE < 0.6 ≤ HIGH < 0.85 ≤ SEVERE. A marine-only advisory (Small Craft, Gale Warning, …) counts half for a land place. City names never match marine zones unless the question names water ("harbor", "coastal waters", …).

The default answer is short: the intent's fields, the alerts, the source and one plain sentence in `answer`. Add `&detail=full` for the components, raw alerts and every source URL.

## Try it

```bash
curl -s "https://latch-storm-nws.vercel.app/storm?location=Boise%20Mountains%20area%20of%20Idaho" | jq '{location, risk_score, risk_level, answer}'
curl -s "https://latch-storm-nws.vercel.app/storm?location=Miami,%20Florida&window_hours=48" | jq
```

Results on 2026-12-29 at about 15:40 UTC:

| Location asked | Resolved to | Score | Driver |
|---|---|---|---|
| Boise Mountains area of Idaho | NWS zone IDZ013 | 0.70 high | Winter Storm Watch |
| San Luis Obispo County Beaches; Santa Barbara County Central Coast Beaches | CAZ340 + CAZ346 | 0.60 moderate | Wind Advisory, High Surf Warning; gusts 87 km/h |
| Fresno and Kings Counties | CAZ305 | 0.70 high | Wind Advisory, Flood Watch |
| Lower Lafourche | LAZ095 | 0.10 none | no alerts, gusts 20 km/h |
| Miami, Florida | Nominatim, NWS point | 0.15 low | gusts 30 km/h |
| Manila, Philippines | Nominatim, MET Norway | 0.09 none | outside NWS coverage |

## Refusals

| Input | Status | `error` |
|---|---|---|
| No place or zone found | 404 | `location_not_found` |
| A zone name shared by several states, with no state given ("Simpson") | falls through to the geocoder, otherwise 404 | |
| `window_hours` outside 1–168 | 400 | `invalid_window` |
| NWS or MET unreachable | 502 | `upstream_unreachable` / `upstream_error` |

## Limits

- Outside the US, no official warnings are read. The score rests on forecast wind and rain only, and `coverage` says so. MET Norway publishes gusts only for the Nordic area; elsewhere sustained wind stands in at a lower weight.
- A zone's forecast is taken at the mean of its boundary points, which is one grid cell for a whole zone.
- The zone index is a snapshot (`fetched_at` in the file). NWS changes zones rarely; rebuild with `npx tsx scripts/build-zones.ts`.

## Run and test

```bash
npm install
npm test          # zone matching, score, interval parsing
npm run serve     # local server on :3000
```

## Data

- US National Weather Service, `api.weather.gov`: US government work, public domain.
- MET Norway Locationforecast: CC BY 4.0.
- Geocoding © OpenStreetMap contributors (ODbL).

## On Telegraph

- **Miner 7724** on the Telegraph network (Ethereum Sepolia testnet), floor price $0.01 test USDC.
- Live endpoint: [https://latch-storm-nws.vercel.app/storm](https://latch-storm-nws.vercel.app/storm), hosted on Vercel.
- Validation by Telegraph's own validator:
  - `STORM_ALERT_GENERAL`: **Approved**, passed 4 of 5 graded questions; needed 3 (2026-12-29 15:32 UTC).
  Check it yourself: `curl https://devnode.telegraphprotocol.com/api/miners/7724/validation`
- Bought through Telegraph MCP: receipt `0xb19e6b37…a97a61`, recorded in [`evidence/part2-mcp/2026-12-31T07-15-45-260Z-miners-paid.json`](https://github.com/Alike001/latch/blob/main/evidence/part2-mcp/2026-12-31T07-15-45-260Z-miners-paid.json).
- Part of [Latch](https://github.com/Alike001/latch), Telegraph Season II Part 2. The demo video and every Miner's results are in [`docs/PART2_SUBMISSION.md`](https://github.com/Alike001/latch/blob/main/docs/PART2_SUBMISSION.md).

## Licence

Code: MIT.
