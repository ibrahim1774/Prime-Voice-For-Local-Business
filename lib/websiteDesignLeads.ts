import { ensureSchema, normalizePhone, sql, twilio, twilioEnv } from "./dialer/core";
import { OWNER_ALERT_NUMBER, sendEmail } from "./setupCalls";

// primehub.dev/website-design-lead → Montivaro SMS bridge.
//
// PrimeHub's page posts the lead here (its Twilio creds live in this project);
// we text the lead the "send us your Google Business Profile / photos" opener
// from the local Twilio number, ping the owner, and remember the number so the
// inbound-SMS webhook (app/api/dialer/sms-inbound) can forward every reply and
// photo to the owner's phone — and relay the owner's texts back to the lead.

export const LEAD_SOURCE = "primehub-website-design-lead";

export interface WebsiteDesignLead {
  id: number;
  phone: string;
  name: string;
  business: string;
  can_pay: boolean;
  created_at: string;
  last_inbound_at: string | null;
}

let ready = false;
export async function ensureLeadSchema() {
  await ensureSchema();
  if (ready) return;
  await sql()`CREATE TABLE IF NOT EXISTS website_design_leads (
    id serial PRIMARY KEY,
    phone text NOT NULL,
    business text NOT NULL DEFAULT '',
    can_pay boolean NOT NULL DEFAULT true,
    source text NOT NULL DEFAULT '',
    page text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_inbound_at timestamptz,
    last_owner_reply_at timestamptz
  )`;
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT ''`;
  // The Google Business Profile they picked on the form (name, address,
  // maps link, website, rating) — PrimeHub resolves it and passes it here.
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS gbp jsonb`;
  // /barber-design-lead collects a booking link instead of a business name.
  // The link is stored raw here; `business` holds a readable shop name
  // derived from its slug, because `business` is what the duplicate check,
  // the dialer row and the inbox thread label all key on.
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS booking_link text NOT NULL DEFAULT ''`;
  // /ugc/subcreators collects things no other funnel has: the applicant's
  // social handles and a free-text paragraph about prior experience. They go
  // in one jsonb rather than three columns because nothing queries them —
  // they are read by a human in the inbox, not by the app.
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS applicant jsonb`;
  // Inbound MMS photo URLs (Twilio media), so the inbox can show them.
  await sql()`ALTER TABLE dialer_messages ADD COLUMN IF NOT EXISTS media jsonb NOT NULL DEFAULT '[]'::jsonb`;
  // Images the OWNER attaches to a reply. Twilio fetches MMS media from a
  // public URL, so the bytes have to live somewhere it can reach without our
  // credentials — they are stored here and served by
  // /api/website-design-lead/outbound-media behind an HMAC token. Inbound
  // media stays as Twilio URLs (proxied); only outbound is stored.
  await sql()`CREATE TABLE IF NOT EXISTS inbox_media (
    id serial PRIMARY KEY,
    content_type text NOT NULL,
    bytes bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`;
  // lead.primehub.dev/realestate books a call slot. Stored as an absolute
  // instant; one booking per slot (the unique index is what stops two agents
  // landing on the same time when they submit at once).
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS appointment_at timestamptz`;
  await sql()`CREATE UNIQUE INDEX IF NOT EXISTS website_design_leads_appt_uq ON website_design_leads (appointment_at) WHERE appointment_at IS NOT NULL`;
  await sql()`CREATE INDEX IF NOT EXISTS website_design_leads_phone_idx ON website_design_leads (phone, created_at)`;
  // The Instagram, Facebook, Google Business Profile or website link a
  // lead.primehub.dev page collected, so a later job can read it without
  // parsing dialer notes. kind marks leads that are not call bookings, e.g.
  // "cookie site" from lead.primehub.dev/cookiesite ('' for everything else).
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS profile_link text NOT NULL DEFAULT ''`;
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT ''`;
  // Which Meta campaign / ad set / ad a lead.primehub.dev lead came from
  // (utm_* and cmp/as/ad params, see cleanAttribution). NULL for leads from
  // pages that don't send it.
  await sql()`ALTER TABLE website_design_leads ADD COLUMN IF NOT EXISTS attribution jsonb`;
  ready = true;
}

const firstName = (name: string) => {
  const w = name.trim().split(/\s+/)[0] || "";
  return w ? w[0].toUpperCase() + w.slice(1) : "";
};

// Every text we originate is one SMS segment: Twilio bills per segment,
// 160 chars of plain GSM-7 — and a single emoji, curly quote or long dash
// flips the whole message to 70-char UCS-2 segments. So: ASCII only,
// <= 160 chars, and the business name is the first thing trimmed when a
// message would run long (owner call 2026-09-11).
export const SMS_MAX = 160;
export const asciiSms = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[^\x20-\x7E\n]/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .trim();
// Builds a message around a business name, shortening the name (then the
// tail) until the whole thing fits in one segment.
export const fitSms = (build: (business: string) => string, business: string): string => {
  let biz = asciiSms(business);
  let out = asciiSms(build(biz));
  while (out.length > SMS_MAX && biz.length > 6) {
    biz = biz.slice(0, Math.max(6, biz.length - 4)).trim();
    out = asciiSms(build(biz));
  }
  return out.length > SMS_MAX ? out.slice(0, SMS_MAX - 3).trimEnd() + "..." : out;
};

// The opener the lead gets ~7s after submitting /website-design-lead.
export const leadOpenerSms = (name: string, business: string) => {
  const first = asciiSms(firstName(name));
  return fitSms(
    (b) =>
      `Hey${first ? ` ${first}` : ""}, saw your form for a free website for ${b}. ` +
      `Building it soon - do you have a Google Business Profile or any pictures we can use?`,
    business,
  );
};

// primehub.dev/lead opener (owner wording, 2026-09-11). That form has no
// name field, so it opens without one; goes out LEAD_PAGE_OPENER_DELAY_MS
// after submit.
export const leadPageOpenerSms = (business: string) =>
  fitSms(
    (b) =>
      `Hey, saw you wanted a site for ${b}. Before we build it, can you send some info on your business, ` +
      `like a Google Business Profile or Instagram page?`,
    business,
  );
export const LEAD_PAGE_OPENER_DELAY_MS = 10_000;

// /barber-design-lead. Deliberately a question, not an instruction — it is
// the first text a stranger gets from an unknown number, and "send me X"
// reads like an autoresponder issuing orders. Short on purpose too: 124
// characters, comfortably one GSM-7 segment.
//
// It does NOT mention whether their link came through. An earlier draft did,
// and it read as though we had lost it (owner, 2026-09-21).
export const barberOpenerSms = () =>
  asciiSms(
    "Hey, saw you wanted a site for your barbershop. Mind sending over your booking link? " +
      "We're looking to start building it soon.",
  );
export const LEAD_BARBER_OPENER_DELAY_MS = 20_000;

// Owner alert, one segment. GBP falls back from maps link -> address -> none
// so the phone number is never the thing that gets cut.
// Barber alert: exactly three things (owner, 2026-09-21) — that it is a
// barber lead, the number, and the link. No shop name, no hosting flag.
// Dropping those is what buys the headroom to send the FULL link: a
// truncated booking URL is not clickable, which defeats the message. Even a
// long Booksy link with tracking params lands near 126 chars, so this stays
// one segment in practice.
export const ownerBarberLeadSms = (phone: string, bookingLink: string) =>
  asciiSms(`Barber site lead: ${phone} - ${bookingLink}`);

// /ugc/subcreators. Three things on the lock screen: that it is a creator
// application, who, and their number. Socials follow only if they fit —
// the experience paragraph never goes in a text, it is read in the inbox.
// A declined applicant still alerts, wording flipped, the same way the
// website funnel renders "hosting no" (owner, 2026-10-01).
export const ownerUgcLeadSms = (name: string, phone: string, social: string, qualified: boolean) => {
  const who = asciiSms(name) || "no name";
  const head = qualified ? "UGC applicant" : "UGC applicant (said NO to $100)";
  return fitSms((n) => `${head}: ${n} | ${phone}${social ? ` | ${asciiSms(social)}` : ""}`, who);
};

// The applicant's opener. A job application, so it confirms receipt and
// says what happens next — nothing to ask for, nothing to sell.
export const ugcOpenerSms = (name: string) => {
  const first = asciiSms(firstName(name));
  return asciiSms(
    `Hey${first ? ` ${first}` : ""}, got your application for the creator role. ` +
      `I'll go through it and text you back shortly.`,
  );
};
export const LEAD_UGC_OPENER_DELAY_MS = 15_000;

