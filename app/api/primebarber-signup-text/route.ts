import { NextRequest, NextResponse } from "next/server";
import { hasDb, twilioEnv } from "@/lib/dialer/core";
import { parseSignupRequest, runSignupText, secretMatches } from "@/lib/primebarberSignupLogic";
import { ensurePrimebarberSignupSchema, realDeps, recentSignupSends } from "@/lib/primebarberSignupTexts";

export const maxDuration = 30;

// POST /api/primebarber-signup-text
// Called server-to-server by the Prime Barber server (header
// x-primebarber-secret = PRIMEBARBER_SMS_SECRET) to text a barber who signed
// up but has not paid. Sent synchronously from TWILIO_FROM_NUMBER; each
// (phone, kind) and (userId, kind) is texted at most once.
// GET (same secret) = diagnostics, no full numbers or bodies.

function twilioConfigured(): boolean {
  try {
    twilioEnv();
    return true;
  } catch {
    return false;
  }
}

function check(request: NextRequest): NextResponse | null {
  const secret = process.env.PRIMEBARBER_SMS_SECRET?.trim();
  if (!secret || !hasDb() || !twilioConfigured()) {
    return NextResponse.json({ error: "not_configured" }, { status: 503 });
  }
  if (!secretMatches(request.headers.get("x-primebarber-secret"), secret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return null;
}

export async function POST(request: NextRequest) {
  const denied = check(request);
  if (denied) return denied;
  const raw = await request.json().catch(() => null);
  const parsed = parseSignupRequest(raw);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  try {
    await ensurePrimebarberSignupSchema();
    const out = await runSignupText(parsed.value, realDeps());
    return NextResponse.json(out.json, { status: out.http });
  } catch (err) {
    console.error("[primebarber-signup-text] failed:", err instanceof Error ? err.message : "error");
    return NextResponse.json({ error: "twilio" }, { status: 502 });
  }
}

export async function GET(request: NextRequest) {
  const denied = check(request);
  if (denied) return denied;
  const { from } = twilioEnv();
  const recent = await recentSignupSends();
  return NextResponse.json({ configured: true, from, recent });
}
