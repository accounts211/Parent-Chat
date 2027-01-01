// Pure helpers for the weekly-events function: no network, no Deno APIs,
// so they can be checked on their own.

export type Category =
  | "baby" | "festive" | "shows" | "arts" | "outdoors"
  | "sport" | "learning" | "markets" | "other";

// Checked in order: the first group with a matching word wins, so the more
// specific groups (baby & toddler, festive) come before the broad ones.
const CATEGORY_WORDS: [Category, RegExp][] = [
  ["baby", /\b(baby|babies|toddlers?|under[- ]?(5|fives?|3s?)|pre-?school|rhyme ?time|sensory|bumps?|buggy|newborn|mini ?music)\b/i],
  ["festive", /\b(christmas|xmas|santa|father christmas|grotto|elves?|elf|nativity|carols?|panto(mime)?|new year|easter|halloween|pumpkins?|bonfire|fireworks?|valentines?|half[- ]term)\b/i],
  ["shows", /\b(theatre|theater|show|musical|concert|gig|live music|orchestra|choir|puppets?|magic(ian)?|circus|cinema|film|screening|movie|comedy|ballet|opera|storyteller|performance|picturehouse|playhouse|dome|press night|aladdin|cinderella|bubble ?show|stick man|gruffalo)\b/i],
  ["arts", /\b(crafts?|crafty|art|arts|painting|paint|drawing|pottery|clay|lego|build|making|maker|workshop|story ?time|stories|library|book|reading|sewing|knit)\b/i],
  ["sport", /\b(swim(ming)?|football|rugby|cricket|tennis|parkrun|junior parkrun|run|running|races?|sports?|gym|gymnastics|climbing|skate|skating|ice rink|cycling|bike|yoga|dance class|martial|karate|trampoline)\b/i],
  ["outdoors", /\b(walks?|nature|wildlife|farm|park|gardens?|trail|beach|forest|woods?|woodland|outdoors?|bird|bug hunt|pond|nature reserve|country park|picnic|camping)\b/i],
  ["learning", /\b(museum|science|stem|history|historic|exhibition|gallery|talk|lecture|coding|robots?|dinosaurs?|planetarium|heritage|castle|discovery)\b/i],
  ["markets", /\b(market|fair|fayre|fete|fête|festival|car boot|craft fair|food fest|street party|open day|sale)\b/i],
];

// Listings a parents' site shouldn't show: nights out and adults-only events.
const ADULTS_ONLY = /\b(bar ?crawl|pub ?crawl|shots|club night|nightclub|club entry|over[- ]?(18|21|25|30|40)s?|adults? only|singles|speed dating|cocktails?|wine tasting|beer festival|rave|burlesque|strip|drag brunch|hen party|stag|quiz night|pub quiz|open mic|karaoke|comedy club|tribute night|ladies night)\b|\b18\+/i;

export function isAdultsOnly(...texts: (string | null | undefined)[]): boolean {
  return ADULTS_ONLY.test(texts.filter(Boolean).join(" "));
}

// Words that show a listing is meant for children or families. Used to pick
// the family events out of a general "events in <town>" search.
const FOR_FAMILIES = /\b(kids?|children|child|childrens|family|families|baby|babies|toddlers?|junior|juniors|youth|teens?|rhyme ?time|story ?time|storytime|panto(mime)?|santa|grotto|elves|puppets?|soft play|half[- ]term|holiday club|ages? \d|under[- ]?\d+s?|aladdin|cinderella|snow white|peter pan|jack and the beanstalk|gruffalo|stick man|lego|messy play|sensory|stay (and|&|n) play|stay ?& ?play|playgroup|play group|toddler group|parent and (baby|toddler|child)|mums?|mummy|little ones|tots|wigglers|under ?(1|2|3|4|5)s)\b/i;

export function isForFamilies(...texts: (string | null | undefined)[]): boolean {
  return FOR_FAMILIES.test(texts.filter(Boolean).join(" "));
}

export function categorise(...texts: (string | null | undefined)[]): Category {
  const text = texts.filter(Boolean).join(" ");
  for (const [cat, re] of CATEGORY_WORDS) if (re.test(text)) return cat;
  return "other";
}

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11,
};

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(iso: string, n: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return isoDate(d);
}

/** The Monday (as YYYY-MM-DD) of the week that `now` falls in, in UK time. */
export function mondayOf(now: Date): string {
  const ukDay = new Date(now.toLocaleString("en-US", { timeZone: "Europe/London" }));
  const iso = `${ukDay.getFullYear()}-${String(ukDay.getMonth() + 1).padStart(2, "0")}-${String(ukDay.getDate()).padStart(2, "0")}`;
  const dow = (ukDay.getDay() + 6) % 7; // Monday = 0
  return addDays(iso, -dow);
}