export const ownerNewLeadSms = (
  name: string,
  business: string,
  phone: string,
  canPay: boolean,
  page: string,
  gbp?: LeadGbp | null,
) => {
  const who = asciiSms(name) || "no name";
  const src = /\/lead\b/.test(page) ? "/lead" : "/website-design-lead";
  const gbpOptions = [gbp?.mapsUrl, gbp?.address, ""].filter((v) => typeof v === "string") as string[];
  for (const g of gbpOptions) {
    const msg = fitSms(
      (b) => `Website lead (${src}): ${b} | ${who} | ${phone} | hosting ${canPay ? "yes" : "no"} | GBP ${g || "none"}`,
      business,
    );
    // fitSms trims the business first; only fall back on the GBP field if
    // even a 6-char business name could not fit alongside this GBP value.
    if (!(msg.endsWith("...") && g)) return msg;
  }
  return fitSms((b) => `Website lead (${src}): ${b} | ${who} | ${phone} | hosting ${canPay ? "yes" : "no"} | GBP none`, business);
};

// ── lead.primehub.dev/realestate (call bookings) ────────────────────────────
// The owner reads times in Eastern; the agent gets their own time zone (the
// page sends it), with the zone named so nobody guesses.
export const OWNER_TZ = "America/New_York";
export const okTimeZone = (tz: unknown): string => {
  if (typeof tz !== "string" || !tz || tz.length > 64) return OWNER_TZ;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return OWNER_TZ;
  }
};
export const fmtSlot = (iso: string, tz: string) => {
  const d = new Date(iso);
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(d).replace(",", "");
  const time = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" })
    .format(d)
    .replace(" AM", "am")
    .replace(" PM", "pm");
  return `${day} at ${time}`;
};
export const ownerBookingLeadSms = (name: string, business: string, phone: string, appointmentIso: string) =>
  fitSms((b) => `RE website call: ${fmtSlot(appointmentIso, OWNER_TZ)} | ${asciiSms(name) || "no name"} | ${b} | ${phone}`, business);
export const bookingOpenerSms = (name: string, appointmentIso: string, tz: string) => {
  const first = asciiSms(firstName(name)).slice(0, 14);
  const build = (who: string) =>
    asciiSms(
      `Hey${who ? ` ${who}` : ""}, you're booked for a call about your real estate website on ${fmtSlot(appointmentIso, tz)}. ` +
        `I'll call this number then. Text here to move it.`,
    );
  // One segment always: a long first name is the thing that goes.
  const out = build(first);
  return out.length <= SMS_MAX ? out : build("");
};
export const LEAD_BOOKING_OPENER_DELAY_MS = 8_000;

// ── lead.primehub.dev/<niche> (same call booking, other trades) ─────────────
// The page sends a short label like "cookie shop". Letters and spaces only, so
// nothing odd lands in a text.
export const cleanNiche = (v: unknown): string =>
  typeof v === "string" ? v.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 24) : "";
const capFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
// Which page a booking came from, for the owner alert only ("$29 page";
// "no price page"). Letters, digits, $ and spaces, 16 max; "" when none.
// Never goes in a text to the customer.
export const cleanLeadTag = (v: unknown): string =>
  typeof v === "string" ? v.replace(/[^A-Za-z0-9$ ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 16).trim() : "";
// "Cookie site call $29 page: ..." (owner, 2026-12-11: short, no parentheses).
const nicheHead = (niche: string, tag: string) => `${capFirst(niche)} site call${tag ? ` ${tag}` : ""}`;
// With a tag, the business name shrinks first as always; if the alert still
// won't fit one segment the tag is dropped rather than cutting the phone off.
export const ownerNicheBookingSms = (niche: string, name: string, business: string, phone: string, appointmentIso: string, tag = "") => {
  const t = cleanLeadTag(tag);
  const build = (h: string) => (b: string) => `${h}: ${fmtSlot(appointmentIso, OWNER_TZ)} | ${asciiSms(name) || "no name"} | ${b} | ${phone}`;
  return (t && fitSmsWhole(build(nicheHead(niche, t)), business)) || fitSms(build(nicheHead(niche, "")), business);
};
// Confirms the time and asks for something to build the site from, in one
// segment. Drops pieces in order until it fits: the niche words, then the name.
export const nicheBookingOpenerSms = (niche: string, name: string, appointmentIso: string, tz: string) => {
  const first = asciiSms(firstName(name)).slice(0, 14);
  const when = fmtSlot(appointmentIso, tz);
  const ask = "Can you send your Google Business Profile before then?";
  const build = (who: string, about: boolean) =>
    asciiSms(`Hey${who ? ` ${who}` : ""}, you're booked for a call${about ? ` about your ${niche} website` : ""} on ${when}. ${ask}`);
  for (const out of [build(first, true), build("", true), build(first, false), build("", false)]) {
    if (out.length <= SMS_MAX) return out;
  }
  return build("", false).slice(0, SMS_MAX);
};

// The Instagram, Facebook or Google Business Profile link a booking page
// asks for (lead.primehub.dev/cookie). PrimeHub already normalises it; this
// only re-checks: http(s), printable ASCII, no spaces, 300 chars max, else "".
export const cleanProfileLink = (v: unknown): string => {
  if (typeof v !== "string") return "";
  const s = v.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!s || s.length > 300 || !/^https?:\/\/[^\s]+$/i.test(s) || /[^\x21-\x7E]/.test(s)) return "";
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) && u.hostname.includes(".") ? s : "";
  } catch {
    return "";
  }
};
// Like fitSms, but gives up (null) instead of cutting the tail, so a link at
// the end is never sent half there.
const fitSmsWhole = (build: (business: string) => string, business: string): string | null => {
  let biz = asciiSms(business);
  let out = asciiSms(build(biz));
  while (out.length > SMS_MAX && biz.length > 6) {
    biz = biz.slice(0, Math.max(6, biz.length - 4)).trim();
    out = asciiSms(build(biz));
  }
  return out.length <= SMS_MAX ? out : null;
};
// Owner alert(s) for a booked call. With no profile link this is exactly the
// one text it always was. With one, the link rides on a second line when the
// whole thing still fits one segment; otherwise the alert goes as before and
// the full link follows in its own text, never cut.
export const ownerBookingAlertTexts = (opts: {
  niche?: string;
  name: string;
  business: string;
  phone: string;
  appointmentIso: string;
  profile?: string;
  // Niche bookings only: which page it came from, e.g. "$29 page".
  tag?: string;
}): string[] => {
  const { niche, name, business, phone, appointmentIso } = opts;
  const tag = niche ? cleanLeadTag(opts.tag) : "";
  const base = niche
    ? ownerNicheBookingSms(niche, name, business, phone, appointmentIso, tag)
    : ownerBookingLeadSms(name, business, phone, appointmentIso);
  const profile = cleanProfileLink(opts.profile);
  if (!profile) return [base];
  const who = asciiSms(name) || "no name";
  const when = fmtSlot(appointmentIso, OWNER_TZ);
  const head = (b: string) => (niche ? `${nicheHead(niche, tag)}: ${when} | ${who} | ${b} | ${phone}` : `RE website call: ${when} | ${who} | ${b} | ${phone}`);
  const one = fitSmsWhole((b) => `${head(b)}\nProfile: ${profile}`, business);
  if (one) return [one];
  // Every text to the owner stays one 160 char segment. Share links often carry
  // long tracking (?igsh=...); drop it first, then the prefix, before giving up.
  const short = profile.replace(/[?#].*$/, "");
  const second = [`Profile for ${phone}: ${profile}`, `Profile for ${phone}: ${short}`, `Profile: ${short}`, short]
    .map(asciiSms)
    .find((t) => t.length <= SMS_MAX);
  return [base, second ?? asciiSms(short)];
};

// ── lead.primehub.dev/cookiesite (no call: we build the site and Ibrahim
// texts it to them himself from iMessage) ────────────────────────────────────
// These leads never get an automated text from this number. The route for
// them (app/api/website-design-lead/site) has no opener code at all, and
// sendsCustomerOpener() below says no for the "site" variant as a backstop.

// The link as the owner reads it: no https://, no www., no ?query or #hash,
// no trailing slash ("instagram.com/janescookies"). The query stays when it is
// the whole address (a Google Maps ?cid= link, or a bare host with ?id=), so
// the text never points somewhere else. The full link is saved on the lead.
export const displayLink = (link: string): string => {
  const clean = cleanProfileLink(link);
  if (!clean) return "";
  const u = new URL(clean);
  const host = u.hostname.replace(/^www\./i, "").toLowerCase();
  const path = u.pathname.replace(/\/+$/, "");
  const needsQuery = !!u.search && (!path || (/(^|\.)google\.[a-z.]+$/.test(host) && /^\/(maps|search)\b/.test(path)));
  return `${host}${path}${needsQuery ? u.search : ""}`;
};

// Owner alert(s) for a site lead, each one 160 char segment, plain ASCII:
//   "Cookiesite lead $29: Jane | +15555550123 | instagram.com/janescookies"
// The phone and the link are never cut. To make room the name shrinks first,
// then the " $29" goes, then the name. If the link still can't share
// a text with the phone, the alert goes without it and the link follows in a
// second text. A link too long for any text is never cut either: the second
// text says it is on the lead instead.
export const ownerSiteLeadTexts = (opts: { niche: string; name: string; phone: string; profile: string; tag?: string }): string[] => {
  const { phone } = opts;
  const niche = cleanNiche(opts.niche) || "website";
  const tag = cleanLeadTag(opts.tag);
  const link = displayLink(opts.profile);
  // "Cookiesite lead": one word, so it can't be mixed up with the /cookie and
  // /cookie29 call alerts ("Cookie site call ..."). Never dropped.
  const head = (t: string) => `${capFirst(niche.replace(/ /g, ""))}site lead${t ? ` ${t}` : ""}`;
  const build = (t: string, withLink: boolean) => (n: string) =>
    `${head(t)}: ${n ? `${n} | ` : ""}${phone}${withLink && link ? ` | ${link}` : ""}`;
  const name = asciiSms(opts.name);
  const tries = (withLink: boolean) => [
    () => fitSmsWhole(build(tag, withLink), name),
    () => fitSmsWhole(build("", withLink), name),
    () => fitSmsWhole(build("", withLink), ""),
  ];
  for (const t of tries(true)) {
    const out = t();
    if (out) return [out];
  }
  let alert = "";
  for (const t of tries(false)) {
    alert = t() || "";
    if (alert) break;
  }
  alert = alert || asciiSms(`${head("")}: ${phone}`);
  if (!link) return [alert];
  const second = [`Link for ${phone}: ${link}`, link].map(asciiSms).find((t) => t.length <= SMS_MAX);
  return [alert, second ?? asciiSms(`Link for ${phone} is too long to text. It's saved on the lead.`)];
};

// ── Lead source (which ad) ───────────────────────────────────────────────────
// lead.primehub.dev pages read these off the landing URL and send them as
// `attribution`. The live ads carry utm_source/medium/campaign/content; newer
// ads may also carry cmp/as/ad (+ ids) filled by Meta's {{campaign.name}},
// {{adset.name}}, {{ad.name}} macros. fbclick = '1' marks a Meta ad click.
export const ATTRIBUTION_KEYS = [
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term",
  "cmp", "cmpid", "as", "asid", "ad", "adid", "fbclick",
] as const;
export type LeadAttribution = Partial<Record<(typeof ATTRIBUTION_KEYS)[number], string>>;
// Known keys only, strings only, no control characters, trimmed, 120 max,
// unfilled "{{...}}" macros dropped. null when the body has no attribution
// object at all (an older page, or a page that doesn't track it); {} when it
// has one with nothing in it (a direct visit).
export const cleanAttribution = (v: unknown): LeadAttribution | null => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: LeadAttribution = {};
  for (const k of ATTRIBUTION_KEYS) {
    const raw = (v as Record<string, unknown>)[k];
    if (typeof raw !== "string") continue;
    const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120).trim();
    if (s && !/\{\{|\}\}/.test(s)) out[k] = s;
  }
  return out;
};
// The owner's "Source: ..." follow-up text, its own 160 char segment after the
// lead alert (the alert itself is unchanged). Campaign / ad set / ad, where
// the utm_campaign + utm_content the live ads carry come first, then the
// cmp/as/ad names, then the ids:
//   "Source: cookie_popup / prettybaked_hosting3"
//   "Source: Cookie Dec 12 / Broad US / Pretty Baked hosting 3"
// Too long: the campaign shrinks first, then the ad set, the ad name last.
// A Meta click with no tags reads "Source: Meta ad (no tag)"; nothing at all
// reads "Source: direct". null = the page sent no attribution (send nothing).
export const ownerSourceText = (attr: LeadAttribution | null | undefined, page?: string | null): string | null => {
  // "Page: lead.primehub.dev/cookie/call" on top, then the Source line; the
  // page is cut only when the Source line, already shrunk, still leaves no room.
  const pg = asciiSms(String(page || "").trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, ""));
  if (!pg) return sourceOnly(attr, SMS_MAX);
  const head = `Page: ${pg}`;
  const src = sourceOnly(attr, Math.max(SMS_MAX - head.length - 1, 30));
  if (!src) return head.slice(0, SMS_MAX);
  const room = SMS_MAX - 1 - src.length;
  return `${head.length <= room ? head : head.slice(0, Math.max(7, room - 1)) + "~"}\n${src}`.slice(0, SMS_MAX);
};
const sourceOnly = (attr: LeadAttribution | null | undefined, max: number): string | null => {
  if (!attr) return null;
  const a = cleanAttribution(attr) || {};
  const pick = (...ks: (keyof LeadAttribution)[]) => asciiSms(ks.map((k) => a[k] || "").find(Boolean) || "");
  let camp = pick("utm_campaign", "cmp", "cmpid");
  let set = pick("as", "asid");
  let ad = pick("utm_content", "ad", "adid");
  if (!camp && !set && !ad) {
    const src = pick("utm_source");
    if (src) return asciiSms(`Source: ${src}${a.utm_medium ? ` ${a.utm_medium}` : ""} (no campaign tag)`).slice(0, max);
    return a.fbclick ? "Source: Meta ad (no tag)" : "Source: direct";
  }
  const build = () => `Source: ${[camp, set, ad].filter(Boolean).join(" / ")}`;
  const cut = (s: string, n: number) => (s.length <= n ? s : s.slice(0, Math.max(1, n - 1)).trimEnd() + "~");
  // Shrink one piece a character at a time down to a floor, in order.
  for (const [get, setIt, floor] of [
    [() => camp, (v: string) => (camp = v), 12],
    [() => set, (v: string) => (set = v), 12],
    [() => camp, (v: string) => (camp = v), 4],
    [() => set, (v: string) => (set = v), 4],
    [() => ad, (v: string) => (ad = v), 1],
  ] as [() => string, (v: string) => void, number][]) {
    while (build().length > max && get().length > floor) setIt(cut(get(), get().length - 1));
  }
  return build().slice(0, max);
};

