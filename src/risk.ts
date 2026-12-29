// A transparent storm-risk score: the larger of what official alerts say and what the forecast numbers say.
import type { Alert } from "./nws.js";

const SEVERITY: Record<string, number> = { Extreme: 0.95, Severe: 0.8, Moderate: 0.55, Minor: 0.3, Unknown: 0.3 };

export function alertScore(alert: Alert): number {
  let score = SEVERITY[alert.severity] ?? 0.3;
  // A warning that is happening or expected counts for more than a possible one.
  if (alert.certainty === "Observed" || alert.certainty === "Likely") score += 0.05;
  if (alert.urgency === "Immediate") score += 0.05;
  if (alert.certainty === "Possible" || alert.certainty === "Unlikely") score -= 0.1;
  return Math.min(1, Math.max(0, score));
}

/** Gust bands follow the Beaufort scale: gale 62, strong gale 75, storm 89, violent storm 103, hurricane force 118 km/h. */
export function gustScore(kmh: number | null): number {
  if (kmh === null) return 0;
  if (kmh >= 118) return 0.95;
  if (kmh >= 103) return 0.85;
  if (kmh >= 89) return 0.75;
  if (kmh >= 75) return 0.6;
  if (kmh >= 62) return 0.45;
  if (kmh >= 50) return 0.3;
  // Below 40 km/h (Beaufort 6 and under) gusts carry no storm risk; 40-50 ramps from 0 to 0.2.
  if (kmh >= 40) return Math.round(((kmh - 40) / 10) * 0.2 * 100) / 100;
  return 0;
}

export function rainScore(mm: number | null): number {
  if (mm === null) return 0;
  if (mm >= 100) return 0.8;
  if (mm >= 50) return 0.6;
  if (mm >= 25) return 0.4;
  if (mm >= 10) return 0.2;
  if (mm >= 5) return Math.round(((mm - 5) / 5) * 0.15 * 100) / 100;
  return 0;
}

/** The intent's own grades: LOW, MODERATE, HIGH, SEVERE. */
export function level(score: number): "LOW" | "MODERATE" | "HIGH" | "SEVERE" {
  if (score >= 0.85) return "SEVERE";
  if (score >= 0.6) return "HIGH";
  if (score >= 0.3) return "MODERATE";
  return "LOW";
}

// Marine products describe the water, not the land a city question is about.
const MARINE = /small craft|marine|gale warning|storm warning|hurricane force wind warning|special marine|brisk wind|hazardous seas|rip current|beach hazards|high surf|coastal flood statement|low water/i;

export function isMarine(alert: Alert): boolean {
  return MARINE.test(alert.event);
}

export interface RiskBreakdown {
  risk_score: number;
  risk_level: ReturnType<typeof level>;
  driver: string;
  components: { alerts: number; gusts: number; precipitation: number };
}

export function assess(alerts: Alert[], gustKmh: number | null, rainMm: number | null, land = true): RiskBreakdown {
  const weight = (a: Alert) => (land && isMarine(a) ? 0.5 : 1) * alertScore(a);
  const top = [...alerts].sort((a, b) => weight(b) - weight(a))[0];
  const components = {
    alerts: top ? Math.round(weight(top) * 100) / 100 : 0,
    gusts: gustScore(gustKmh),
    precipitation: rainScore(rainMm),
  };
  const score = Math.round(Math.max(components.alerts, components.gusts, components.precipitation) * 100) / 100;
  let driver = "no active alerts and no strong wind or heavy rain in the forecast";
  if (score > 0) {
    if (components.alerts === score && top) driver = `${top.event} (${top.severity.toLowerCase()} severity, ${top.certainty.toLowerCase()})`;
    else if (components.gusts === score) driver = `forecast gusts up to ${gustKmh} km/h`;
    else driver = `forecast precipitation of ${rainMm} mm`;
  }
  return { risk_score: score, risk_level: level(score), driver, components };
}
