// Pure-logic checks for the booked-call owner alert in lib/websiteDesignLeads
// (no network, no DB, nothing is texted or emailed: the database-down checks
// at the bottom stub fetch, which Neon, Twilio and Resend all go through).
// Run: npx -y tsx scripts/website-design-leads.test.ts
import assert from "node:assert/strict";
import {
  cleanLeadTag,
  ownerBookingAlertTexts,
  ownerNicheBookingSms,
  nicheBookingOpenerSms,
  SMS_MAX,
  displayLink,
  ownerSiteLeadTexts,
  sendsCustomerOpener,
  cleanAttribution,
  ownerSourceText,
  createWebsiteDesignLead,
  sendLeadOpener,
  bookedSlots,
  SlotTakenError,
} from "../lib/websiteDesignLeads";
import { OWNER_ALERT_NUMBER } from "../lib/setupCalls";
import { NextRequest } from "next/server";
import { POST as leadRoute } from "../app/api/website-design-lead/route";
import { POST as siteRoute } from "../app/api/website-design-lead/site/route";
import { GET as bookedRoute } from "../app/api/website-design-lead/booked/route";

// Sat Dec 12 2026, 3:00pm Eastern.
const slot = "2026-12-12T20:00:00.000Z";
const phone = "+15555550123";

// ── cleanLeadTag ──
assert.equal(cleanLeadTag("$29 page"), "$29 page");
assert.equal(cleanLeadTag("no price page"), "no price page");
assert.equal(cleanLeadTag("  <b>$29</b>\npage!! "), "b $29 b page");
assert.equal(cleanLeadTag("a very long tag that goes on"), "a very long tag");
assert.equal(cleanLeadTag(undefined), "");
assert.equal(cleanLeadTag(29), "");
assert.equal(cleanLeadTag("   "), "");

// ── No tag: exactly what it was before ──
const plain = ownerNicheBookingSms("cookie", "Jane Doe", "Sweet Crumbs Bakery", phone, slot);
assert.equal(plain, `Cookie site call: Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}`);
assert.deepEqual(
  ownerBookingAlertTexts({ niche: "cookie", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot }),
  [plain],
);
// Realestate ignores a tag entirely.
const re = ownerBookingAlertTexts({ name: "Jane Doe", business: "Acme Realty", phone, appointmentIso: slot, tag: "$29 page" });
assert.deepEqual(re, [`RE website call: Sat Dec 12 at 3:00pm EST | Jane Doe | Acme Realty | ${phone}`]);

// ── With a tag ──
const paid = ownerBookingAlertTexts({
  niche: "cookie", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page",
  profile: "https://instagram.com/sweetcrumbs",
});
assert.deepEqual(paid, [
  `Cookie site call $29 page: Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}\nProfile: https://instagram.com/sweetcrumbs`,
]);
const free = ownerBookingAlertTexts({
  niche: "cookie", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot,
  profile: "https://instagram.com/sweetcrumbs", // /cookie (no price page) sends no tag
});
assert.deepEqual(free, [
  `Cookie site call: Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}\nProfile: https://instagram.com/sweetcrumbs`,
]);
for (const t of [...paid, ...free]) assert.ok(t.length <= SMS_MAX, t);

// Long business: the name shrinks, the tag and phone stay.
const longBiz = ownerNicheBookingSms("cookie", "Jane Doe", "The Most Wonderful Homemade Cookie Company Of Greater Baltimore", phone, slot, "$29 page");
assert.ok(longBiz.startsWith("Cookie site call $29 page: "), longBiz);
assert.ok(longBiz.endsWith(phone), longBiz);
assert.ok(longBiz.length <= SMS_MAX);

