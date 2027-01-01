// weekly-events: finds this week's family events near every town Parent Chat
// covers and saves them to public.local_events.
//
// Runs every Monday from 05:00 UTC from pg_cron, in three parts five minutes
// apart (see the weekly_local_events migrations). It can also be run by hand:
//
//   select net.http_post(
//     url := (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_url'),
//     headers := jsonb_build_object('Content-Type','application/json','x-cron-secret',
//       (select decrypted_secret from vault.decrypted_secrets where name = 'weekly_events_cron_secret')),
//     body := '{"dry_run":true}'::jsonb, timeout_milliseconds := 150000);
//
// dry_run returns what it found without saving anything (read the answer
// from net._http_response). The x-cron-secret header is checked against
// the weekly_events_cron_secret Vault secret, so only the database can run it.
//
// Sources (each is used only when its key is set as a function secret):
//   SERPAPI_KEY       Google's own "Events" search results, via SerpApi.
//                     One search per town per week, plus a second one for the
//                     towns in EXTRA_SEARCH_TOWNS (54 a week, about 235 a month).
//   TICKETMASTER_KEY  Ticketmaster Discovery API (free key, family events only).
// Always used (no key needed):
//   VENUES            Eventbrite's kids and family listings and allevents.in's
//                     local listings for Crawley and Mid Sussex, read for
//                     their schema.org event data (an iCal feed also works).
//                     A dry run lists what each page gave, with a sample.
// Provided by Supabase automatically:
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  addDays, categorise, eventKey, findPostcode, haversineMiles, isAdultsOnly, isForFamilies,
  mondayOf, overlapsWeek, parseGoogleWhen, eventsFromHtml, eventsFromIcs,
} from "./parse.ts";

// Keep in step with townCoords in index.html.
const TOWNS: Record<string, [number, number]> = {
  "Hurstpierpoint": [50.9310, -0.1858], "Billingshurst": [51.0210, -0.4460], "Whitesmith": [50.9020, 0.1290],
  "Eastbourne": [50.7684, 0.2901], "Leatherhead": [51.2977, -0.3280], "Godstone": [51.2409, -0.0637],
  "Nutfield": [51.2306, -0.1300], "Ditchling": [50.9107, -0.1128], "Woking": [51.3407, -0.6035],
  "Furners Green": [51.0193, 0.0357], "Firle": [50.8474, 0.0763], "Hailsham": [50.8628, 0.2669],
  "Alfriston": [50.8058, 0.1618], "Epsom": [51.3339, -0.2686], "Medway": [51.3990, 0.4680],
  "Chessington": [51.3592, -0.2985], "Romsey": [50.9670, -1.5480], "Windsor": [51.4839, -0.6044],
  "Crawley": [51.1092, -0.1872], "Lingfield": [51.1801, -0.0104], "Worthing": [50.8114, -0.3729],
  "Chichester": [50.8365, -0.7791], "Ashford": [51.1465, 0.8726], "Arundel": [50.8546, -0.5559],
  "Bracknell": [51.4136, -0.7500], "Henfield": [50.9280, -0.2680], "Ringmer": [50.8850, 0.0700],
  "Brighton": [50.8225, -0.1372], "Hastings": [50.8552, 0.5730], "Littlehampton": [50.8080, -0.5420],
  "Hayling Island": [50.7840, -0.9800], "Burgess Hill": [50.9550, -0.1310], "Haywards Heath": [51.0016, -0.1030],
  "East Grinstead": [51.1280, -0.0090], "Handcross": [51.0330, -0.2270], "Ardingly": [51.0570, -0.0940],
  "Uckfield": [50.9700, 0.0900], "Bodiam": [51.0010, 0.5460], "Hove": [50.8288, -0.1663],
  "Southwater": [51.0290, -0.3660], "Chailey": [50.9520, -0.0850], "Amberley": [50.9020, -0.5440],
  "Newhaven": [50.7880, 0.0550], "Cowfold": [50.9750, -0.2820], "Horsham": [51.0630, -0.3270],
  "Lancing": [50.8270, -0.3230], "Horley": [51.1730, -0.1670], "Angmering": [50.8180, -0.4780],
  "Shoreham-by-Sea": [50.8350, -0.2740], "Lewes": [50.8712, 0.0098],
};