// "Dec 27" or "27 Dec" → a date in the year that puts it closest to the week.
function monthDayToIso(month: number, day: number, weekStart: string): string {
  const ref = new Date(weekStart + "T00:00:00Z");
  let best = "";
  let bestGap = Infinity;
  for (const y of [ref.getUTCFullYear() - 1, ref.getUTCFullYear(), ref.getUTCFullYear() + 1]) {
    const d = new Date(Date.UTC(y, month, day));
    const gap = Math.abs(d.getTime() - ref.getTime());
    if (gap < bestGap) { bestGap = gap; best = isoDate(d); }
  }
  return best;
}

const MONTH_DAY = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.? (\d{1,2})\b|\b(\d{1,2}) (jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\b/gi;

/**
 * Reads Google Events' date fields, e.g.
 *   start_date "Dec 27", when "Sat, Dec 27, 10 AM – 4 PM GMT"
 *   when "Fri, Dec 26, 10 AM – Sun, Jan 4, 4 PM"
 * and returns the first and last day, plus the times for a one-day event.
 */
export function parseGoogleWhen(
  startDate: string | undefined,
  when: string | undefined,
  weekStart: string,
): { start: string; end: string; time: string | null } | null {
  const dates: string[] = [];
  for (const src of [startDate || "", when || ""]) {
    for (const m of src.matchAll(MONTH_DAY)) {
      const mon = (m[1] || m[4]).toLowerCase().slice(0, 3);
      const day = Number(m[2] || m[3]);
      if (MONTHS[mon] !== undefined && day >= 1 && day <= 31) {
        dates.push(monthDayToIso(MONTHS[mon], day, weekStart));
      }
    }
  }
  if (!dates.length) return null;
  const start = dates[0];
  const end = dates.reduce((a, b) => (b > a ? b : a), start);
  let time: string | null = null;
  if (when) {
    if (end === start) {
      // Drop the weekday and date, keep the times: "10 AM – 4 PM".
      time = when
        .replace(/^\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s*/i, "")
        .replace(MONTH_DAY, "")
        .replace(/^[\s,]+/, "")
        .replace(/\s+(GMT|BST|UTC)(\+\d+)?$/i, "")
        .trim() || null;
    }
    // Events running over several days get no time label: the page shows
    // their date range instead.
  }
  return { start, end, time };
}

/** True when an event running start..end touches the 7 days from weekStart. */
export function overlapsWeek(start: string, end: string, weekStart: string): boolean {
  return end >= weekStart && start <= addDays(weekStart, 6);
}

const UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2})\b/i;
export function findPostcode(text: string | null | undefined): string | null {
  const m = (text || "").match(UK_POSTCODE);
  return m ? m[1].toUpperCase().replace(/\s+/, " ") : null;
}

export function eventKey(source: string, title: string, start: string, venue: string | null | undefined): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return `${source}:${norm(title)}|${start}|${norm(venue || "")}`;
}

