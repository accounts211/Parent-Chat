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
const ADULTS_ONLY = /\b(bar ?crawl|pub ?crawl|shots|club night|nightclub|club entry|over[- ]?(18|21|25|30|40)s?|adults? only|singles|speed dating|cocktails?|wine tasting|beer festival|rave|burlesque|strip|drag brunch|hen party|stag)\b|\b18\+/i;

export function isAdultsOnly(...texts: (string | null | undefined)[]): boolean {
  return ADULTS_ONLY.test(texts.filter(Boolean).join(" "));
}

// Words that show a listing is meant for children or families. Used to pick
// the family events out of a general "events in <town>" search.
const FOR_FAMILIES = /\b(kids?|children|child|childrens|family|families|baby|babies|toddlers?|junior|juniors|youth|teens?|rhyme ?time|story ?time|storytime|panto(mime)?|santa|grotto|elves|puppets?|soft play|half[- ]term|holiday club|ages? \d|under[- ]?\d+s?|aladdin|cinderella|snow white|peter pan|jack and the beanstalk|gruffalo|stick man|lego|messy play|sensory)\b/i;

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