// Whether the route texts the customer an opener after their lead is saved.
// Same rules the route always had, pulled out so they can be tested; the
// "site" variant (lead.primehub.dev/cookiesite) never gets one.
export const sendsCustomerOpener = (o: { variant: string; duplicate: boolean; canPay: boolean; appointment: string | null; sendBookingText: boolean }) =>
  o.variant !== "site" && !o.duplicate && o.canPay && (!o.appointment || o.sendBookingText);

export class SlotTakenError extends Error {
  constructor() {
    super("Slot taken");
  }
}

/** Future booked slots, times only (the public page reads this through PrimeHub). */
export async function bookedSlots(): Promise<string[]> {
  const read = async () => {
    await ensureLeadSchema();
    return (await sql()`
      SELECT appointment_at FROM website_design_leads
      WHERE appointment_at IS NOT NULL AND appointment_at > now()
      ORDER BY appointment_at LIMIT 500`) as any[];
  };
  // Shorter than the 6 s PrimeHub waits for this list.
  const rows = await withTimeout(read(), 5_000, "database");
  return rows.map((r) => new Date(r.appointment_at).toISOString());
}

export interface LeadGbp {
  name?: string;
  address?: string;
  mapsUrl?: string;
  website?: string;
  phone?: string;
  rating?: number;
  reviews?: number;
}