// Longest name the lead takes (80 chars): "$29 page" still fits, phone whole.
const longName = "Jane Alexandra Montgomery-Wellington Smythe of the Old Baltimore Cookie Co"; // 75 chars
const name80 = (longName + " Inc X").slice(0, 80);
const max29 = ownerNicheBookingSms("cookie", name80, "The Most Wonderful Homemade Cookie Company", phone, slot, "$29 page");
assert.ok(max29.startsWith("Cookie site call $29 page: "), max29);
assert.ok(max29.endsWith(phone) && max29.length <= SMS_MAX, max29);
// A longer tag with no room: the tag goes, the phone is never cut.
const crowded = ownerNicheBookingSms("cookie", name80, "The Most Wonderful Homemade Cookie Company", phone, slot, "no price page");
assert.ok(crowded.startsWith("Cookie site call: "), crowded);
assert.ok(crowded.endsWith(phone), crowded);
assert.ok(crowded.length <= SMS_MAX);

// Long profile link: the alert keeps its tag, the link follows on its own.
const longLink = "https://www.google.com/maps/place/Sweet+Crumbs+Bakery/@39.2904,-76.6122,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x123";
const split = ownerBookingAlertTexts({
  niche: "cookie", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page", profile: longLink,
});
assert.equal(split.length, 2);
assert.equal(split[0], `Cookie site call $29 page: Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}`);
assert.equal(split[1], `Profile for ${phone}: ${longLink}`);

// Every owner text is one 160 char segment, even with a very long share link.
const igLink = "https://www.instagram.com/sweetcrumbsbakery?igsh=" + "a".repeat(140);
const ig = ownerBookingAlertTexts({
  niche: "cookie", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page", profile: igLink,
});
assert.equal(ig.length, 2);
assert.equal(ig[1], `Profile for ${phone}: https://www.instagram.com/sweetcrumbsbakery`);
const huge = "https://example.com/" + "b".repeat(200);
const hugeTexts = ownerBookingAlertTexts({ niche: "cookie", name: "Jane Doe", business: "X", phone, appointmentIso: slot, profile: huge });
for (const t of [...ig, ...split, ...paid, ...free]) assert.ok(t.length <= SMS_MAX, `${t.length}: ${t}`);
assert.equal(hugeTexts.length, 2); // a link that can't fit any way is still sent whole, never cut

// Customer text never carries a tag (it doesn't take one).
assert.ok(!nicheBookingOpenerSms("cookie", "Jane Doe", slot, "America/New_York").includes("$29"));

// ── lead.primehub.dev/cookiesite: site leads (no call) ──
assert.equal(displayLink("https://www.instagram.com/janescookies/?igsh=abc123#x"), "instagram.com/janescookies");
assert.equal(displayLink("https://janescookies.com/"), "janescookies.com");
assert.equal(displayLink("http://Shop.Example.co.uk/menu"), "shop.example.co.uk/menu");
assert.equal(displayLink("https://www.google.com/maps?cid=12345"), "google.com/maps?cid=12345"); // the query IS the address
assert.equal(displayLink("https://maps.app.goo.gl/AbC123"), "maps.app.goo.gl/AbC123");
assert.equal(displayLink("not a link"), "");

const site = (o: Partial<Parameters<typeof ownerSiteLeadTexts>[0]>) =>
  ownerSiteLeadTexts({ niche: "cookie", name: "Jane", phone, profile: "https://instagram.com/janescookies", tag: "$29", ...o });
const siteTexts: string[] = [];
const keep = (t: string[]) => (siteTexts.push(...t), t);

// Normal alert.
assert.deepEqual(keep(site({})), [`Cookiesite lead $29: Jane | ${phone} | instagram.com/janescookies`]);
// Share link with tracking: shown short, still whole.
assert.deepEqual(keep(site({ profile: "https://www.instagram.com/janescookies?igsh=MXRhb2xqZ3J6" })), [
  `Cookiesite lead $29: Jane | ${phone} | instagram.com/janescookies`,
]);
// No name: the name part just goes.
assert.deepEqual(keep(site({ name: "" })), [`Cookiesite lead $29: ${phone} | instagram.com/janescookies`]);

