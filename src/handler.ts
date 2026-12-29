import type { IncomingMessage, ServerResponse } from "node:http";

import { type Alert, alertsForPoint, alertsForZones, getJson, gridForecast, StormError, USER_AGENT, zoneCentre } from "./nws.js";
import { assess, gustScore, level } from "./risk.js";
import { matchZones, normalise, splitState, type Zone } from "./zones.js";

export const ABOUT = {
  name: "Latch NWS Storm Alert",
  intent: "STORM_ALERT_GENERAL",
  description:
    "Storm and severe-weather risk for a place over the next hours. In the US it reads the National Weather Service " +
    "directly: active alerts for the place's NWS zones and the gridded forecast's peak gust and precipitation. It " +
    "understands NWS zone names as alerts write them (\"Boise Mountains area of Idaho\", \"Lower Lafourche\"). " +
    "Elsewhere it uses MET Norway's forecast winds and precipitation, and says that no official alert feed was read.",
  endpoint: "GET /storm?location=<place, NWS zone name or lat,lon>&window_hours=<1-168, default 24>",
  score: "risk_score = max(alert severity score, gust score on the Beaufort scale, precipitation score), 0 to 1; see README",
  sources: {
    us: "api.weather.gov (US National Weather Service, public domain)",
    elsewhere: "MET Norway Locationforecast 2.0 (CC BY 4.0)",
    geocoding: "OpenStreetMap Nominatim (© OpenStreetMap contributors, ODbL)",
  },
  examples: ["/storm?location=Boise%20Mountains%20area%20of%20Idaho", "/storm?location=Miami,%20Florida", "/storm?location=Lower%20Lafourche&window_hours=48", "/storm?location=Manila,%20Philippines"],
  source_code: "https://github.com/Alike001/latch-storm-nws",
};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

export function parseWindow(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 24;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|d|days?)?\s*$/i.exec(raw);
  if (!match) throw new StormError(400, "invalid_window", "window_hours must be a number of hours from 1 to 168");
  const hours = Math.round(Number(match[1]) * (match[2] && /^d/i.test(match[2]) ? 24 : 1));
  if (hours < 1 || hours > 168) throw new StormError(400, "invalid_window", "window_hours must be from 1 to 168 (NWS gridded forecasts reach 7 days)");
  return hours;
}

interface Place {
  name: string;
  short?: string;
  lat: number;
  lon: number;
  country: string;
  how: string;
}

let lastGeocode = 0;

/** "Miami, Florida, United States" rather than every administrative level OpenStreetMap knows. */
function shortPlace(p: Place): string {
  return p.short ?? p.name;
}
const geocoded = new Map<string, Place | null>();

