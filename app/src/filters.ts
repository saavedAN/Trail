import type { FeatureKind, TrailSummary } from "./types";
import { milesBetween, type LonLat } from "./geo";

export type SortKey = "popular" | "distance" | "length" | "gain" | "difficulty" | "name";

export type Filters = {
  text: string;
  difficulty: Set<TrailSummary["difficultySimple"]>;
  maxLength: number; // miles; 0 = any
  maxGain: number; // feet; 0 = any
  has: Set<FeatureKind>;
  type: "any" | "loop" | "out-and-back";
  maxDrive: number; // straight-line miles from you; 0 = any
  noFee: boolean; // no entrance or parking fee
  freeCamping: boolean;
  sort: SortKey;
};

export const defaultFilters = (): Filters => ({
  text: "", difficulty: new Set(), maxLength: 0, maxGain: 0, has: new Set(), type: "any", maxDrive: 0, noFee: false, freeCamping: false, sort: "popular",
});

export const FILTERABLE: FeatureKind[] = ["waterfall", "viewpoint", "peak", "water", "campsite", "shelter"];

/** Words for matching: lower case, no apostrophes or accents, and no plural/possessive "s" ("McAfee's" = "mcafee"). */
const words = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f’']/g, "").split(/[^a-z0-9]+/).filter(Boolean).map((w) => (w.length > 3 ? w.replace(/s$/, "") : w));
/** Small words that should not decide a match. */
const STOP = new Set(["the", "of", "and", "trail", "trailhead", "via", "mt", "mount", "mountain"]);

/**
 * How well a hike matches the search text: 0 no match, 1 matches a trail/park/lot it uses,
 * 2 every word is in the hike's name, 3 the name is exactly what was typed (ignoring "Trail" etc.).
 * Every typed word must appear somewhere; the last one may be half typed.
 */
export function matchScore(t: TrailSummary, qWords: string[]): number {
  if (!qWords.length) return 1;
  // "McAfee Knob Trail" should still find "McAfee Knob": filler words only count when they are all that was typed.
  const typed = qWords;
  const key = qWords.filter((w) => !STOP.has(w));
  if (key.length) qWords = key;
  const name = words(t.name);
  const other = words(`${t.via.join(" ")} ${t.parking.name ?? ""} ${t.area ?? ""}`);
  const has = (list: string[], w: string, i: number) => list.some((x) => x === w || (w === qWords.at(-1) && x.startsWith(w)));
  if (!qWords.every((w, i) => has(name, w, i) || has(other, w, i))) return 0;
  if (!qWords.every((w, i) => has(name, w, i))) return 1;
  const core = (l: string[]) => l.filter((w) => !STOP.has(w)).join(" ");
  return core(name) === core(typed) ? 3 : 2;
}

export function applyFilters(all: TrailSummary[], f: Filters, me: LonLat | null) {
  const q = words(f.text.trim());
  const dist = (t: TrailSummary) => (me ? milesBetween(me, t.parking) : null);
  const match = new Map<TrailSummary, number>();
  const rows = all
    .filter((t) => {
      if (q.length) {
        const m = matchScore(t, q);
        if (!m) return false;
        match.set(t, m);
      }
      if (f.difficulty.size && !f.difficulty.has(t.difficultySimple)) return false;
      if (f.maxLength && t.lengthMi > f.maxLength) return false;
      if (f.maxGain && t.gainFt > f.maxGain) return false;
      if (f.type !== "any" && t.type !== f.type) return false;
      for (const k of f.has) if (!(t.counts[k] || t.dest === k)) return false;
      if (f.noFee && (t.fee === "entrance" || t.fee === "parking")) return false;
      if (f.freeCamping && !t.freeCamping) return false;
      if (f.maxDrive && me && (dist(t) ?? 0) > f.maxDrive) return false;
      return true;
    })
    .map((t) => ({ t, d: dist(t) }));
  const pop = (t: TrailSummary) => t.popularity ?? 0;
  const by: Record<SortKey, (a: (typeof rows)[0], b: (typeof rows)[0]) => number> = {
    // Best match to the search text first, then the best-known hikes, then the closest.
    popular: (a, b) => (match.get(b.t) ?? 0) - (match.get(a.t) ?? 0) || pop(b.t) - pop(a.t) || (a.d ?? 0) - (b.d ?? 0) || a.t.name.localeCompare(b.t.name),
    distance: (a, b) => (a.d ?? 0) - (b.d ?? 0) || a.t.name.localeCompare(b.t.name),
    length: (a, b) => a.t.lengthMi - b.t.lengthMi,
    gain: (a, b) => a.t.gainFt - b.t.gainFt,
    difficulty: (a, b) => a.t.rating - b.t.rating,
    name: (a, b) => a.t.name.localeCompare(b.t.name),
  };
  return rows.sort(by[me || f.sort !== "distance" ? f.sort : "name"]);
}