// Long name: the name shrinks first, tag, phone and link stay whole.
const longSiteName = "Jane Alexandra Montgomery Wellington Smythe of the Old Baltimore Cookie Company Inc";
const ln = keep(site({ name: longSiteName, profile: "https://www.facebook.com/janes.cookies.baltimore.homemade" }));
assert.equal(ln.length, 1);
assert.ok(ln[0].startsWith("Cookiesite lead $29: Jane"), ln[0]);
assert.ok(ln[0].endsWith(`| ${phone} | facebook.com/janes.cookies.baltimore.homemade`), ln[0]);
assert.ok(!ln[0].includes(longSiteName), ln[0]); // the name was shortened

// Longer link: name at its shortest still doesn't fit with the tag, so the tag goes.
// Shown as 117 chars: fits with a 6 char name only once " $29" is gone.
const midLink = "https://www.facebook.com/" + "janescookiesbaltimore".repeat(5).slice(0, 104);
assert.equal(displayLink(midLink).length, 117);
const noTag = keep(site({ name: longSiteName, profile: midLink }));
assert.equal(noTag.length, 1);
assert.ok(noTag[0].startsWith("Cookiesite lead: "), noTag[0]);
assert.ok(noTag[0].endsWith(`${phone} | ${displayLink(midLink)}`), noTag[0]);

// Long link that can't share a text with the phone: alert without it, link
// whole in a second text.
const gmaps = "https://www.google.com/maps/place/Janes+Homemade+Cookies+and+Bakery+of+Baltimore/@39.2904,-76.6122,17z/data=!3m1!4b1!4m6!3m5!1s0x89c803:0x1a2b3c";
const split2 = keep(site({ profile: gmaps }));
assert.equal(split2.length, 2);
assert.equal(split2[0], `Cookiesite lead $29: Jane | ${phone}`);
assert.equal(split2[1], `Link for ${phone}: ${displayLink(gmaps)}`);
assert.ok(!split2[1].includes("https://") && split2[1].endsWith("1s0x89c803:0x1a2b3c"));

// Link longer than one text: never cut, the second text says where it is.
const huge2 = "https://example.com/" + "c".repeat(200);
const hugeSite = keep(site({ profile: huge2 }));
assert.equal(hugeSite.length, 2);
assert.equal(hugeSite[0], `Cookiesite lead $29: Jane | ${phone}`);
assert.ok(!hugeSite[1].includes("example.com"), hugeSite[1]);

// Every owner text is one plain 160 char segment.
for (const t of siteTexts) {
  assert.ok(t.length <= SMS_MAX, `${t.length}: ${t}`);
  assert.ok(/^[\x20-\x7E\n]*$/.test(t), t);
}

// No customer text for site leads, ever; every other variant as before.
const base = { duplicate: false, canPay: true, appointment: null, sendBookingText: false };
assert.equal(sendsCustomerOpener({ ...base, variant: "site" }), false);
assert.equal(sendsCustomerOpener({ ...base, variant: "site", sendBookingText: true }), false);
for (const v of ["", "lead", "barber", "ugc"]) assert.equal(sendsCustomerOpener({ ...base, variant: v }), true, v);
assert.equal(sendsCustomerOpener({ ...base, variant: "lead", duplicate: true }), false);
assert.equal(sendsCustomerOpener({ ...base, variant: "lead", canPay: false }), false);
assert.equal(sendsCustomerOpener({ ...base, variant: "booking", appointment: slot }), false);
assert.equal(sendsCustomerOpener({ ...base, variant: "booking", appointment: slot, sendBookingText: true }), true);

