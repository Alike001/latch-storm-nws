// National Weather Service API (api.weather.gov): active alerts and gridded forecasts. US public domain data.

export class StormError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const USER_AGENT = "latch-storm-nws/1.0 (+https://github.com/Alike001/latch-storm-nws)";
const BASE = "https://api.weather.gov";

export async function getJson(url: string, what: string, accept = "application/geo+json"): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": USER_AGENT, accept }, signal: AbortSignal.timeout(9000) });
  } catch (error) {
    throw new StormError(502, "upstream_unreachable", `${what} did not respond (${(error as Error).name})`);
  }
  if (response.status === 404) return null;
  if (!response.ok) throw new StormError(502, "upstream_error", `${what} returned HTTP ${response.status}`);
  return response.json();
}

export interface Alert {
  event: string;
  severity: string;
  certainty: string;
  urgency: string;
  headline: string | null;
  area: string;
  onset: string | null;
  ends: string | null;
  sender: string;
  id: string;
}

// Alerts about people or infrastructure rather than weather do not describe storm risk.
const NOT_WEATHER = /abduction|law enforcement|telephone|test message|administrative|hazardous materials|nuclear|radiological|civil (danger|emergency)|shelter in place|evacuation|local area emergency|blue alert/i;

function toAlerts(body: unknown, windowStart: number, windowEnd: number): Alert[] {
  const features = ((body as { features?: { properties: Record<string, string | null> }[] })?.features ?? []).map((f) => f.properties);
  return features
    .filter((p) => !NOT_WEATHER.test(p.event ?? ""))
    .filter((p) => {
      // Keep alerts in force at some point of the window.
      const onset = Date.parse(p.onset ?? p.effective ?? "") || windowStart;
      const ends = Date.parse(p.ends ?? p.expires ?? "") || windowEnd;
      return onset <= windowEnd && ends >= windowStart;
    })
    .map((p) => ({
      event: p.event ?? "Alert",
      severity: p.severity ?? "Unknown",
      certainty: p.certainty ?? "Unknown",
      urgency: p.urgency ?? "Unknown",
      headline: p.headline ?? null,
      area: p.areaDesc ?? "",
      onset: p.onset ?? null,
      ends: p.ends ?? p.expires ?? null,
      sender: p.senderName ?? "NWS",
      id: p.id ?? "",
    }));
}

export async function alertsForZones(ids: string[], windowStart: number, windowEnd: number): Promise<{ alerts: Alert[]; url: string }> {
  const url = `${BASE}/alerts/active?zone=${ids.join(",")}`;
  return { alerts: toAlerts(await getJson(url, "NWS alerts"), windowStart, windowEnd), url };
}

export async function alertsForPoint(lat: number, lon: number, windowStart: number, windowEnd: number): Promise<{ alerts: Alert[]; url: string }> {
  const url = `${BASE}/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`;
  return { alerts: toAlerts(await getJson(url, "NWS alerts"), windowStart, windowEnd), url };
}

const ZONE_PATH: Record<string, string> = { forecast: "forecast", county: "county", fire: "fire", coastal: "coastal", offshore: "offshore" };

/** A representative point for a zone: the mean of its outer-ring vertices (good enough to pick a forecast grid cell). */
export async function zoneCentre(id: string, type: string): Promise<{ lat: number; lon: number } | null> {
  const body = (await getJson(`${BASE}/zones/${ZONE_PATH[type] ?? "forecast"}/${id}`, "NWS zone")) as {
    geometry?: { type: string; coordinates: number[][][] | number[][][][] } | null;
  } | null;
  const geometry = body?.geometry;
  if (!geometry) return null;
  const rings = geometry.type === "MultiPolygon" ? (geometry.coordinates as number[][][][]).map((p) => p[0]) : [(geometry.coordinates as number[][][])[0]];
  const ring = rings.sort((a, b) => b.length - a.length)[0];
  if (!ring?.length) return null;
  const lon = ring.reduce((s, c) => s + c[0], 0) / ring.length;
  const lat = ring.reduce((s, c) => s + c[1], 0) / ring.length;
  return { lat, lon };
}

/** Parses an ISO 8601 interval "2026-12-29T15:00:00+00:00/PT2H" into [start, end) in ms. */
export function interval(validTime: string): [number, number] {
  const [startText, duration] = validTime.split("/");
  const start = Date.parse(startText);
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(duration ?? "");
  if (!m || Number.isNaN(start)) throw new Error(`bad validTime ${validTime}`);
  const ms = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 60_000;
  return [start, start + ms];
}

export interface GridSummary {
  peak_gust_kmh: number | null;
  precipitation_mm: number | null;
  source_url: string;
  office: string;
}

type Layer = { uom?: string; values?: { validTime: string; value: number | null }[] };

/** Peak gust and total precipitation for the window from the NWS gridded forecast at a point. */
export async function gridForecast(lat: number, lon: number, windowStart: number, windowEnd: number): Promise<GridSummary | null> {
  const point = (await getJson(`${BASE}/points/${lat.toFixed(4)},${lon.toFixed(4)}`, "NWS points")) as { properties?: { forecastGridData?: string; gridId?: string } } | null;
  const gridUrl = point?.properties?.forecastGridData;
  if (!gridUrl) return null;
  const grid = (await getJson(gridUrl, "NWS gridded forecast")) as { properties?: { windGust?: Layer; quantitativePrecipitation?: Layer } } | null;
  if (!grid?.properties) return null;

  const gusts = grid.properties.windGust;
  let peak: number | null = null;
  for (const v of gusts?.values ?? []) {
    const [s, e] = interval(v.validTime);
    if (e > windowStart && s < windowEnd && typeof v.value === "number") peak = Math.max(peak ?? 0, v.value);
  }
  if (peak !== null && gusts?.uom && !gusts.uom.endsWith("km_h-1")) throw new StormError(502, "unexpected_unit", `NWS wind gust unit ${gusts.uom}`);

  const rain = grid.properties.quantitativePrecipitation;
  let total: number | null = null;
  for (const v of rain?.values ?? []) {
    const [s, e] = interval(v.validTime);
    const overlap = Math.min(e, windowEnd) - Math.max(s, windowStart);
    if (overlap > 0 && typeof v.value === "number") total = (total ?? 0) + v.value * (overlap / (e - s));
  }
  if (total !== null && rain?.uom && !rain.uom.endsWith(":mm")) throw new StormError(502, "unexpected_unit", `NWS precipitation unit ${rain.uom}`);

  return {
    peak_gust_kmh: peak === null ? null : Math.round(peak * 10) / 10,
    precipitation_mm: total === null ? null : Math.round(total * 10) / 10,
    source_url: gridUrl,
    office: point?.properties?.gridId ?? "",
  };
}
