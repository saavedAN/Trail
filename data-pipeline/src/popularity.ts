// How well known a hike is, from open data only (no AllTrails). Worked out once at build time so search works offline.
//
// Signals:
//  - Wikipedia readership: yearly page views of the articles for the places a hike goes to (a peak, falls, overlook)
//    and the named trails it uses. OpenStreetMap links places to Wikipedia/Wikidata with `wikipedia`/`wikidata` tags.
//  - Hand-picked classics in regions.ts.
//  - The trailhead: a real, mapped lot (bigger is better) beats a roadside pull-off.
//  - National park units draw more visitors.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const CACHE = path.resolve(import.meta.dirname, "../.cache/wiki.json");
const MAX_AGE_DAYS = 25;
// Generic client name (Wikimedia asks automated clients to identify themselves).
const UA = { "User-Agent": "TrailDataBuild/1.0 (open-data hiking map, monthly batch job on GitHub Actions)", "Api-User-Agent": "TrailDataBuild/1.0" };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Fetch politely: on 429/5xx wait (Retry-After, else 2, 4, 8… s) and try again, up to 6 times. */
async function politeFetch(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: UA });
    if ((res.status !== 429 && res.status < 500) || attempt >= 5) return res;
    const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** attempt;
    await sleep(Math.min(wait, 60_000));
  }
}

/** A Wikipedia/Wikidata link as OSM writes it: "Q12345" or "en:Article title". */
export type WikiRef = string;

/** Turns OSM tags into a WikiRef (English Wikipedia article first, else Wikidata id). */
export function wikiRef(t: Record<string, string>): WikiRef | undefined {
  if (t.wikipedia?.startsWith("en:")) return t.wikipedia;
  if (/^Q\d+$/.test(t.wikidata ?? "")) return t.wikidata;
  return undefined;
}

type Cache = { fetched: string; titles: Record<string, string | null>; views: Record<string, number> };

/** Yearly English Wikipedia page views for each ref (0 when there is no article). Never throws: offline builds get 0s. */
export async function pageViews(refs: Iterable<WikiRef>): Promise<Map<WikiRef, number>> {
  let cache: Cache = { fetched: new Date().toISOString(), titles: {}, views: {} };
  if (existsSync(CACHE)) {
    try {
      const c: Cache = JSON.parse(await readFile(CACHE, "utf8"));
      if (Date.now() - Date.parse(c.fetched) < MAX_AGE_DAYS * 864e5) cache = c;
    } catch { /* rebuild */ }
  }
  const all = [...new Set(refs)];
  const out = new Map<WikiRef, number>();
  let failed = 0;
  try {
    // 1. Wikidata ids -> English article titles, 50 at a time, one request at a time.
    const qids = all.filter((r) => /^Q\d+$/.test(r) && !(r in cache.titles));
    for (let i = 0; i < qids.length; i += 50) {
      const ids = qids.slice(i, i + 50);
      const url = `https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&maxlag=5&props=sitelinks&sitefilter=enwiki&ids=${ids.join("|")}`;
      try {
        const res = await politeFetch(url);
        if (!res.ok) { failed += ids.length; continue; }
        const j: any = await res.json();
        if (j.error) { failed += ids.length; continue; }
        for (const id of ids) cache.titles[id] = j.entities?.[id]?.sitelinks?.enwiki?.title ?? null;
      } catch { failed += ids.length; }
      await sleep(200);
    }
    const titleOf = (r: WikiRef) => (r.startsWith("en:") ? r.slice(3) : cache.titles[r] ?? null);
    // 2. Page views over the last 12 full months.
    const now = new Date();
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0));
    const start = new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth() + 1, 1));
    const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, "");
    const titles = [...new Set(all.map(titleOf).filter((t): t is string => !!t && !(t in cache.views)))];
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < titles.length) {
        const title = titles[next++];
        const art = encodeURIComponent(title.replace(/ /g, "_"));
        const url = `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/${art}/monthly/${ymd(start)}00/${ymd(end)}00`;
        try {
          const res = await politeFetch(url);
          if (res.status === 404) { cache.views[title] = 0; continue; }
          if (!res.ok) { failed++; continue; }
          const j: any = await res.json();
          cache.views[title] = (j.items ?? []).reduce((s: number, it: any) => s + (it.views ?? 0), 0);
        } catch { failed++; }
      }
    }));
    for (const r of all) { const t = titleOf(r); out.set(r, t ? cache.views[t] ?? 0 : 0); }
    await mkdir(path.dirname(CACHE), { recursive: true });
    await writeFile(CACHE, JSON.stringify(cache));
    const withViews = [...out.values()].filter((v) => v > 0).length;
    console.log(`Wikipedia: ${all.length} linked places and trails, ${withViews} with page views${failed ? `, ${failed} lookups failed` : ""}`);
  } catch (e) {
    console.log(`Wikipedia page views unavailable (${(e as Error).message}); ranking without them`);
  }
  return out;
}

export type PopularityInput = {
  /** Wikipedia link of the place the hike goes to. */
  destRef: WikiRef | null;
  /** Wikipedia links of named places on the hike (including the destination). */
  placeRefs: WikiRef[];
  /** Wikipedia refs for named trails the hike uses. */
  trailRefs: WikiRef[];
  curated: boolean;
  /** "lot": mapped parking lot; "trailhead": mapped trailhead without a lot; "roadside": where the trail meets a road. */
  start: "lot" | "trailhead" | "roadside";
  /** Parking spaces (from `capacity`, else estimated from the lot's mapped area). */
  spaces?: number;
  lotNamed: boolean;
  nationalPark: boolean;
  dest: string | null;
};

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));
/** 1k views a year = 10 points, 10k = 20, 100k = 30, 1M = 40. */
const viewPts = (v: number) => (v > 0 ? clamp(10 * Math.log10(v / 100), 0, 40) : 0);

/** Score from 0 to 100. */
export function popularity(h: PopularityInput, views: Map<WikiRef, number>): number {
  const v = (r: WikiRef) => views.get(r) ?? 0;
  // The destination counts in full; a famous place the hike only passes counts for less.
  const place = Math.max(h.destRef ? viewPts(v(h.destRef)) : 0, ...h.placeRefs.map((r) => viewPts(v(r)) * 0.7));
  // Trails count for less: a long trail's article is not about this particular hike.
  const trail = Math.max(0, ...h.trailRefs.map((r) => viewPts(v(r)) * 0.6));
  let s = Math.max(place, trail);
  // Linked to Wikidata at all means someone thought the place notable.
  if (!s && (h.destRef || h.placeRefs.length || h.trailRefs.length)) s = 5;
  if (h.curated) s += 25;
  if (h.start === "lot") s += 6;
  else if (h.start === "trailhead") s += 3;
  if (h.lotNamed) s += 3;
  if (h.spaces) s += clamp(5 * Math.log2(h.spaces / 5), 0, 10); // 10 spaces = 5 points, 20+ = 10
  if (h.nationalPark) s += 6;
  if (h.dest === "waterfall" || h.dest === "viewpoint") s += 4;
  return Math.round(clamp(s, 0, 100));
}