export interface CreateLeadInput {
  business: string;
  name: string;
  phone: string;
  canPay: boolean;
  applicant?: { social?: string; experience?: string } | null;
  page?: string;
  gbp?: LeadGbp | null;
  // /barber-design-lead only: the raw booking URL the barber pasted.
  bookingLink?: string;
  // lead.primehub.dev/realestate only: the booked call slot (ISO instant).
  appointment?: string | null;
  // lead.primehub.dev/<niche>: short label for the owner alert, e.g. "cookie shop".
  niche?: string;
  // lead.primehub.dev/cookie: Instagram, Facebook or Google Business Profile
  // link. Goes in the owner alert and on the dialer lead's notes.
  profile?: string;
  // lead.primehub.dev/<niche>: which page booked ("$29 page"). Owner alert
  // and the dialer lead's first note only, never the customer's text.
  tag?: string;
  // "site" = lead.primehub.dev/cookiesite: no call, no customer text, its own
  // owner alert (ownerSiteLeadTexts). Uses niche, profile and tag above.
  kind?: "site";
  // lead.primehub.dev: which campaign / ad set / ad (cleanAttribution). Saved
  // on the lead and texted to the owner as "Source: ..." after the alert.
  attribution?: LeadAttribution | null;
}

export interface CreateLeadResult {
  ok: true;
  phone: string;
  duplicate: boolean;
  leadSms: string | null;
  ownerSms: string | null;
  // Only present, and false, when the database was down and nothing was saved.
  saved?: false;
}

// ── database down ───────────────────────────────────────────────────────────
// A lead must reach the owner even when the database cannot take it (Neon
// answered HTTP 402 "exceeded the quota" to every query). The database part
// gets DB_TIMEOUT_MS; after that, or on any error other than a taken slot, the
// owner gets the usual texts plus one email with everything on it.
const DB_TIMEOUT_MS = 8_000;
// An owner text or email still unanswered after this counts as failed, so one
// hanging service cannot hold back the visitor's answer.
const ALERT_TIMEOUT_MS = 10_000;
// PrimeHub waits 20 s for the whole request. When the lead is saved, the email
// only follows a failed text, so EMAIL_RESERVE_MS is kept back for it.
const TOTAL_BUDGET_MS = 19_000;
const EMAIL_RESERVE_MS = 4_000;

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// For server logs: what went wrong, with anything that could be a phone number
// or an email address blanked. Never the input.
export const logSafeError = (err: unknown): string => {
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e?.code === "string" && e.code ? `${e.code} ` : "";
  return (code + String(e?.message ?? err))
    .replace(/\S+@\S+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{5,}\d/g, "[number]")
    .slice(0, 160);
};

// Who gets the fallback email. No address in code on purpose.
const ownerEmail = () => process.env.OWNER_ALERT_EMAIL?.trim() || process.env.SETUP_CALL_OWNER_EMAIL?.trim() || "";