type Row = {
  source: string; external_key: string; title: string; description: string | null;
  start_date: string; end_date: string; time_label: string | null;
  venue: string | null; address: string | null; town: string;
  lat: number | null; lng: number | null; url: string | null; image_url: string | null;
  category: string; week_start: string;
};

const clip = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : null) || null;

// ---------- Google Events via SerpApi ----------
// Search words, with {town} swapped for the town's name. Dry runs can try
// other wording by sending "query" (and "chips") in the request body.
const DEFAULT_QUERY = "family events in {town}, UK";
const DEFAULT_CHIPS = "date:week";

// Google lists few family events for these towns, so they get a second,
// general search ("events in <town>") and only the family listings from it
// are kept. Each adds one search a week.
const EXTRA_SEARCH_TOWNS: Record<string, string> = {
  "Crawley": "events in Crawley, West Sussex",
  "Haywards Heath": "events in Haywards Heath, West Sussex",
  "Burgess Hill": "events in Burgess Hill, West Sussex",
  "East Grinstead": "events in East Grinstead, West Sussex",
};

// `log` collects what each search returned before filtering; dry runs send
// it back so a run that finds little can be explained.
async function fromGoogle(town: string, weekStart: string, key: string, log: unknown[], query = DEFAULT_QUERY, chips = DEFAULT_CHIPS, familiesOnly = false): Promise<Row[]> {
  const params = new URLSearchParams({
    engine: "google_events",
    q: query.replaceAll("{town}", town),
    gl: "uk", hl: "en", api_key: key,
  });
  if (chips) params.set("htichips", chips);
  const res = await fetch(`https://serpapi.com/search.json?${params}`);
  if (!res.ok) throw new Error(`SerpApi ${town}: HTTP ${res.status}`);
  const json = await res.json();
  log.push({
    town, query: params.get("q"), found: (json.events_results || []).length, note: json.error || null,
    dates: (json.events_results || []).slice(0, 5).map((e: { date?: unknown }) => e.date),
  });
  const rows: Row[] = [];
  for (const ev of json.events_results || []) {
    const when = parseGoogleWhen(ev.date?.start_date, ev.date?.when, weekStart);
    if (!when || !overlapsWeek(when.start, when.end, weekStart)) continue;
    const address = Array.isArray(ev.address) ? ev.address.join(", ") : clip(ev.address, 300);
    const venue = clip(ev.venue?.name, 160) || (Array.isArray(ev.address) ? clip(ev.address[0], 160) : null);
    const title = clip(ev.title, 200);
    if (!title || isAdultsOnly(title, ev.description)) continue;
    if (familiesOnly && !isForFamilies(title, ev.description, venue)) continue;
    rows.push({
      source: "google_events",
      external_key: eventKey("g", title, when.start, venue),
      title,
      description: clip(ev.description, 600),
      start_date: when.start, end_date: when.end, time_label: clip(when.time, 80),
      venue, address, town, lat: null, lng: null,
      url: clip(ev.link, 600) || clip(ev.ticket_info?.[0]?.link, 600),
      image_url: clip(ev.thumbnail, 600) || clip(ev.image, 600),
      category: categorise(title, ev.description, venue),
      week_start: weekStart,
    });
  }
  return rows;
}