// ── Lead source (attribution) ──
assert.equal(cleanAttribution(undefined), null);
assert.equal(cleanAttribution("utm_campaign=x"), null);
assert.deepEqual(cleanAttribution({}), {});
assert.deepEqual(
  cleanAttribution({ utm_campaign: " cookie_popup ", ad: "{{ad.name}}", adid: 5, evil: "x", cmp: "a\nb", as: "y".repeat(200) }),
  { utm_campaign: "cookie_popup", cmp: "a b", as: "y".repeat(120) },
);
// No attribution object (older page): no source text at all.
assert.equal(ownerSourceText(null), null);
assert.equal(ownerSourceText(undefined), null);
assert.equal(ownerSourceText({}), "Source: direct");
assert.equal(ownerSourceText({ fbclick: "1" }), "Source: Meta ad (no tag)");
assert.equal(ownerSourceText({ utm_source: "facebook", utm_medium: "paid" }), "Source: facebook paid (no campaign tag)");
// The live ads: utm_campaign + utm_content.
const live = { utm_source: "facebook", utm_medium: "paid", utm_campaign: "cookie_popup", utm_content: "prettybaked_hosting3", fbclick: "1" };
assert.equal(ownerSourceText(live), "Source: cookie_popup / prettybaked_hosting3");
// Future ads: utm first, then the ad set name from the macros.
assert.equal(
  ownerSourceText({ ...live, cmp: "Cookie Popup Dec 13", as: "Broad US 25-55", ad: "Pretty Baked hosting 3", adid: "1202" }),
  "Source: cookie_popup / Broad US 25-55 / prettybaked_hosting3",
);
assert.equal(ownerSourceText({ cmp: "Cookie Popup", as: "Broad", ad: "PB 3" }), "Source: Cookie Popup / Broad / PB 3");
assert.equal(ownerSourceText({ cmpid: "1", asid: "2", adid: "3" }), "Source: 1 / 2 / 3");
// Long names: campaign then ad set shrink; the ad name stays whole.
const adName = "Pretty Baked hosting 3 - talking head v2 - feed safe - 15s - Dec 12 relaunch";
const longSrc = ownerSourceText({ cmp: "C".repeat(120), as: "S".repeat(120), ad: adName })!;
assert.ok(longSrc.length <= SMS_MAX, longSrc);
assert.ok(longSrc.endsWith(` / ${adName}`), longSrc);
assert.ok(longSrc.startsWith("Source: CCCC"), longSrc);
// Every key at the 120 max still fits one segment.
const maxed = ownerSourceText({ utm_campaign: "c".repeat(120), as: "s".repeat(120), utm_content: "a".repeat(120) })!;
assert.ok(maxed.length <= SMS_MAX, String(maxed.length));
assert.ok(maxed.includes("a".repeat(100)), maxed);
// Emoji and curly quotes become plain ASCII (one GSM-7 segment).
const fancy = ownerSourceText({ cmp: "Cookie \u{1F36A} \u2018popup\u2019", ad: "Jane\u2019s ad \u2014 v2" })!;
assert.ok(/^[\x20-\x7E]+$/.test(fancy), fancy);
assert.equal(fancy, "Source: Cookie 'popup' / Jane's ad - v2");

// Page line: host + path on top, then the Source line, one 160 char segment.
const pageCall = ownerSourceText(live, "https://lead.primehub.dev/cookie/call?utm_source=x#top")!;
assert.equal(pageCall, "Page: lead.primehub.dev/cookie/call\nSource: cookie_popup / prettybaked_hosting3");
assert.equal(ownerSourceText({}, "https://lead.primehub.dev/cookie/text/"), "Page: lead.primehub.dev/cookie/text\nSource: direct");
// No attribution but a page: the Page line alone.
assert.equal(ownerSourceText(null, "https://lead.primehub.dev/cookie/call"), "Page: lead.primehub.dev/cookie/call");
assert.equal(ownerSourceText(null, ""), null);
assert.equal(ownerSourceText(live, ""), ownerSourceText(live));
// Source shrinks first so the page stays whole.
const pageLong = ownerSourceText({ cmp: "C".repeat(120), as: "S".repeat(120), ad: adName }, "https://lead.primehub.dev/cookie/call")!;
assert.ok(pageLong.length <= SMS_MAX, pageLong);
assert.ok(pageLong.startsWith("Page: lead.primehub.dev/cookie/call\nSource: "), pageLong);
assert.ok(pageLong.endsWith(adName), pageLong);
// Page is truncated only as a last resort, still one segment and plain ASCII.
const pageHuge = ownerSourceText({ cmp: "C".repeat(120), as: "S".repeat(120), ad: adName }, "https://lead.primehub.dev/" + "p".repeat(180))!;
assert.ok(pageHuge.length <= SMS_MAX, String(pageHuge.length));
assert.ok(/^[\x20-\x7E\n]+$/.test(pageHuge), pageHuge);
assert.ok(pageHuge.includes("\nSource: "), pageHuge);
console.log("\nExample page + source:\n" + pageCall + "\n");