// Everything we were given about a lead, for the email that stands in for the
// database row, or (saved: true) for an owner text that did not go out.
export const ownerLeadEmail = (lead: {
  saved: boolean;
  name: string;
  business: string;
  phone: string;
  canPay: boolean;
  appointment: string | null;
  niche: string;
  tag: string;
  kind: string;
  profile: string;
  bookingLink: string;
  applicant?: CreateLeadInput["applicant"];
  gbp?: LeadGbp | null;
  page: string;
  attribution: LeadAttribution | null;
}): { subject: string; text: string } => {
  const what = lead.appointment ? "booked call" : "lead";
  const gbp = lead.gbp || {};
  const rows: [string, unknown][] = [
    ["Name", lead.name],
    ["Business", lead.business],
    ["Phone", lead.phone],
    ["Call time (Eastern)", lead.appointment ? fmtSlot(lead.appointment, OWNER_TZ) : ""],
    ["Niche", lead.niche],
    ["Tag", lead.tag],
    ["Type", lead.kind],
    ["Profile link", lead.profile],
    ["Booking link", lead.bookingLink],
    ["Applicant social", lead.applicant?.social],
    ["Applicant experience", lead.applicant?.experience],
    ["Google profile name", gbp.name],
    ["Google profile link", gbp.mapsUrl],
    ["Google profile address", gbp.address],
    ["Google profile website", gbp.website],
    ["Google profile phone", gbp.phone],
    ["Google profile rating", gbp.rating],
    ["Google profile reviews", gbp.reviews],
    ["Can pay", lead.canPay ? "yes" : "no"],
    ["Page", lead.page],
    ...Object.entries(lead.attribution || {}).map(([k, v]): [string, unknown] => [`Ad ${k}`, v]),
  ];
  return {
    subject: `${lead.saved ? "Text did not go through" : "Not saved"}: new ${what} from ${lead.name || lead.business}`,
    text: [
      ...(lead.saved
        ? [`The text alert for this ${what} did not go through.`, `The lead is saved in the inbox.`]
        : [`The inbox was down, so this ${what} may not be saved anywhere else.`, `Keep this email. It is the only saved copy we know of.`]),
      ``,
      ...rows.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => `${k}: ${v}`),
    ].join("\n"),
  };
};

