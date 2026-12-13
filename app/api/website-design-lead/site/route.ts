import { NextRequest, NextResponse } from "next/server";
import { createWebsiteDesignLead, cleanNiche, cleanProfileLink, cleanLeadTag, cleanAttribution } from "@/lib/websiteDesignLeads";

// lead.primehub.dev/cookiesite: no call booking. The owner says yes to $29 a
// month if they like the site, we build it, and Ibrahim texts it to them
// himself from iMessage. So this saves the lead (website_design_leads with
// kind "cookie site", profile_link and page (the page URL keeps the
// utm_campaign / utm_content of the ad), plus the dialer lead) and texts
// ONLY the owner alert. There is deliberately no customer text here, now or
// later: no sendLeadOpener, no after().
//
// Its own path on purpose: an older deploy without it answers 404, so PrimeHub
// fails closed instead of the main route treating it as a default lead and
// sending that page's opener to the customer.

export const maxDuration = 30;

function authed(request: NextRequest): boolean {
  const secret = process.env.PRIMEHUB_LEAD_SECRET?.trim();
  if (!secret) return false;
  const given = request.headers.get("x-primehub-secret") || "";
  return given.length === secret.length && given === secret;
}

export async function POST(request: NextRequest) {
  if (!authed(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = await request.json().catch(() => ({}));
  const profile = cleanProfileLink(body?.profile);
  if (!profile) return NextResponse.json({ error: "Missing profile link" }, { status: 400 });
  // Only someone who said yes to $29 a month gets this far.
  if (body?.agreed !== true) return NextResponse.json({ error: "Not agreed" }, { status: 400 });
  try {
    const name = String(body?.name ?? "");
    const result = await createWebsiteDesignLead({
      kind: "site",
      niche: cleanNiche(body?.niche) || "cookie",
      // business labels the inbox thread and the dialer lead; the form has no
      // shop name, so PrimeHub sends the short link (or the name).
      business: String(body?.business ?? "") || name || profile,
      name,
      phone: String(body?.phone ?? ""),
      canPay: true,
      page: String(body?.page ?? ""),
      profile,
      tag: cleanLeadTag(body?.tag),
      // Which campaign / ad set / ad (lead.primehub.dev). Every variant, no
      // niche gate: realestate sends it too. Absent from older callers.
      attribution: cleanAttribution(body?.attribution),
    });
    return NextResponse.json(result);
  } catch (err: any) {
    const msg = err?.message || "Lead failed";
    const status = /Bad phone|Missing business/.test(msg) ? 400 : 502;
    return NextResponse.json({ error: msg }, { status });
  }
}