// ---------- Ticketmaster ----------
async function fromTicketmaster(town: string, [lat, lng]: [number, number], weekStart: string, key: string): Promise<Row[]> {
  const params = new URLSearchParams({
    apikey: key, latlong: `${lat},${lng}`, radius: "10", unit: "miles",
    countryCode: "GB", classificationName: "family", size: "100", sort: "date,asc",
    startDateTime: `${weekStart}T00:00:00Z`, endDateTime: `${addDays(weekStart, 7)}T00:00:00Z`,
  });
  const res = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${params}`);
  if (!res.ok) throw new Error(`Ticketmaster ${town}: HTTP ${res.status}`);
  const json = await res.json();
  const rows: Row[] = [];
  for (const ev of json._embedded?.events || []) {
    const start = ev.dates?.start?.localDate;
    if (!start) continue;
    const v = ev._embedded?.venues?.[0] || {};
    const title = clip(ev.name, 200);
    if (!title || isAdultsOnly(title, ev.info)) continue;
    const address = [v.address?.line1, v.city?.name, v.postalCode].filter(Boolean).join(", ") || null;
    const genre = [ev.classifications?.[0]?.segment?.name, ev.classifications?.[0]?.genre?.name].join(" ");
    rows.push({
      source: "ticketmaster",
      external_key: eventKey("tm", title, start, v.name),
      title, description: clip(ev.info || ev.pleaseNote, 600),
      start_date: start, end_date: start,
      time_label: ev.dates?.start?.localTime ? ev.dates.start.localTime.slice(0, 5) : null,
      venue: clip(v.name, 160), address, town,
      lat: v.location ? Number(v.location.latitude) : null,
      lng: v.location ? Number(v.location.longitude) : null,
      url: clip(ev.url, 600),
      image_url: clip(ev.images?.find((i: { ratio?: string }) => i.ratio === "16_9")?.url || ev.images?.[0]?.url, 600),
      category: categorise(title, genre, ev.info),
      week_start: weekStart,
    });
  }
  return rows;
}

// ---------- Venue and listings pages ----------
// Google lists few family events around Crawley and Mid Sussex, so the
// what's-on pages there are read directly. `town` is the town an event is
// filed under; `at` places events that carry no map position of their own;
// `familiesOnly` keeps only listings that read as being for children or
// families (for theatres and general listings).
type Venue = { name: string; url: string; town: string; at?: [number, number]; familiesOnly?: boolean };
// Eventbrite's own "kids" and "family" listings mix in nights out and events
// across the South East, so only family listings within 10 miles are kept.
// Also tried and left out, because their pages carry no readable event data,
// refuse the request or list only nights out: West Sussex libraries, The
// Hawth, Tilgate Park, Wakehurst, Nymans, Borde Hill, the Bluebell Railway,
// Chequer Mead (28 Dec 2026); Skiddle, Ents24, Visit Brighton, Experience
// West Sussex, Day Out With The Kids, Family Grapevine, Mid Sussex and
// Crawley council events pages (1 Jan 2027).
const eb = (slug: string, town: string): Venue[] => [
  { name: `Eventbrite kids, ${town}`, url: `https://www.eventbrite.co.uk/d/united-kingdom--${slug}/kids--events--this-week/`, town, familiesOnly: true },
  { name: `Eventbrite kids p2, ${town}`, url: `https://www.eventbrite.co.uk/d/united-kingdom--${slug}/kids--events--this-week/?page=2`, town, familiesOnly: true },
  { name: `Eventbrite family, ${town}`, url: `https://www.eventbrite.co.uk/d/united-kingdom--${slug}/family-and-education--events--this-week/`, town, familiesOnly: true },
];
const VENUES: Venue[] = [
  ...eb("crawley", "Crawley"), ...eb("haywards-heath", "Haywards Heath"),
  ...eb("burgess-hill", "Burgess Hill"), ...eb("east-grinstead", "East Grinstead"),
  // allevents.in lists local groups and classes (toddler groups, stay and
  // play, workshops) that the big ticket sites miss. Its pages for Hassocks,
  // Hurstpierpoint, Lindfield, Cuckfield, Crawley, Horsham and Copthorne were
  // empty or missing on 1 Jan 2027.
  { name: "allevents Haywards Heath", url: "https://allevents.in/haywards-heath/all", town: "Haywards Heath", familiesOnly: true },
  { name: "allevents Burgess Hill", url: "https://allevents.in/burgess-hill/all", town: "Burgess Hill", familiesOnly: true },
  { name: "allevents East Grinstead", url: "https://allevents.in/east-grinstead/all", town: "East Grinstead", familiesOnly: true },
  { name: "allevents Horley", url: "https://allevents.in/horley/all", town: "Horley", familiesOnly: true },
];
const VENUE_RADIUS_MILES = 10;