export async function createWebsiteDesignLead(input: CreateLeadInput): Promise<CreateLeadResult> {
  const started = Date.now();
  // Checked before any database call, so bad input is refused the same way
  // whether or not the database is up.
  const phone = normalizePhone(input.phone);
  if (!phone) throw new Error("Bad phone number");
  const business = (input.business || "").trim().slice(0, 120);
  if (!business) throw new Error("Missing business name");
  const name = (input.name || "").trim().slice(0, 80);
  const page = (input.page || "").slice(0, 200);
  const bookingLink = (input.bookingLink || "").trim().slice(0, 500);
  const apptMs = input.appointment ? Date.parse(input.appointment) : NaN;
  const appointment = Number.isFinite(apptMs) ? new Date(apptMs).toISOString() : null;
  const profile = cleanProfileLink(input.profile);
  const tag = input.niche ? cleanLeadTag(input.tag) : "";
  const site = input.kind === "site";
  const kind = site ? `${cleanNiche(input.niche) || "website"} site` : "";
  const attribution = input.attribution ? cleanAttribution(input.attribution) : null;
  const sourceText = ownerSourceText(attribution, page);

  // True once the lead row is in: from then on the lead is saved, whatever
  // else fails.
  let saved = false;
  // Resolves true for a duplicate.
  const saveLead = async (): Promise<boolean> => {
    await ensureLeadSchema();
    const q = sql();

    // Same number twice within 10 minutes (double tap, refresh) → don't re-text.
    // A booking only counts as a repeat of the SAME slot: an agent who books,
    // then rebooks another time a minute later, must not be told "booked" while
    // nothing is saved.
    const recent = (await q`
      SELECT id FROM website_design_leads
      WHERE phone = ${phone} AND created_at > now() - interval '10 minutes'
        AND appointment_at IS NOT DISTINCT FROM ${appointment}::timestamptz
      LIMIT 1`) as any[];
    if (recent.length) return true;

    try {
      await q`
        INSERT INTO website_design_leads (phone, name, business, can_pay, source, page, gbp, booking_link, applicant, appointment_at, profile_link, kind, attribution)
        VALUES (${phone}, ${name}, ${business}, ${input.canPay}, ${LEAD_SOURCE}, ${page}, ${input.gbp ? JSON.stringify(input.gbp) : null}::jsonb, ${bookingLink}, ${input.applicant ? JSON.stringify(input.applicant) : null}::jsonb, ${appointment}::timestamptz, ${profile}, ${kind}, ${attribution ? JSON.stringify(attribution) : null}::jsonb)`;
    } catch (err: any) {
      if (appointment && (err?.code === "23505" || /website_design_leads_appt_uq/.test(String(err?.message)))) throw new SlotTakenError();
      throw err;
    }
    saved = true;
    // Surface the lead in the dialer (Texts tab shows the business name). The
    // profile link, when there is one, goes on the lead's notes: added on top
    // of whatever is there (newest first, like call notes), never replacing the
    // owner's own notes, and not added twice.
    const profileNote = profile ? `Profile: ${profile}` : "";
    const sourceNote = `Website design lead (primehub.dev${kind ? `, ${kind}` : ""}${tag ? `, ${tag}` : ""})${sourceText ? `\n${sourceText}` : ""}`;
    await q`
      INSERT INTO dialer_leads (phone, name, business, status, notes)
      VALUES (${phone}, ${name}, ${business}, 'new', ${profileNote ? `${profileNote}\n${sourceNote}` : sourceNote})
      ON CONFLICT (phone) DO UPDATE SET name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE dialer_leads.name END, business = EXCLUDED.business,
        notes = CASE
          WHEN ${profileNote}::text = '' OR position(${profileNote}::text in dialer_leads.notes) > 0 THEN dialer_leads.notes
          WHEN dialer_leads.notes = '' THEN ${profileNote}::text
          ELSE ${profileNote}::text || E'\n' || dialer_leads.notes
        END,
        updated_at = now()`;
    return false;
  };

  // On a timeout saveLead keeps running and a slow insert can still land
  // afterwards. That is harmless: the owner has the lead by text and email
  // either way, and it then also shows in the inbox.
  const saving = saveLead();
  saving.catch(() => {}); // a late failure after the timeout is not unhandled
  try {
    if (await withTimeout(saving, DB_TIMEOUT_MS, "database")) return { ok: true, phone, duplicate: true, leadSms: null, ownerSms: null };
  } catch (err) {
    if (err instanceof SlotTakenError) throw err;
    console.error(`[website-design-lead] database failed (${saved ? "lead saved" : "lead NOT saved"}):`, logSafeError(err));
  }
  // Fixed here: a slow insert landing during the sends must not change course.
  const stored = saved;

  // Owner alert goes out right away, on BOTH paths.
  //
  // It used to return early when canPay was false — "recorded, but nobody gets
  // texted" — so a visitor who handed over their number and then said no to the
  // hosting fee vanished silently. That is the opposite of how the voice side
  // behaves: a junk-removal caller who stays 20 seconds but never gives a name
  // still pings the owner (call-report's OWNER_ALERT_MIN_SECONDS branch), on the
  // grounds that someone who engaged that far is worth knowing about even when
  // they did not qualify. Same rule here (owner, 2026-10-01).
  //
  // Only the LEAD's opener is withheld — the route gates sendLeadOpener on
  // canPay — because a "we're building your site" text contradicts the
  // "you don't qualify" screen they were just shown. The owner alert already
  // renders "hosting yes" / "hosting no", so the two read differently on a
  // lock screen without any new wording.
  // Filled in as soon as the alert itself is out, so it still counts when a
  // follow-up text hangs past the time limit.
  const sent: { alerted: boolean; ownerSid: string | null } = { alerted: false, ownerSid: null };
  const sendOwnerTexts = async () => {
    try {
      const { from } = twilioEnv();
      const [first, ...more] = site
        ? ownerSiteLeadTexts({ niche: input.niche || "", name, phone, profile, tag })
        : appointment
        ? ownerBookingAlertTexts({ niche: input.niche, name, business, phone, appointmentIso: appointment, profile, tag })
        : [];
      const owner = await twilio("/Messages.json", {
        To: OWNER_ALERT_NUMBER,
        From: from,
        Body: first
          ? first
          : input.applicant
          ? ownerUgcLeadSms(name || business, phone, input.applicant.social || "", input.canPay)
          : bookingLink
          ? ownerBarberLeadSms(phone, bookingLink)
          : ownerNewLeadSms(name, business, phone, input.canPay, page, input.gbp),
      });
      sent.ownerSid = owner.sid || null;
      sent.alerted = true;
      // A profile link too long to share the alert's segment follows on its own.
      for (const extra of more) await twilio("/Messages.json", { To: OWNER_ALERT_NUMBER, From: from, Body: extra });
      // Then which ad it came from, as its own text so the alert stays one segment.
      if (sourceText) await twilio("/Messages.json", { To: OWNER_ALERT_NUMBER, From: from, Body: sourceText });
    } catch (err) {
      console.error("[website-design-lead] owner ping failed:", logSafeError(err));
    }
  };
  const textOwner = (ms: number) =>
    withTimeout(sendOwnerTexts(), ms, "owner text").catch((err) => {
      console.error("[website-design-lead] owner ping failed:", logSafeError(err));
    });
  // Never throws: true only when the email was accepted.
  const emailOwner = async (ms: number): Promise<boolean> => {
    let problem = "RESEND_API_KEY or OWNER_ALERT_EMAIL missing";
    try {
      const mail = ownerLeadEmail({
        saved: stored, name, business, phone, appointment, tag, kind, profile, bookingLink, page, attribution,
        canPay: input.canPay, niche: input.niche || "", applicant: input.applicant, gbp: input.gbp,
      });
      if ((await withTimeout(sendEmail({ to: ownerEmail(), ...mail }), ms, "owner email")) === "sent") return true;
    } catch (err) {
      problem = logSafeError(err);
    }
    console.error(`[website-design-lead] owner email not sent (lead ${stored ? "saved" : "NOT saved"}):`, problem);
    return false;
  };

  if (stored) {
    // The text comes first; the email only when it did not go out. The lead is
    // saved, so the visitor gets a success either way.
    await textOwner(Math.min(ALERT_TIMEOUT_MS, TOTAL_BUDGET_MS - EMAIL_RESERVE_MS - (Date.now() - started)));
    if (!sent.alerted) await emailOwner(Math.min(ALERT_TIMEOUT_MS, TOTAL_BUDGET_MS - (Date.now() - started)));
  } else {
    // Nothing saved: text and email, each on its own. If neither gets through
    // the visitor must see an error, not a false confirmation.
    const [, emailed] = await Promise.all([textOwner(ALERT_TIMEOUT_MS), emailOwner(ALERT_TIMEOUT_MS)]);
    if (!sent.alerted && !emailed) throw new Error("Could not save your request. Please try again.");
  }

  // The lead's opener is sent by sendLeadOpener() after LEAD_OPENER_DELAY_MS
  // — a pause so it reads like a person getting to it, not an autoresponder.
  // The route schedules it with next/server after() so the form gets its
  // response immediately.
  return { ok: true, phone, duplicate: false, leadSms: input.canPay && !site ? "scheduled" : null, ownerSms: sent.ownerSid, ...(stored ? {} : { saved: false as const }) };
}

// 30s (owner, 2026-09-18; was 7s). The route's maxDuration is 60s and the
// wait is a plain setTimeout inside after(), so this has to stay comfortably
// under that — the send happens AFTER the sleep, and a function killed at the
// ceiling would drop the text with no error anywhere.
export const LEAD_OPENER_DELAY_MS = 30_000;