export function haversineMiles(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 3958.8, toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ---------- Venue pages ----------
// Most venue and ticketing sites describe their events with schema.org
// "Event" data in <script type="application/ld+json"> blocks (that is what
// Google reads for its own event listings). Some also offer an iCal feed.

export type PageEvent = {
  title: string; description: string | null; start: string; end: string; time: string | null;
  venue: string | null; address: string | null; lat: number | null; lng: number | null;
  url: string | null; image: string | null;
};

const EVENT_TYPE = /event$/i; // Event, TheaterEvent, ChildrensEvent, MusicEvent...

const decodeEntities = (s: string) => s
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&#8217;|&rsquo;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;|&#160;/g, " ").replace(/&#8211;|&ndash;/g, "-");
const plain = (s: unknown) => typeof s === "string" ? decodeEntities(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() || null : null;

// "2026-12-29T10:30:00+00:00" -> date "2026-12-29", time "10:30". Dates are
// taken as written (venues write their own local time).
function splitIso(v: unknown): { date: string; time: string | null } | null {
  if (typeof v !== "string") return null;
  const m = v.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return null;
  const time = m[2] && !(m[2] === "00" && m[3] === "00") ? `${m[2]}:${m[3]}` : null;
  return { date: m[1], time };
}

function collect(node: unknown, out: Record<string, unknown>[], depth = 0) {
  if (!node || typeof node !== "object" || depth > 6) return;
  if (Array.isArray(node)) { for (const n of node) collect(n, out, depth + 1); return; }
  const o = node as Record<string, unknown>;
  const types = ([] as unknown[]).concat(o["@type"] ?? []).map(String);
  if (types.some((t) => EVENT_TYPE.test(t)) && o.startDate) out.push(o);
  for (const k of ["@graph", "itemListElement", "item", "subEvent", "event", "events", "mainEntity"]) {
    if (o[k]) collect(o[k], out, depth + 1);
  }
}

function fromLd(o: Record<string, unknown>): PageEvent | null {
  const s = splitIso(o.startDate);
  if (!s) return null;
  const e = splitIso(o.endDate) || s;
  const title = plain(o.name);
  if (!title) return null;
  const loc = ([] as unknown[]).concat(o.location ?? [])[0] as Record<string, unknown> | undefined;
  const addr = loc?.address;
  const address = typeof addr === "string" ? plain(addr)
    : addr && typeof addr === "object"
      ? [(addr as Record<string, unknown>).streetAddress, (addr as Record<string, unknown>).addressLocality, (addr as Record<string, unknown>).postalCode]
        .map(plain).filter(Boolean).join(", ") || null
      : null;
  const geo = loc?.geo as Record<string, unknown> | undefined;
  const lat = geo ? Number(geo.latitude) : NaN, lng = geo ? Number(geo.longitude) : NaN;
  const img = ([] as unknown[]).concat(o.image ?? [])[0];
  return {
    title, description: plain(o.description), start: s.date, end: e.date < s.date ? s.date : e.date,
    time: e.date === s.date && s.time ? (e.time && e.time !== s.time ? `${s.time} - ${e.time}` : s.time) : null,
    venue: plain(loc?.name), address,
    lat: Number.isFinite(lat) && lat !== 0 ? lat : null, lng: Number.isFinite(lng) && lng !== 0 ? lng : null,
    url: typeof o.url === "string" ? o.url : null,
    image: typeof img === "string" ? img : (img && typeof img === "object" && typeof (img as Record<string, unknown>).url === "string") ? (img as Record<string, string>).url : null,
  };
}

/** Every schema.org Event in a page's JSON-LD blocks, plus how many blocks there were. */
export function eventsFromHtml(html: string): { blocks: number; events: PageEvent[] } {
  const raw: Record<string, unknown>[] = [];
  let blocks = 0;
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    blocks++;
    try { collect(JSON.parse(m[1].trim()), raw); } catch { /* a broken block: skip it */ }
  }
  return { blocks, events: raw.map(fromLd).filter(Boolean) as PageEvent[] };
}

/** Events in an iCal (.ics) feed. Repeating events are not expanded. */
export function eventsFromIcs(ics: string): PageEvent[] {
  const lines = ics.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out: PageEvent[] = [];
  let cur: Record<string, string> | null = null;
  const unescape = (s: string) => s.replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").trim();
  const when = (v: string | undefined) => {
    const m = (v || "").match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2}))?/);
    return m ? { date: `${m[1]}-${m[2]}-${m[3]}`, time: m[4] && !(m[4] === "00" && m[5] === "00") ? `${m[4]}:${m[5]}` : null } : null;
  };
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = {}; continue; }
    if (line === "END:VEVENT" && cur) {
      const s = when(cur.DTSTART), title = cur.SUMMARY && unescape(cur.SUMMARY);
      if (s && title) {
        let e = when(cur.DTEND) || s;
        // An all-day DTEND is the day after the last day.
        if (cur.DTEND && !/T/.test(cur.DTEND) && e.date > s.date) e = { date: addDays(e.date, -1), time: null };
        out.push({
          title, description: cur.DESCRIPTION ? unescape(cur.DESCRIPTION).slice(0, 600) : null,
          start: s.date, end: e.date < s.date ? s.date : e.date,
          time: e.date === s.date && s.time ? (e.time && e.time !== s.time ? `${s.time} - ${e.time}` : s.time) : null,
          venue: cur.LOCATION ? unescape(cur.LOCATION).split(",")[0] : null,
          address: cur.LOCATION ? unescape(cur.LOCATION) : null, lat: null, lng: null,
          url: cur.URL || null, image: null,
        });
      }
      cur = null; continue;
    }
    if (cur) { const i = line.indexOf(":"); if (i > 0) cur[line.slice(0, i).split(";")[0].toUpperCase()] = line.slice(i + 1); }
  }
  return out;
}
