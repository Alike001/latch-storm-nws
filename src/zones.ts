// Matches place descriptions written the way NWS alerts write them ("Boise Mountains area of Idaho",
// "Simpson County, Mississippi", "Lower Lafourche") to NWS zone ids.
import { readFileSync } from "node:fs";

export interface Zone {
  id: string;
  name: string;
  state: string;
  type: string;
}

const STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO", connecticut: "CT",
  delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA", hawaii: "HI", idaho: "ID", illinois: "IL",
  indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE",
  nevada: "NV", "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC",
  "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI",
  "south carolina": "SC", "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "puerto rico": "PR", guam: "GU",
  "american samoa": "AS", "virgin islands": "VI", "us virgin islands": "VI", "northern mariana islands": "MP",
};
const CODES = new Set(Object.values(STATES));
// Prefer public forecast zones, then counties, then fire-weather and marine zones.
const TYPE_RANK: Record<string, number> = { forecast: 0, county: 1, fire: 2, coastal: 3, offshore: 4 };

let index: Zone[] | null = null;

const WATER = /\b(waters?|harbor|harbour|bay|sound|coastal|offshore|nm|lake|strait|channel|gulf|inlet|ocean|sea)\b/;

export function zones(): Zone[] {
  if (!index) {
    const raw = JSON.parse(readFileSync(new URL("../data/zones.json", import.meta.url), "utf8")) as { zones: [string, string, string, string][] };
    index = raw.zones.map(([id, name, state, type]) => ({ id, name, state, type }));
  }
  return index;
}

export function normalise(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/\bst\.?\s/g, "saint ")
    .replace(/\bmt\.?\s/g, "mount ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Pulls a trailing or embedded US state ("…, Mississippi", "… area of Idaho", "… ID") out of a phrase. */
export function splitState(phrase: string): { rest: string; state: string | null } {
  const text = normalise(phrase);
  const names = Object.keys(STATES).sort((a, b) => b.length - a.length);
  for (const name of names) {
    const pattern = new RegExp(`(?:^|\\s)(?:in |of |area of |portions of |parts of )?${name}$`);
    if (pattern.test(text)) return { rest: text.replace(pattern, "").trim(), state: STATES[name] };
  }
  const code = /\s([a-z]{2})$/.exec(text);
  if (code && CODES.has(code[1].toUpperCase())) return { rest: text.slice(0, -3).trim(), state: code[1].toUpperCase() };
  return { rest: text, state: null };
}

function strip(text: string): string {
  return text
    .replace(/\b(the )?(area|areas|vicinity|region)$/, "")
    .replace(/\b(county|counties|parish|parishes|borough|census area)\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ZoneMatch {
  zones: Zone[];
  matched: string[];
  state: string | null;
}

/**
 * Finds the zones a description names. A description may list several areas separated by ";" (as alert
 * areaDesc does). Exact name matches win; otherwise a zone whose name contains the phrase, or the reverse.
 */
export function matchZones(description: string): ZoneMatch | null {
  const parts = description.split(/;|\n/).map((p) => p.trim()).filter(Boolean);
  const found = new Map<string, Zone>();
  const matched: string[] = [];
  let lastState: string | null = null;

  for (const part of parts) {
    const { rest, state } = splitState(part);
    const st: string | null = state ?? lastState;
    lastState = st;
    const phrase = strip(rest);
    if (phrase.length < 3) continue;
    const pool = zones().filter((z) => !st || z.state === st || z.state === "");
    const name = (z: Zone) => strip(normalise(z.name));
    const ranked = (list: Zone[]) => list.sort((a, b) => (TYPE_RANK[a.type] ?? 9) - (TYPE_RANK[b.type] ?? 9));

    let hits = ranked(pool.filter((z) => name(z) === phrase && (WATER.test(phrase) || (z.type !== "coastal" && z.type !== "offshore"))));
    // Containment ("Fresno and Kings" inside "West Side of Fresno and Kings Counties") only when the phrase is
    // specific: a state was given or it has at least two words. A bare "London" must not become New London, CT.
    if (hits.length === 0 && phrase.length >= 5 && phrase.includes(" ")) {
      // Marine zones only when the question is about water: "Boston, MA" is the city, not Boston Harbor.
      const water = WATER.test(phrase);
      hits = ranked(pool.filter((z) => (water || (z.type !== "coastal" && z.type !== "offshore")) && ` ${name(z)} `.includes(` ${phrase} `)));
      if (hits.length > 6) hits = []; // too vague to trust, e.g. "north"
    }
    if (hits.length === 0) continue;
    // Several states share a zone name ("Simpson" is in KY and MS): without a state, refuse to guess.
    const states = new Set(hits.map((z) => z.state));
    if (!st && states.size > 1) continue;
    // Keep the best-ranked type, plus same-named zones of other types (a county and its fire zone).
    const best = hits.filter((z) => z.type === hits[0].type).slice(0, 3);
    for (const zone of best) found.set(zone.id, zone);
    matched.push(part);
  }
  if (found.size === 0) return null;
  return { zones: [...found.values()], matched, state: lastState };
}