export async function sendLeadOpener(phone: string, name: string, business: string, delayMs = LEAD_OPENER_DELAY_MS, openerText?: string): Promise<string | null> {
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  const { from } = twilioEnv();
  const opener = openerText || leadOpenerSms(name, business);
  const lead = await twilio("/Messages.json", { To: phone, From: from, Body: opener });
  // The text is out. A database failure from here on only loses the thread
  // record, and must not read as a failed text.
  try {
    const q = sql();
    await q`
      INSERT INTO dialer_messages (phone, direction, body, sid, read)
      VALUES (${phone}, 'out', ${opener}, ${lead.sid || null}, true)`;
    await q`
      UPDATE dialer_leads SET status = 'sms_sent', updated_at = now()
      WHERE phone = ${phone} AND status = 'new'`;
  } catch (err) {
    console.error("[website-design-lead] opener sent but not recorded:", logSafeError(err));
  }
  return lead.sid || null;
}

// ── inbound handling (called from the Twilio inbound-SMS webhook) ───────────

export async function findLeadByPhone(phone: string): Promise<WebsiteDesignLead | null> {
  await ensureLeadSchema();
  const rows = (await sql()`
    SELECT id, phone, name, business, can_pay, created_at, last_inbound_at
    FROM website_design_leads WHERE phone = ${phone}
    ORDER BY created_at DESC LIMIT 1`) as any[];
  return rows[0] || null;
}

// Lead → owner: forward the text (and any photos) with the business name and
// number up front so the owner can text or call them straight from the phone.
export async function forwardLeadMessageToOwner(
  lead: WebsiteDesignLead,
  body: string,
  mediaUrls: string[]
): Promise<void> {
  const { from } = twilioEnv();
  const text = body.trim() || (mediaUrls.length ? "(photo)" : "");
  // ASCII header so a forwarded reply never drops to 70-char UCS-2 segments.
  const header = asciiSms(`${lead.name ? `${lead.name} - ` : ""}${lead.business} (${lead.phone}):`);
  const params: Record<string, string | string[]> = {
    To: OWNER_ALERT_NUMBER,
    From: from,
    Body: `${header}\n${asciiSms(text)}`.slice(0, 1500),
  };
  // Twilio-hosted inbound media is fetchable by URL, so it re-sends as MMS.
  if (mediaUrls.length) params.MediaUrl = mediaUrls.slice(0, 10);
  await twilio("/Messages.json", params);
  await sql()`UPDATE website_design_leads SET last_inbound_at = now() WHERE id = ${lead.id}`;
}

// Owner → lead relay. The owner texts the same Twilio number; we pick the
// target lead: an explicit leading number ("+15551234567 hey…" / "5551234567 hey…")
// wins, else "@1234 hey…" (last 4 digits), else the lead who wrote most recently.
export async function relayOwnerReply(
  rawBody: string,
  mediaUrls: string[]
): Promise<{ sentTo: WebsiteDesignLead | null; note: string }> {
  await ensureLeadSchema();
  const q = sql();
  let body = rawBody.trim();
  let target: WebsiteDesignLead | null = null;

  const explicit = body.match(/^\+?1?\s*\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b[:\s-]*/);
  if (explicit) {
    const phone = normalizePhone(explicit[1] + explicit[2] + explicit[3]);
    if (phone) {
      target = await findLeadByPhone(phone);
      if (!target) {
        // Not one of our leads — still let the owner text any number from the line.
        target = { id: 0, phone, name: "", business: phone, can_pay: true, created_at: "", last_inbound_at: null };
      }
      body = body.slice(explicit[0].length).trim();
    }
  }
  if (!target) {
    const tag = body.match(/^@(\d{4})\b[:\s-]*/);
    if (tag) {
      const rows = (await q`
        SELECT id, phone, name, business, can_pay, created_at, last_inbound_at
        FROM website_design_leads WHERE phone LIKE ${"%" + tag[1]}
        ORDER BY created_at DESC LIMIT 1`) as any[];
      if (rows[0]) {
        target = rows[0];
        body = body.slice(tag[0].length).trim();
      }
    }
  }
  if (!target) {
    const rows = (await q`
      SELECT id, phone, name, business, can_pay, created_at, last_inbound_at
      FROM website_design_leads
      ORDER BY COALESCE(last_inbound_at, created_at) DESC LIMIT 1`) as any[];
    target = rows[0] || null;
  }
  if (!target) return { sentTo: null, note: "No website-design lead to reply to yet." };
  if (!body && !mediaUrls.length) return { sentTo: target, note: "Empty message — nothing sent." };

  const { from } = twilioEnv();
  const params: Record<string, string | string[]> = { To: target.phone, From: from, Body: body };
  if (mediaUrls.length) params.MediaUrl = mediaUrls.slice(0, 10);
  const msg = await twilio("/Messages.json", params);
  await q`
    INSERT INTO dialer_messages (phone, direction, body, sid, read)
    VALUES (${target.phone}, 'out', ${body || "(photo)"}, ${msg.sid || null}, true)`;
  if (target.id) {
    await q`UPDATE website_design_leads SET last_owner_reply_at = now() WHERE id = ${target.id}`;
  }
  return { sentTo: target, note: `Sent to ${target.business} (${target.phone})` };
}

export const isOwnerNumber = (phone: string | null) =>
  !!phone && normalizePhone(phone) === OWNER_ALERT_NUMBER;

export function mediaUrlsFromForm(form: URLSearchParams): string[] {
  const n = Math.min(Number(form.get("NumMedia") || 0) || 0, 10);
  const urls: string[] = [];
  for (let i = 0; i < n; i++) {
    const u = form.get(`MediaUrl${i}`);
    if (u) urls.push(u);
  }
  return urls;
}