console.log("website-design-leads tests passed");
console.log("\nExample owner texts:\n");
console.log(paid[0] + "\n");
console.log(free[0] + "\n");
console.log(siteTexts[0] + "\n");
console.log(ln[0] + "\n");
console.log(noTag[0] + "\n");
console.log(split2.join("\n  then: ") + "\n");
console.log(hugeSite.join("\n  then: ") + "\n");
console.log(ownerSourceText(live) + "\n");
console.log(longSrc);

// ── database down ──
type Mode = "ok" | "402" | "hang" | "slotTaken" | "upsertFails" | "duplicate" | "openerWritesFail";
const net = {
  db: "402" as Mode,
  // true = works, false = errors, "hang" = never answers,
  // "hangAfterFirst" = the alert goes out, the follow-up never answers.
  twilio: true as boolean | "hang" | "hangAfterFirst",
  email: true,
  queries: [] as string[],
  texts: [] as { To: string; From: string; Body: string }[],
  emails: [] as { from: string; to: string[]; subject: string; text: string }[],
  logs: [] as string[],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const quota = () => new Response("Your project has exceeded the quota.", { status: 402 });
const rows = (r: string[][] = []) =>
  json({ command: "SELECT", rowCount: r.length, rowAsArray: true, fields: r.length ? [{ name: "id", dataTypeID: 23 }] : [], rows: r });

globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  if (url.includes("api.twilio.com")) {
    if (net.twilio === "hang" || (net.twilio === "hangAfterFirst" && net.texts.length)) return new Promise<Response>(() => {});
    if (!net.twilio) return json({ message: `The 'To' number ${OWNER_ALERT_NUMBER} is not valid` }, 400);
    const p = new URLSearchParams(String(init.body));
    net.texts.push({ To: p.get("To")!, From: p.get("From")!, Body: p.get("Body")! });
    return json({ sid: `SM${net.texts.length}` }, 201);
  }
  if (url.includes("api.resend.com")) {
    if (!net.email) return json({ message: "nope" }, 500);
    net.emails.push(JSON.parse(init.body));
    return json({ id: "e1" });
  }
  assert.ok(url.includes("neon.test"), `unexpected fetch: ${url}`);
  const query: string = JSON.parse(init.body).query;
  net.queries.push(query);
  if (net.db === "402") return quota();
  if (net.db === "hang") return new Promise<Response>(() => {});
  if (net.db === "slotTaken" && query.includes("INSERT INTO website_design_leads"))
    return json({ message: 'duplicate key value violates unique constraint "website_design_leads_appt_uq"', code: "23505" }, 400);
  if (net.db === "upsertFails" && query.includes("INSERT INTO dialer_leads")) return quota();
  if (net.db === "openerWritesFail" && /dialer_messages \(phone|status = 'sms_sent'/.test(query)) return quota();
  if (net.db === "duplicate" && query.includes("SELECT id FROM website_design_leads")) return rows([["1"]]);
  return rows();
}) as typeof fetch;

Object.assign(process.env, {
  DATABASE_URL: "postgresql://u:p@db.neon.test/app",
  TWILIO_ACCOUNT_SID: "ACtest",
  TWILIO_AUTH_TOKEN: "test",
  TWILIO_FROM_NUMBER: "+15555550100",
  RESEND_API_KEY: "re_test",
  OWNER_ALERT_EMAIL: "owner@example.test",
  PRIMEHUB_LEAD_SECRET: "s",
});
delete process.env.STORAGE_URL;
delete process.env.STORAGE_POSTGRES_URL;
delete process.env.SETUP_CALL_OWNER_EMAIL;
delete process.env.SETUP_CALL_FROM_EMAIL;

const realError = console.error;
console.error = (...a: unknown[]) => void net.logs.push(a.map(String).join(" "));