async function geocode(query: string): Promise<Place | null> {
  const key = query.toLowerCase();
  if (geocoded.has(key)) return geocoded.get(key) ?? null;
  const coords = /^(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)$/.exec(query.trim());
  if (coords) {
    const lat = Number(coords[1]);
    const lon = Number(coords[2]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new StormError(400, "invalid_coordinates", "Latitude must be within ±90 and longitude within ±180");
    // Coordinates carry no country; NWS answers a point it covers and 404s one it does not.
    return { name: `${lat}, ${lon}`, lat, lon, country: "", how: "coordinates as given" };
  }
  const wait = lastGeocode + 1100 - Date.now(); // Nominatim usage policy: one request per second
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocode = Date.now();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&accept-language=en&q=${encodeURIComponent(query)}`;
  let hits: { name?: string; display_name: string; lat: string; lon: string; address?: Record<string, string> }[];
  try {
    const response = await fetch(url, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    hits = (await response.json()) as typeof hits;
  } catch (error) {
    throw new StormError(502, "geocoder_unreachable", `OpenStreetMap Nominatim did not answer (${(error as Error).message})`);
  }
  const hit = hits[0];
  const a = hit?.address ?? {};
  const short = hit
    ? [a.city ?? a.town ?? a.village ?? a.municipality ?? a.county ?? hit.name ?? hit.display_name.split(",")[0], a.country_code === "us" ? a.state : undefined, a.country]
        .filter((part, i, all) => part && all.indexOf(part) === i)
        .join(", ")
    : "";
  const place = hit ? { name: hit.display_name, short, lat: Number(hit.lat), lon: Number(hit.lon), country: a.country_code ?? "", how: "OpenStreetMap Nominatim" } : null;
  geocoded.set(key, place);
  return place;
}

/** Elsewhere than the US: MET Norway's forecast. Gusts are only published for the Nordic area. */
async function metWinds(lat: number, lon: number, start: number, end: number): Promise<{ gust: number | null; wind: number | null; rain: number | null; url: string }> {
  const url = `https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`;
  const doc = (await getJson(url, "MET Norway Locationforecast", "application/json")) as {
    properties?: { timeseries: { time: string; data: { instant: { details: Record<string, number> }; next_1_hours?: { details?: Record<string, number> }; next_6_hours?: { details?: Record<string, number> } } }[] };
  } | null;
  if (!doc?.properties) throw new StormError(502, "upstream_empty", "MET Norway returned no forecast");
  let gust: number | null = null;
  let wind: number | null = null;
  let rain = 0;
  let covered = start;
  for (const step of doc.properties.timeseries) {
    const t = Date.parse(step.time);
    if (t < start - 3_600_000 || t >= end) continue;
    const d = step.data.instant.details;
    if (typeof d.wind_speed_of_gust === "number") gust = Math.max(gust ?? 0, d.wind_speed_of_gust * 3.6);
    if (typeof d.wind_speed === "number") wind = Math.max(wind ?? 0, d.wind_speed * 3.6);
    if (t >= covered - 1_800_000) {
      const one = step.data.next_1_hours?.details?.precipitation_amount;
      const six = step.data.next_6_hours?.details?.precipitation_amount;
      if (typeof one === "number") {
        rain += one;
        covered = t + 3_600_000;
      } else if (typeof six === "number") {
        rain += six * (Math.min(6 * 3_600_000, end - t) / (6 * 3_600_000));
        covered = t + 6 * 3_600_000;
      }
    }
  }
  const r1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
  return { gust: r1(gust), wind: r1(wind), rain: r1(rain), url };
}

export async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "method_not_allowed" });
  if (url.pathname === "/health") return send(res, 200, { ok: true, node: process.version });
  const isStorm = url.pathname === "/storm" || url.pathname === "/api/storm";
  const isRoot = url.pathname === "/" || url.pathname === "/api" || url.pathname === "/api/index";
  if (!isStorm && !isRoot) return send(res, 404, { error: "not_found", see: "/" });
  if (isRoot && !url.searchParams.has("location")) return send(res, 200, ABOUT);

  const location = (url.searchParams.get("location") ?? url.searchParams.get("place") ?? "").trim();
  if (!location || location.length > 300) return send(res, 400, { error: "location_required", message: "Pass location, e.g. /storm?location=Miami,%20Florida" });

  try {
    const hours = parseWindow(url.searchParams.get("window_hours") ?? url.searchParams.get("hours"));
    const now = Date.now();
    const end = now + hours * 3_600_000;
    const sources: string[] = [];

    // 1. NWS zone names, unless the input is a bare single word with no state (those go to the geocoder first).
    const { rest, state } = splitState(location);
    const bare = !state && !normalise(rest).includes(" ");
    let zoneMatch = bare ? null : matchZones(location);
    let place: Place | null = null;
    if (!zoneMatch) {
      place = await geocode(location);
      if (!place && bare) zoneMatch = matchZones(location);
      if (!place && !zoneMatch) throw new StormError(404, "location_not_found", `No place or NWS zone called "${location}" was found. Add the state or country, or pass "lat,lon"`);
    }

    let alerts: Alert[] = [];
    let gust: number | null = null;
    let wind: number | null = null;
    let rain: number | null = null;
    let coverage: string;
    let resolved: Record<string, unknown>;

    if (zoneMatch) {
      const ids = zoneMatch.zones.map((z: Zone) => z.id);
      const a = await alertsForZones(ids, now, end);
      alerts = a.alerts;
      sources.push(a.url);
      const centre = await zoneCentre(zoneMatch.zones[0].id, zoneMatch.zones[0].type);
      if (centre) {
        const grid = await gridForecast(centre.lat, centre.lon, now, end).catch(() => null);
        if (grid) {
          gust = grid.peak_gust_kmh;
          rain = grid.precipitation_mm;
          sources.push(grid.source_url);
        }
      }
      coverage = "NWS alerts for the matched zones and the NWS gridded forecast at the zone's centre";
      resolved = { how: "NWS zone name", zones: zoneMatch.zones.map((z) => ({ id: z.id, name: z.name, state: z.state, type: z.type })), centre };
    } else {
      const p = place as Place;
      const inUs = p.country === "us" || p.country === "pr" || p.country === "gu" || p.country === "vi" || p.country === "as" || p.country === "mp";
      const grid = p.country === "" || inUs ? await gridForecast(p.lat, p.lon, now, end).catch(() => null) : null;
      if (grid) {
        const a = await alertsForPoint(p.lat, p.lon, now, end);
        alerts = a.alerts;
        gust = grid.peak_gust_kmh;
        rain = grid.precipitation_mm;
        sources.push(a.url, grid.source_url);
        coverage = "NWS alerts for the point and the NWS gridded forecast";
      } else {
        const met = await metWinds(p.lat, p.lon, now, end);
        gust = met.gust;
        wind = met.wind;
        rain = met.rain;
        sources.push(met.url);
        coverage = "Outside NWS coverage: MET Norway forecast winds and precipitation only. No official alert feed was read for this place.";
      }
      resolved = { how: p.how, name: p.name, lat: p.lat, lon: p.lon, country: p.country || null };
    }

    // A matched marine zone is a question about the water; anything else is about land.
    const land = !(zoneMatch && zoneMatch.zones.every((z) => z.type === "coastal" || z.type === "offshore"));
    const risk = assess(alerts, gust, rain, land);
    // Outside the US with no gusts published, sustained wind stands in at a lower weight (gusts run higher).
    if (gust === null && wind !== null) {
      const sustained = Math.round(gustScore(wind * 1.0) * 0.9 * 100) / 100;
      if (sustained > risk.risk_score) {
        Object.assign(risk, { risk_score: sustained, risk_level: level(sustained), driver: `forecast sustained wind up to ${wind} km/h (no gust forecast published)` });
      }
    }

    const where = zoneMatch ? zoneMatch.zones.map((z) => (z.state ? `${z.name}, ${z.state}` : z.name)).join("; ") : shortPlace(place as Place);
    const alertText = alerts.length
      ? `${alerts.length} NWS alert${alerts.length === 1 ? "" : "s"} in force: ${[...new Set(alerts.map((a) => a.event))].join(", ")}`
      : coverage.startsWith("Outside") ? "No official alert feed covers this place" : "No NWS alerts in force";
    const numbers = [gust !== null ? `peak gusts ${Math.round(gust)} km/h` : wind !== null ? `peak wind ${Math.round(wind)} km/h` : null, rain !== null ? `${rain} mm precipitation` : null].filter(Boolean);
    const body: Record<string, unknown> = {
      location: where,
      risk_score: risk.risk_score,
      risk_level: risk.risk_level,
      ...(gust !== null ? { peak_gust_kmh: Math.round(gust) } : {}),
      ...(rain !== null ? { precipitation_mm: rain } : {}),
      window: `${new Date(now).toISOString().slice(0, 16)}Z to ${new Date(end).toISOString().slice(0, 16)}Z (next ${hours} hours)`,
      alerts: alerts.map((a) => ({ event: a.event, severity: a.severity, ends: a.ends })),
      answer: `Storm risk for ${where}, next ${hours} hours: ${risk.risk_level.toLowerCase()} (${risk.risk_score}). ${alertText}${numbers.length ? `; ${numbers.join(", ")}` : ""}. Main driver: ${risk.driver}.`,
      source: coverage.startsWith("Outside") ? "MET Norway Locationforecast (no NWS coverage)" : "US National Weather Service (api.weather.gov)",
      ...(url.searchParams.get("detail") === "full"
        ? { driver: risk.driver, components: risk.components, wind_speed_max_kmh: wind, alerts_full: alerts, coverage, resolved, sources, served_at: new Date(now).toISOString() }
        : {}),
    };
    console.log(JSON.stringify({ location, score: risk.risk_score, alerts: alerts.length }));
    send(res, 200, body);
  } catch (error) {
    if (error instanceof StormError) return send(res, error.status, { error: error.code, message: error.message, location });
    console.error(error);
    send(res, 500, { error: "internal_error" });
  }
}
