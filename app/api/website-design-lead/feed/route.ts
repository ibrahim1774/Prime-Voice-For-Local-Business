import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/dialer/core";
import { ensureLeadSchema } from "@/lib/websiteDesignLeads";

// Read only feed for PrimeHub's lead site builder (a job on Ibrahim's Mac).
// It polls this about once a minute and builds a demo site for every new
// COOKIE lead that came in with a profile link (lead.primehub.dev/cookiesite,
// /cookie, /cookie29, /cookie49). Other niches (grooming, salon...) are left
// out. No phone numbers. Nothing here writes, texts or changes a lead.
//
//   GET ?after=<id>  -> { leads: [...], maxId }   leads with id > after, oldest first, max 50
//   GET              -> { leads: [], maxId }      just the current newest id (first run seeds from it)
//
// Its own key: x-leadbot-secret must match LEADBOT_FEED_SECRET (read only, so a
// leaked key can't send texts or change leads the way PRIMEHUB_LEAD_SECRET can).

export const maxDuration = 15;
export const dynamic = "force-dynamic";

function authed(request: NextRequest): boolean {
  const secret = process.env.LEADBOT_FEED_SECRET?.trim();
  if (!secret || secret.length < 24) return false;
  const given = request.headers.get("x-leadbot-secret") || "";
  return given.length === secret.length && given === secret;
}

export async function GET(request: NextRequest) {
  if (!authed(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const raw = request.nextUrl.searchParams.get("after");
  const after = raw === null ? null : Number.parseInt(raw, 10);
  if (raw !== null && (!Number.isFinite(after) || (after as number) < 0)) {
    return NextResponse.json({ error: "Bad after" }, { status: 400 });
  }
  try {
    await ensureLeadSchema();
    const q = sql();
    const top = (await q`SELECT COALESCE(MAX(id), 0)::int AS max FROM website_design_leads`) as any[];
    const maxId = Number(top[0]?.max ?? 0);
    if (after === null) return NextResponse.json({ leads: [], maxId });
    const rows = (await q`
      SELECT id, kind, page, name, business, profile_link, created_at
      FROM website_design_leads
      WHERE id > ${after} AND profile_link <> ''
        AND (kind = 'cookie site' OR page ~* '^https?://[^/]+/cookie(site|29|49)?/?([?#]|$)')
      ORDER BY id ASC
      LIMIT 50`) as any[];
    const leads = rows.map((r) => ({
      id: Number(r.id),
      kind: String(r.kind || ""),
      page: String(r.page || ""),
      name: String(r.name || ""),
      business: String(r.business || ""),
      profile: String(r.profile_link || ""),
      createdAt: new Date(r.created_at).toISOString(),
    }));
    return NextResponse.json({ leads, maxId });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Feed failed" }, { status: 502 });
  }
}