async function fromVenue(v: Venue, weekStart: string, log: unknown[]): Promise<Row[]> {
  let status = 0, bytes = 0, blocks = 0, found = 0, inWeek = 0;
  const rows: Row[] = [];
  const sample: string[] = [];
  try {
    const res = await fetch(v.url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; ParentChatEvents/1.0; +https://parent-chat.co.uk)", accept: "text/html,text/calendar;q=0.9,*/*;q=0.8" },
      signal: AbortSignal.timeout(20000),
    });
    status = res.status;
    const text = res.ok ? await res.text() : "";
    bytes = text.length;
    let events;
    if (/^\s*BEGIN:VCALENDAR/.test(text)) events = eventsFromIcs(text);
    else ({ blocks, events } = eventsFromHtml(text));
    found = events.length;
    for (const ev of events) {
      if (!overlapsWeek(ev.start, ev.end, weekStart)) continue;
      inWeek++;
      if (sample.length < 6) sample.push(`${ev.start} ${ev.title}`.slice(0, 80));
      if (isAdultsOnly(ev.title, ev.description)) continue;
      if (v.familiesOnly && !isForFamilies(ev.title, ev.description)) continue;
      const venue = clip(ev.venue, 160) || (v.at ? v.name : null);
      const lat = ev.lat ?? (v.at && !findPostcode(ev.address) ? v.at[0] : null);
      const lng = ev.lng ?? (v.at && !findPostcode(ev.address) ? v.at[1] : null);
      rows.push({
        source: "venue",
        external_key: eventKey("v", ev.title, ev.start, venue),
        title: clip(ev.title, 200)!, description: clip(ev.description, 600),
        start_date: ev.start, end_date: ev.end, time_label: clip(ev.time, 80),
        venue, address: clip(ev.address, 300), town: v.town,
        lat, lng,
        url: clip(ev.url, 600) || v.url, image_url: clip(ev.image, 600),
        category: categorise(ev.title, ev.description, venue),
        week_start: weekStart,
      });
    }
  } catch (e) {
    log.push({ venue: v.name, error: String(e).slice(0, 200) });
    return rows;
  }
  log.push({ venue: v.name, status, bytes, blocks, found, inWeek, kept: rows.length, sample });
  return rows;
}

// ---------- Where is it? ----------
// Postcodes in the address are looked up on postcodes.io (free, no key).
// Anything without one is placed at the centre of the town that found it.
async function placeRows(rows: Row[]) {
  const need = [...new Set(rows.filter(r => r.lat === null).map(r => findPostcode(r.address)).filter(Boolean))] as string[];
  const found = new Map<string, [number, number]>();
  for (let i = 0; i < need.length; i += 100) {
    try {
      const res = await fetch("https://api.postcodes.io/postcodes", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postcodes: need.slice(i, i + 100) }),
      });
      const json = await res.json();
      for (const r of json.result || []) {
        if (r.result) found.set(r.query.toUpperCase(), [r.result.latitude, r.result.longitude]);
      }
    } catch (e) { console.error("postcodes.io failed", e); }
  }
  for (const r of rows) {
    if (r.lat !== null && r.lng !== null) continue;
    const pc = findPostcode(r.address);
    const at = (pc && found.get(pc)) || TOWNS[r.town];
    r.lat = at[0]; r.lng = at[1];
  }
}

// Run `fn` over `items`, a few at a time.
async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

