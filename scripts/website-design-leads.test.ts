// Pure-logic checks for the booked-call owner alert in lib/websiteDesignLeads
// (no network, no DB, nothing is texted).
// Run: npx -y tsx scripts/website-design-leads.test.ts
import assert from "node:assert/strict";
import {
  cleanLeadTag,
  ownerBookingAlertTexts,
  ownerNicheBookingSms,
  nicheBookingOpenerSms,
  SMS_MAX,
} from "../lib/websiteDesignLeads";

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
const plain = ownerNicheBookingSms("cookie shop", "Jane Doe", "Sweet Crumbs Bakery", phone, slot);
assert.equal(plain, `Cookie shop site call: Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}`);
assert.deepEqual(
  ownerBookingAlertTexts({ niche: "cookie shop", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot }),
  [plain],
);
// Realestate ignores a tag entirely.
const re = ownerBookingAlertTexts({ name: "Jane Doe", business: "Acme Realty", phone, appointmentIso: slot, tag: "$29 page" });
assert.deepEqual(re, [`RE website call: Sat Dec 12 at 3:00pm EST | Jane Doe | Acme Realty | ${phone}`]);

// ── With a tag ──
const paid = ownerBookingAlertTexts({
  niche: "cookie shop", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page",
  profile: "https://instagram.com/sweetcrumbs",
});
assert.deepEqual(paid, [
  `Cookie shop site call ($29 page): Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}\nProfile: https://instagram.com/sweetcrumbs`,
]);
const free = ownerBookingAlertTexts({
  niche: "cookie shop", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "no price page",
  profile: "https://instagram.com/sweetcrumbs",
});
assert.deepEqual(free, [
  `Cookie shop site call (no price page): Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}\nProfile: https://instagram.com/sweetcrumbs`,
]);
for (const t of [...paid, ...free]) assert.ok(t.length <= SMS_MAX, t);

// Long business: the name shrinks, the tag and phone stay.
const longBiz = ownerNicheBookingSms("cookie shop", "Jane Doe", "The Most Wonderful Homemade Cookie Company Of Greater Baltimore", phone, slot, "no price page");
assert.ok(longBiz.startsWith("Cookie shop site call (no price page): "), longBiz);
assert.ok(longBiz.endsWith(phone), longBiz);
assert.ok(longBiz.length <= SMS_MAX);

// Long name too: no room for the tag, so it goes and the phone is never cut.
const longName = "Jane Alexandra Montgomery-Wellington Smythe of the Old Baltimore Cookie Co"; // 75 chars
const crowded = ownerNicheBookingSms("cookie shop", longName, "The Most Wonderful Homemade Cookie Company", phone, slot, "no price page");
assert.ok(crowded.startsWith("Cookie shop site call: "), crowded);
assert.ok(crowded.endsWith(phone), crowded);
assert.ok(crowded.length <= SMS_MAX);

// Long profile link: the alert keeps its tag, the link follows on its own.
const longLink = "https://www.google.com/maps/place/Sweet+Crumbs+Bakery/@39.2904,-76.6122,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x123";
const split = ownerBookingAlertTexts({
  niche: "cookie shop", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page", profile: longLink,
});
assert.equal(split.length, 2);
assert.equal(split[0], `Cookie shop site call ($29 page): Sat Dec 12 at 3:00pm EST | Jane Doe | Sweet Crumbs Bakery | ${phone}`);
assert.equal(split[1], `Profile for ${phone}: ${longLink}`);

// Every owner text is one 160 char segment, even with a very long share link.
const igLink = "https://www.instagram.com/sweetcrumbsbakery?igsh=" + "a".repeat(140);
const ig = ownerBookingAlertTexts({
  niche: "cookie shop", name: "Jane Doe", business: "Sweet Crumbs Bakery", phone, appointmentIso: slot, tag: "$29 page", profile: igLink,
});
assert.equal(ig.length, 2);
assert.equal(ig[1], `Profile for ${phone}: https://www.instagram.com/sweetcrumbsbakery`);
const huge = "https://example.com/" + "b".repeat(200);
const hugeTexts = ownerBookingAlertTexts({ niche: "cookie shop", name: "Jane Doe", business: "X", phone, appointmentIso: slot, profile: huge });
for (const t of [...ig, ...split, ...paid, ...free]) assert.ok(t.length <= SMS_MAX, `${t.length}: ${t}`);
assert.equal(hugeTexts.length, 2); // a link that can't fit any way is still sent whole, never cut

// Customer text never carries a tag (it doesn't take one).
assert.ok(!nicheBookingOpenerSms("cookie shop", "Jane Doe", slot, "America/New_York").includes("page)"));

console.log("website-design-leads tests passed");
console.log("\nExample owner texts:\n");
console.log(paid[0] + "\n");
console.log(free[0]);
