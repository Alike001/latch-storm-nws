import { describe, expect, it } from "vitest";

import { parseWindow } from "../src/handler.js";
import { type Alert, interval } from "../src/nws.js";
import { alertScore, assess, gustScore, level, rainScore } from "../src/risk.js";
import { matchZones, splitState } from "../src/zones.js";

const ids = (q: string) => matchZones(q)?.zones.map((z) => z.id) ?? [];

describe("NWS zone names", () => {
  it("matches area descriptions the way NWS alerts write them", () => {
    expect(ids("Boise Mountains area of Idaho")).toEqual(["IDZ013"]);
    expect(ids("Lower Lafourche")).toEqual(["LAZ095"]);
    expect(ids("Simpson County, Mississippi")).toEqual(["MSZ055"]);
    expect(ids("Fresno and Kings Counties")).toEqual(["CAZ305"]);
    expect(ids("San Luis Obispo County Beaches; Santa Barbara County Central Coast Beaches")).toEqual(["CAZ340", "CAZ346"]);
    expect(ids("Miami-Dade County, FL")).toEqual(["FLC086"]);
  });

  it("keeps city questions off marine zones", () => {
    expect(matchZones("Boston, MA")).toBeNull(); // the city goes to the geocoder, not "Boston Harbor"
    expect(ids("Coastal Waters from Cape Fear NC to Little River Inlet SC out 20 nm")).toEqual(["AMZ252"]);
  });

  it("refuses to guess when a name exists in several states", () => {
    expect(matchZones("Simpson")).toBeNull(); // Kentucky and Mississippi both have one
  });

  it("does not stretch a bare word into a longer zone name", () => {
    expect(matchZones("London")).toBeNull(); // not "Northern New London", CT
  });

  it("reads states by name, after 'area of', and as codes", () => {
    expect(splitState("Boise Mountains area of Idaho")).toEqual({ rest: "boise mountains", state: "ID" });
    expect(splitState("Simpson County, Mississippi")).toEqual({ rest: "simpson county", state: "MS" });
    expect(splitState("Miami-Dade County, FL")).toEqual({ rest: "miami dade county", state: "FL" });
    expect(splitState("Coastal waters of West Virginia")).toEqual({ rest: "coastal waters", state: "WV" });
    expect(splitState("Lagos, Nigeria").state).toBeNull();
  });
});

const alert = (severity: string, certainty = "Likely", urgency = "Expected"): Alert => ({
  event: "Test", severity, certainty, urgency, headline: null, area: "", onset: null, ends: null, sender: "NWS", id: "",
});

describe("risk score", () => {
  it("orders alert severities and adjusts for certainty", () => {
    expect(alertScore(alert("Extreme", "Observed", "Immediate"))).toBe(1);
    expect(alertScore(alert("Severe"))).toBeCloseTo(0.85);
    expect(alertScore(alert("Severe", "Possible"))).toBeCloseTo(0.7);
    expect(alertScore(alert("Minor", "Possible"))).toBeCloseTo(0.2);
  });

  it("uses Beaufort gust bands and rain bands", () => {
    expect(gustScore(120)).toBe(0.95); // hurricane force
    expect(gustScore(90)).toBe(0.75); // storm
    expect(gustScore(62)).toBe(0.45); // gale
    expect(gustScore(25)).toBe(0); // a breezy day is not a storm
    expect(gustScore(45)).toBe(0.1);
    expect(gustScore(null)).toBe(0);
    expect(rainScore(120)).toBe(0.8);
    expect(rainScore(30)).toBe(0.4);
    expect(rainScore(0)).toBe(0);
    expect(rainScore(3)).toBe(0);
  });

  it("takes the strongest signal and names it", () => {
    const quiet = assess([], 20, 0);
    expect(quiet.risk_score).toBe(0);
    expect(quiet.risk_level).toBe("LOW");
    const windy = assess([alert("Minor", "Possible")], 95, 5);
    expect(windy.risk_score).toBe(0.75);
    expect(windy.driver).toMatch(/gusts up to 95/);
    const warned = assess([alert("Extreme", "Observed", "Immediate")], 40, 5);
    expect(warned.risk_level).toBe("SEVERE");
    expect(level(0.5)).toBe("MODERATE");
    expect(level(0.1)).toBe("LOW");
  });

  it("halves marine advisories for a land place, not for a marine zone", () => {
    const smallCraft = { ...alert("Minor", "Likely"), event: "Small Craft Advisory" };
    expect(assess([smallCraft], 30, 0).risk_score).toBe(0.18);
    expect(assess([smallCraft], 30, 0, false).risk_score).toBe(0.35);
  });
});

describe("NWS time intervals", () => {
  it("parses validTime durations", () => {
    const [s, e] = interval("2026-12-29T15:00:00+00:00/PT2H");
    expect(e - s).toBe(2 * 3_600_000);
    const [a, b] = interval("2026-12-29T00:00:00+00:00/P1DT6H");
    expect(b - a).toBe(30 * 3_600_000);
    expect(() => interval("nonsense")).toThrow();
  });

  it("parses window_hours", () => {
    expect(parseWindow(null)).toBe(24);
    expect(parseWindow("2 days")).toBe(48);
    expect(() => parseWindow("200")).toThrow();
  });
});
