import { NextRequest, NextResponse } from "next/server";
import { bookedSlots, logSafeError } from "@/lib/websiteDesignLeads";

// Taken call slots for lead.primehub.dev/realestate. Same shared secret as the
// lead route; returns ISO times only, never who booked them.
export async function GET(request: NextRequest) {
  const secret = process.env.PRIMEHUB_LEAD_SECRET?.trim();
  const given = request.headers.get("x-primehub-secret") || "";
  if (!secret || given.length !== secret.length || given !== secret) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  try {
    return NextResponse.json({ booked: await bookedSlots() });
  } catch (err) {
    // Database down: show every time as open. A booking still reaches the owner.
    console.error("[website-design-lead] booked lookup failed:", logSafeError(err));
    return NextResponse.json({ booked: [] });
  }
}