Deno.serve(async (req) => {
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const candidate = req.headers.get("x-cron-secret") || "";
  // The check is retried once: on 28 Dec one of several calls at the same
  // moment was refused although it sent the right secret.
  let { data: allowed } = await sb.rpc("weekly_events_secret_ok", { candidate });
  if (allowed !== true) ({ data: allowed } = await sb.rpc("weekly_events_secret_ok", { candidate }));
  if (allowed !== true) return new Response("Not allowed", { status: 401 });
  const body = await req.json().catch(() => ({}));
  const dryRun = !!body.dry_run;
  const onlyTowns: string[] | null = Array.isArray(body.towns) ? body.towns.filter((t: string) => TOWNS[t]) : null;
  const weekStart = body.week_start && /^\d{4}-\d{2}-\d{2}$/.test(body.week_start) ? body.week_start : mondayOf(new Date());

  const query = dryRun && typeof body.query === "string" && body.query.includes("{town}") ? body.query : DEFAULT_QUERY;
  const chips = dryRun && typeof body.chips === "string" ? body.chips : DEFAULT_CHIPS;

  const serpKey = body.venues_only ? undefined : Deno.env.get("SERPAPI_KEY");
  const tmKey = body.venues_only ? undefined : Deno.env.get("TICKETMASTER_KEY");

  // A run of all 50 towns takes longer than an Edge Function may run, so the
  // Monday job calls this in parts: {"part":1,"parts":3} does every third town.
  const parts = Number.isInteger(body.parts) && body.parts > 1 ? body.parts : 1;
  const part = Number.isInteger(body.part) && body.part >= 1 && body.part <= parts ? body.part : 1;
  const towns = body.venues_only ? [] : onlyTowns || Object.keys(TOWNS).filter((_, i) => i % parts === part - 1);
  const errors: string[] = [];
  const searchLog: unknown[] = [];
  const batches = await pool(towns, 8, async (town) => {
    const rows: Row[] = [];
    if (serpKey) { try { rows.push(...await fromGoogle(town, weekStart, serpKey, searchLog, query, chips)); } catch (e) { errors.push(String(e)); } }
    if (serpKey && EXTRA_SEARCH_TOWNS[town] && !body.query) {
      try { rows.push(...await fromGoogle(town, weekStart, serpKey, searchLog, EXTRA_SEARCH_TOWNS[town], DEFAULT_CHIPS, true)); }
      catch (e) { errors.push(String(e)); }
    }
    if (tmKey) { try { rows.push(...await fromTicketmaster(town, TOWNS[town], weekStart, tmKey)); } catch (e) { errors.push(String(e)); } }
    return rows;
  });
  // Venue pages are read in part 1 of the Monday job (or when a run names
  // one of their towns, or asks for "venues_only").
  const venueLog: unknown[] = [];
  const wantVenues = body.venues_only || (onlyTowns ? onlyTowns.some((t) => VENUES.some((v) => v.town === t)) : part === 1);
  if (wantVenues) {
    const list = onlyTowns && !body.venues_only ? VENUES.filter((v) => onlyTowns.includes(v.town)) : VENUES;
    batches.push(...await pool(list, 6, (v) => fromVenue(v, weekStart, venueLog)));
  }

  // The same event turns up in the searches of neighbouring towns: keep the
  // copy found by the town nearest to it.
  const placed = batches.flat();
  await placeRows(placed);
  const all = placed.filter((r) => r.source !== "venue" ||
    haversineMiles(r.lat!, r.lng!, TOWNS[r.town][0], TOWNS[r.town][1]) <= VENUE_RADIUS_MILES);
  const byKey = new Map<string, Row>();
  for (const r of all) {
    const prev = byKey.get(r.external_key);
    const d = (x: Row) => haversineMiles(x.lat!, x.lng!, TOWNS[x.town][0], TOWNS[x.town][1]);
    if (!prev || d(r) < d(prev)) byKey.set(r.external_key, r);
  }
  const rows = [...byKey.values()];

  if (dryRun) return Response.json({ week_start: weekStart, count: rows.length, errors, searches: searchLog, venues: venueLog, rows });

  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from("local_events").upsert(rows.slice(i, i + 500), { onConflict: "external_key" });
    if (error) return Response.json({ error: error.message, errors }, { status: 500 });
  }
  // Clear out listings that finished more than a week ago.
  await sb.from("local_events").delete().lt("end_date", addDays(weekStart, -7));

  return Response.json({ week_start: weekStart, saved: rows.length, errors, venues: venueLog });
});
