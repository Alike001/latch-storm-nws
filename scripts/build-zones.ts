// Builds data/zones.json, a compact index of every NWS zone name, from api.weather.gov/zones.
// Run: npx tsx scripts/build-zones.ts
import { writeFileSync } from "node:fs";

const UA = "latch-storm-nws/1.0 (+https://github.com/Alike001/latch-storm-nws)";
const TYPES = ["forecast", "county", "fire", "coastal", "offshore"] as const;

const zones: [string, string, string, string][] = [];
for (const type of TYPES) {
  const response = await fetch(`https://api.weather.gov/zones?type=${type}`, { headers: { "user-agent": UA, accept: "application/geo+json" } });
  if (!response.ok) throw new Error(`zones ${type}: HTTP ${response.status}`);
  const body = (await response.json()) as { features: { properties: { id: string; name: string; state: string | null } }[] };
  for (const { properties: p } of body.features) zones.push([p.id, p.name, p.state ?? "", type]);
  console.log(type, body.features.length);
}
writeFileSync(
  new URL("../data/zones.json", import.meta.url),
  JSON.stringify({ source: "https://api.weather.gov/zones", fetched_at: new Date().toISOString(), fields: ["id", "name", "state", "type"], zones }),
);
console.log("total", zones.length);