const reset = (db: Mode, o: { twilio?: typeof net.twilio; email?: boolean } = {}) => {
  net.db = db;
  net.twilio = o.twilio ?? true;
  net.email = o.email ?? true;
  net.queries = [];
  net.texts = [];
  net.emails = [];
  net.logs = [];
};
const profileLink = "https://instagram.com/testperson";
const booking = {
  business: "Test Person",
  name: "Test Person",
  phone: "5555550123",
  canPay: true,
  page: "https://lead.primehub.dev/cookie/call",
  appointment: slot,
  niche: "cookie",
  profile: profileLink,
  tag: "call page",
  attribution: { utm_campaign: "cookie_popup", utm_content: "video1" },
};
const expectedTexts = [
  ...ownerBookingAlertTexts({ niche: "cookie", name: "Test Person", business: "Test Person", phone, appointmentIso: slot, profile: profileLink, tag: "call page" }),
  ownerSourceText(booking.attribution, booking.page)!,
];
const bodies = () => net.texts.map((t) => t.Body);
const request = (path: string, body?: unknown) =>
  new NextRequest(`https://x.test/api/website-design-lead${path}`, {
    method: body ? "POST" : "GET",
    headers: { "x-primehub-secret": "s", "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const noPrivateLogs = () => {
  for (const l of net.logs) {
    assert.ok(!/Test Person|5555550123/.test(l) && !l.includes(OWNER_ALERT_NUMBER), l);
  }
};

async function databaseDownTests() {
  // 402 on every query: same texts, one email with everything, ok, saved:false.
  reset("402");
  let r = await createWebsiteDesignLead(booking);
  assert.deepEqual(r, { ok: true, phone, duplicate: false, leadSms: "scheduled", ownerSms: "SM1", saved: false });
  assert.deepEqual(bodies(), expectedTexts);
  assert.ok(net.texts.every((t) => t.To === OWNER_ALERT_NUMBER));
  assert.equal(net.emails.length, 1);
  const mail = net.emails[0];
  assert.deepEqual(mail.to, ["owner@example.test"]);
  assert.equal(mail.from, "Montivaro <calls@montivaro.com>");
  for (const part of [phone, "Name: Test Person", "Call time (Eastern): Sat Dec 12 at 3:00pm EST", profileLink, "Niche: cookie", "Tag: call page", booking.page, "Ad utm_campaign: cookie_popup", "only saved copy"])
    assert.ok(mail.text.includes(part), part);
  assert.equal(net.logs.filter((l) => l.includes("database failed (lead NOT saved)")).length, 1);
  noPrivateLogs();
  const sample = { texts: bodies(), mail };

  // Every other field we can be given is on the email.
  reset("402");
  await createWebsiteDesignLead({
    business: "Test Shop", name: "Test Person", phone: "5555550123", canPay: false, page: "/ugc",
    bookingLink: "https://booksy.com/x", applicant: { social: "@tester", experience: "two years" },
    gbp: { name: "Test Shop LLC", mapsUrl: "https://maps.google.com/?cid=1" },
  });
  for (const part of ["Business: Test Shop", "Booking link: https://booksy.com/x", "Applicant social: @tester", "Applicant experience: two years", "Google profile name: Test Shop LLC", "Google profile link: https://maps.google.com/?cid=1", "Can pay: no", "Page: /ugc"])
    assert.ok(net.emails[0].text.includes(part), part);
  // The words we wrote have no dashes.
  reset("402");
  await createWebsiteDesignLead({ business: "Shop", name: "A", phone: "5555550123", canPay: true });
  assert.ok(!/[-\u2013\u2014]/.test(net.emails[0].subject + net.emails[0].text), net.emails[0].text);

  // Bad input is refused before any database call, down or not.
  reset("402");
  await assert.rejects(createWebsiteDesignLead({ ...booking, phone: "123" }), /Bad phone number/);
  await assert.rejects(createWebsiteDesignLead({ ...booking, business: " " }), /Missing business name/);
  assert.equal(net.queries.length + net.texts.length + net.emails.length, 0);
  let res: Response = await leadRoute(request("", { ...booking, variant: "booking", phone: "123" }));
  assert.equal(res.status, 400);

  // Text fails, email works: still ok.
  reset("402", { twilio: false });
  r = await createWebsiteDesignLead(booking);
  assert.equal(r.saved, false);
  assert.equal(r.ownerSms, null);
  assert.equal(net.emails.length, 1);
  noPrivateLogs();

  // Email fails, text works: still ok.
  reset("402", { email: false });
  r = await createWebsiteDesignLead(booking);
  assert.equal(r.ownerSms, "SM1");
  assert.deepEqual(bodies(), expectedTexts);

  // Both fail: error, and the route does not say success.
  reset("402", { twilio: false, email: false });
  await assert.rejects(createWebsiteDesignLead(booking), /Could not save your request/);
  res = await leadRoute(request("", { ...booking, variant: "booking" }));
  assert.equal(res.status, 502);

  // No owner address set: the email counts as not sent.
  delete process.env.OWNER_ALERT_EMAIL;
  reset("402");
  assert.equal((await createWebsiteDesignLead(booking)).ownerSms, "SM1");
  assert.equal(net.emails.length, 0);
  reset("402", { twilio: false });
  await assert.rejects(createWebsiteDesignLead(booking), /Could not save/);
  process.env.SETUP_CALL_OWNER_EMAIL = "other@example.test";
  reset("402");
  await createWebsiteDesignLead(booking);
  assert.deepEqual(net.emails[0].to, ["other@example.test"]);
  delete process.env.SETUP_CALL_OWNER_EMAIL;
  process.env.OWNER_ALERT_EMAIL = "owner@example.test";

  // Routes with the database down.
  reset("402");
  res = await leadRoute(request("", { ...booking, variant: "booking", tz: "America/New_York" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
  assert.ok(net.texts.every((t) => t.To === OWNER_ALERT_NUMBER), "no customer text for bookings");

  reset("402");
  res = await siteRoute(request("/site", { agreed: true, name: "Test Person", phone: "5555550123", profile: profileLink, niche: "cookie", tag: "$29", page: "https://lead.primehub.dev/cookie/text" }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).saved, false);
  assert.equal(net.texts[0].Body, ownerSiteLeadTexts({ niche: "cookie", name: "Test Person", phone, profile: profileLink, tag: "$29" })[0]);
  assert.ok(net.texts.every((t) => t.To === OWNER_ALERT_NUMBER));
  assert.equal(net.emails.length, 1);
  assert.ok(net.emails[0].text.includes("Type: cookie site"));

  reset("402");
  res = await bookedRoute(request("/booked"));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { booked: [] });
  assert.equal(net.logs.length, 1);

  // The customer opener still goes, and a database failure after it is not a failed text.
  reset("402");
  assert.equal(await sendLeadOpener(phone, "Test Person", "Shop", 0), "SM1");
  assert.equal(net.texts[0].To, phone);
  assert.ok(net.logs[0].includes("opener sent but not recorded"));
  noPrivateLogs();
  // A text that itself fails is still reported.
  reset("ok", { twilio: false });
  await assert.rejects(sendLeadOpener(phone, "Test Person", "Shop", 0), /Twilio/);

  // Healthy database: same texts, no email, same result shape.
  reset("ok");
  r = await createWebsiteDesignLead(booking);
  assert.deepEqual(r, { ok: true, phone, duplicate: false, leadSms: "scheduled", ownerSms: "SM1" });
  assert.deepEqual(bodies(), expectedTexts);
  assert.equal(net.emails.length, 0);
  assert.equal(net.logs.length, 0);
  reset("openerWritesFail");
  assert.equal(await sendLeadOpener(phone, "Test Person", "Shop", 0), "SM1");
  assert.deepEqual(await bookedSlots(), []);

  // Healthy: duplicate still skipped, taken slot still 409.
  reset("duplicate");
  assert.deepEqual(await createWebsiteDesignLead(booking), { ok: true, phone, duplicate: true, leadSms: null, ownerSms: null });
  assert.equal(net.texts.length + net.emails.length, 0);
  reset("slotTaken");
  await assert.rejects(createWebsiteDesignLead(booking), SlotTakenError);
  res = await leadRoute(request("", { ...booking, variant: "booking" }));
  assert.equal(res.status, 409);
  assert.equal(net.texts.length + net.emails.length, 0);

  // Lead row saved, only the dialer upsert fails: normal alert, no email.
  reset("upsertFails");
  r = await createWebsiteDesignLead(booking);
  assert.equal(r.saved, undefined);
  assert.deepEqual(bodies(), expectedTexts);
  assert.equal(net.emails.length, 0);
  assert.ok(net.logs[0].includes("database failed (lead saved)"));

  // Hanging database: given up after about 8 seconds.
  reset("hang");
  const started = Date.now();
  r = await createWebsiteDesignLead(booking);
  const took = Date.now() - started;
  assert.ok(took >= 7_900 && took < 9_500, String(took));
  assert.equal(r.saved, false);
  assert.deepEqual(bodies(), expectedTexts);
  assert.equal(net.emails.length, 1);

  // Lead saved but the owner text does not go out: the same email, saying so.
  const savedEmail = () => {
    assert.equal(net.emails.length, 1);
    const m = net.emails[0];
    assert.equal(m.subject, "Text did not go through: new booked call from Test Person");
    assert.ok(m.text.includes("The text alert for this booked call did not go through."), m.text);
    assert.ok(m.text.includes("The lead is saved in the inbox.") && m.text.includes(`Phone: ${phone}`), m.text);
    assert.ok(!m.text.includes("only saved copy"), m.text);
  };
  const stored = { ok: true, phone, duplicate: false, leadSms: "scheduled", ownerSms: null };

  reset("ok", { twilio: false });
  assert.deepEqual(await createWebsiteDesignLead(booking), stored);
  savedEmail();
  noPrivateLogs();

  reset("ok", { twilio: "hang" });
  let t0 = Date.now();
  assert.deepEqual(await createWebsiteDesignLead(booking), stored);
  assert.ok(Date.now() - t0 >= 9_900 && Date.now() - t0 < 12_000);
  savedEmail();

  delete process.env.TWILIO_FROM_NUMBER;
  reset("ok");
  res = await leadRoute(request("", { ...booking, variant: "booking" }));
  assert.equal(res.status, 200);
  assert.equal(net.texts.length, 0);
  savedEmail();
  process.env.TWILIO_FROM_NUMBER = "+15555550100";

  reset("ok", { twilio: false, email: false });
  assert.deepEqual(await createWebsiteDesignLead(booking), stored);
  assert.ok(net.logs.some((l) => l.includes("owner email not sent (lead saved)")));
  noPrivateLogs();

  // The alert went out and a follow-up text hangs: that counts as texted.
  reset("ok", { twilio: "hangAfterFirst" });
  r = await createWebsiteDesignLead(booking);
  assert.equal(r.ownerSms, "SM1");
  assert.equal(net.emails.length, 0);
  // Nothing saved and no email: the alert that did go out is enough.
  reset("402", { twilio: "hangAfterFirst", email: false });
  r = await createWebsiteDesignLead(booking);
  assert.equal(r.ownerSms, "SM1");
  assert.equal(r.saved, false);

  // Slow all the way: database timeout plus hanging text stays under 19 s.
  reset("hang", { twilio: "hang" });
  t0 = Date.now();
  assert.equal((await createWebsiteDesignLead(booking)).saved, false);
  assert.ok(Date.now() - t0 < 19_000, String(Date.now() - t0));

  console.error = realError;
  console.log("\ndatabase down tests passed");
  console.log("\nSample texts with the database down:\n\n" + sample.texts.join("\n\n"));
  console.log(`\nSample email:\n\nSubject: ${sample.mail.subject}\n\n${sample.mail.text}`);
}

databaseDownTests().catch((err) => {
  console.error = realError;
  console.error(err);
  process.exit(1);
});
