import { NextRequest, NextResponse, after } from "next/server";
import { createWebsiteDesignLead, ensureLeadSchema, sendLeadOpener, leadPageOpenerSms, LEAD_PAGE_OPENER_DELAY_MS, barberOpenerSms, LEAD_BARBER_OPENER_DELAY_MS, ugcOpenerSms, LEAD_UGC_OPENER_DELAY_MS, bookingOpenerSms, nicheBookingOpenerSms, cleanNiche, LEAD_BOOKING_OPENER_DELAY_MS, okTimeZone, SlotTakenError, cleanProfileLink, cleanLeadTag, sendsCustomerOpener, cleanAttribution } from "@/lib/websiteDesignLeads";
import { sql, twilio, twilioEnv } from "@/lib/dialer/core";

export const maxDuration = 60;

// Called server-to-server by primehub.dev/api/website-design-lead with the
// shared PRIMEHUB_LEAD_SECRET. Creates the lead, texts the lead + the owner
// from the local Twilio number, and registers the number for reply forwarding.
//
// GET (same secret) = diagnostics: which number sends, where its inbound SMS
// webhook points (must be /api/dialer/sms-inbound for forwarding to work), and
// the latest leads.

function authed(request: NextRequest): boolean {
  const secret = process.env.PRIMEHUB_LEAD_SECRET?.trim();
  if (!secret) return false;
  const given = request.headers.get("x-primehub-secret") || "";
  return given.length === secret.length && given === secret;
}

export async function POST(request: NextRequest) {
  if (!authed(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = await request.json().catch(() => ({}));
  try {
    const business = String(body?.business ?? "");
    const name = String(body?.name ?? "");
    const canPay = body?.canPay !== false;
    // "lead"   = primehub.dev/lead (no name field, its own opener, 10s delay).
    // "barber" = primehub.dev/barber-design-lead (booking link + mobile,
    //             its own opener, 20s delay, link-only owner alert).
    const variant = String(body?.variant ?? "");
    const bookingLink = String(body?.bookingLink ?? "");
    // "realestate" = lead.primehub.dev/realestate: a booked call slot plus the
    // agent's own time zone for their confirmation text.
    // "booking" = lead.primehub.dev/<niche>: the same call booking for other
    // trades, with a short niche label ("cookie shop") for both texts.
    const niche = variant === "booking" ? cleanNiche(body?.niche) : "";
    const appointment = (variant === "realestate" || niche) && body?.appointment ? String(body.appointment) : null;
    const tz = okTimeZone(body?.tz);
    const result = await createWebsiteDesignLead({
      business,
      name,
      phone: String(body?.phone ?? ""),
      canPay,
      page: String(body?.page ?? ""),
      gbp: body?.gbp && typeof body.gbp === "object" ? body.gbp : null,
      bookingLink,
      applicant: body?.applicant && typeof body.applicant === "object" ? body.applicant : null,
      appointment,
      niche,
      // lead.primehub.dev/cookie: Instagram, Facebook or Google Business
      // Profile link. Re-checked (http(s), 300 max) in createWebsiteDesignLead.
      profile: appointment ? cleanProfileLink(body?.profile) : "",
      // Niche bookings: which page it came from ("$29 page"), for the owner
      // alert only. Ignored for every other variant.
      tag: niche ? cleanLeadTag(body?.tag) : "",
      // Which campaign / ad set / ad (lead.primehub.dev). Every variant, no
      // niche gate: realestate sends it too. Absent from older callers.
      attribution: cleanAttribution(body?.attribution),
    });
    // Booked calls (lead.primehub.dev): no automated text to the customer for
    // now (owner, 2026-12-06). The owner alert still goes out from
    // createWebsiteDesignLead. Flip this to bring the confirmation text back.
    const SEND_BOOKING_CUSTOMER_TEXT = false;
    if (sendsCustomerOpener({ variant, duplicate: result.duplicate, canPay, appointment, sendBookingText: SEND_BOOKING_CUSTOMER_TEXT })) {
      // Respond now; the lead's opener text goes out ~7s later (10s for /lead).
      after(async () => {
        try {
          const sid = appointment
            ? await sendLeadOpener(
                result.phone, name, business, LEAD_BOOKING_OPENER_DELAY_MS,
                niche ? nicheBookingOpenerSms(niche, name, appointment, tz) : bookingOpenerSms(name, appointment, tz),
              )
            : variant === "ugc"
            ? await sendLeadOpener(result.phone, name, business, LEAD_UGC_OPENER_DELAY_MS, ugcOpenerSms(name || business))
            : variant === "barber"
            ? await sendLeadOpener(result.phone, name, business, LEAD_BARBER_OPENER_DELAY_MS, barberOpenerSms())
            : variant === "lead"
            ? await sendLeadOpener(result.phone, name, business, LEAD_PAGE_OPENER_DELAY_MS, leadPageOpenerSms(business))
            : await sendLeadOpener(result.phone, name, business);
          console.log("[website-design-lead] opener sent", { phone: result.phone, sid });
        } catch (err) {
          console.error("[website-design-lead] opener failed:", err);
        }
      });
    }
    return NextResponse.json(result);
  } catch (err: any) {
    if (err instanceof SlotTakenError) return NextResponse.json({ error: "Slot taken" }, { status: 409 });
    const msg = err?.message || "Lead failed";
    const status = /Bad phone|Missing business/.test(msg) ? 400 : 502;
    return NextResponse.json({ error: msg }, { status });
  }
}

export async function GET(request: NextRequest) {
  if (!authed(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  await ensureLeadSchema();
  const { from } = twilioEnv();
  let smsUrl: string | null = null;
  try {
    const res = await twilio(
      `/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(from)}`,
      undefined,
      "GET"
    );
    smsUrl = res?.incoming_phone_numbers?.[0]?.sms_url ?? null;
  } catch (err: any) {
    smsUrl = `lookup failed: ${err?.message || err}`;
  }
  const leads = (await sql()`
    SELECT id, phone, name, business, can_pay, page, gbp, attribution, created_at, last_inbound_at, last_owner_reply_at
    FROM website_design_leads ORDER BY created_at DESC LIMIT 20`) as any[];
  // Last few texts on each lead's thread (proves the delayed opener went out).
  const messages = (await sql()`
    SELECT m.phone, m.direction, left(m.body, 80) AS body, m.sid, m.created_at
    FROM dialer_messages m
    WHERE m.phone IN (SELECT phone FROM website_design_leads)
    ORDER BY m.created_at DESC LIMIT 20`) as any[];
  return NextResponse.json({
    from,
    inboundSmsWebhook: smsUrl,
    forwardingReady: typeof smsUrl === "string" && smsUrl.includes("/api/dialer/sms-inbound"),
    leads,
    messages,
  });
}
