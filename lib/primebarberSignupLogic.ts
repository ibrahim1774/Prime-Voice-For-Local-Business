// Pure logic for POST /api/primebarber-signup-text (no DB, no Twilio, no
// imports) so it can be exercised with fakes. The DB / Twilio glue lives in
// primebarberSignupTexts.ts.

import { createHash, timingSafeEqual } from "node:crypto";

export const SIGNUP_KINDS = ["pb_signup_1", "pb_signup_2"] as const;
export type SignupKind = (typeof SIGNUP_KINDS)[number];

export type SkipReason = "duplicate" | "replied" | "opted_out" | "invalid_number";

export interface SignupRequest {
  to: string; // +1XXXXXXXXXX
  body: string;
  kind: SignupKind;
  userId: string;
  shopName: string;
  noReplySince: Date | null;
}

export type ParseResult = { ok: true; value: SignupRequest } | { ok: false; error: string };

// US numbers only: +1 then a 10-digit NANP number (area/exchange start 2-9).
export function normalizeUsPhone(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const digits = input.replace(/\D/g, "");
  let ten: string;
  if (digits.length === 10) ten = digits;
  else if (digits.length === 11 && digits.startsWith("1")) ten = digits.slice(1);
  else return null;
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null;
  return `+1${ten}`;
}

export function last4(phone: string): string {
  return phone.replace(/\D/g, "").slice(-4);
}

export function parseSignupRequest(raw: unknown): ParseResult {
  const b = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const to = normalizeUsPhone(b.to);
  if (!to) return { ok: false, error: "invalid_to" };
  const body = typeof b.body === "string" ? b.body : "";
  if (body.length < 1 || body.length > 160) return { ok: false, error: "invalid_body" };
  const kind = SIGNUP_KINDS.find((k) => k === b.kind);
  if (!kind) return { ok: false, error: "invalid_kind" };
  const userId = typeof b.userId === "string" ? b.userId.trim() : "";
  if (!userId || userId.length > 200) return { ok: false, error: "invalid_userId" };
  const shopName = typeof b.shopName === "string" ? b.shopName.trim().slice(0, 80) : "";
  let noReplySince: Date | null = null;
  if (b.noReplySince !== undefined && b.noReplySince !== null && b.noReplySince !== "") {
    const d = typeof b.noReplySince === "string" ? new Date(b.noReplySince) : new Date(NaN);
    if (Number.isNaN(d.getTime())) return { ok: false, error: "invalid_noReplySince" };
    noReplySince = d;
  }
  return { ok: true, value: { to, body, kind, userId, shopName, noReplySince } };
}

// Constant-time secret compare (hash both so lengths never leak).
export function secretMatches(given: string | null | undefined, expected: string): boolean {
  if (!expected) return false;
  const a = createHash("sha256").update(given ?? "").digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export type TwilioFailure = { status: number; code: number | null };

export type FailureClass = "opted_out" | "invalid_number" | "retryable" | "unknown" | "permanent";

export function classifyTwilioFailure(f: TwilioFailure): FailureClass {
  if (f.code === 21610) return "opted_out";
  // 21211 invalid To, 21214 To not reachable, 21612 can't route, 21614 not a
  // mobile number, 21408 region not enabled, 21217 no match for To.
  if (f.code !== null && [21211, 21214, 21217, 21408, 21612, 21614].includes(f.code)) return "invalid_number";
  // Only an HTTP response of 429/5xx proves Twilio did not accept the message.
  if (f.status === 429 || f.status >= 500) return "retryable";
  // status 0 = network error / timeout / abort: Twilio may have accepted it.
  if (f.status === 0) return "unknown";
  return "permanent";
}

export interface SignupDeps {
  /** INSERT ... ON CONFLICT DO NOTHING RETURNING; null = conflict (duplicate). */
  reserve(r: SignupRequest): Promise<number | null>;
  release(id: number): Promise<void>;
  mark(id: number, status: string, extra?: { sid?: string | null; code?: number | null }): Promise<void>;
  hasReplySince(phone: string, since: Date): Promise<boolean>;
  send(to: string, body: string): Promise<{ ok: true; sid: string | null } | { ok: false; failure: TwilioFailure }>;
  logOutbound(phone: string, body: string, sid: string | null): Promise<void>;
}

export type SignupOutcome =
  | { http: 200; json: { status: "sent"; sid: string | null } }
  | { http: 200; json: { status: "skipped"; reason: SkipReason } }
  | { http: 502; json: { error: "twilio" } };

export async function runSignupText(req: SignupRequest, d: SignupDeps): Promise<SignupOutcome> {
  const id = await d.reserve(req);
  if (id === null) return { http: 200, json: { status: "skipped", reason: "duplicate" } };

  if (req.noReplySince && (await d.hasReplySince(req.to, req.noReplySince))) {
    await d.mark(id, "skipped_replied");
    return { http: 200, json: { status: "skipped", reason: "replied" } };
  }

  const res = await d.send(req.to, req.body);
  if (res.ok) {
    await d.mark(id, "sent", { sid: res.sid });
    // A logging failure must not turn a delivered text into a retryable error.
    await d.logOutbound(req.to, req.body, res.sid).catch(() => {});
    return { http: 200, json: { status: "sent", sid: res.sid } };
  }

  const cls = classifyTwilioFailure(res.failure);
  if (cls === "opted_out") {
    await d.mark(id, "skipped_opted_out", { code: res.failure.code });
    return { http: 200, json: { status: "skipped", reason: "opted_out" } };
  }
  if (cls === "invalid_number") {
    await d.mark(id, "skipped_invalid_number", { code: res.failure.code });
    return { http: 200, json: { status: "skipped", reason: "invalid_number" } };
  }
  if (cls === "retryable") {
    await d.release(id); // caller may retry
  } else if (cls === "unknown") {
    await d.mark(id, "unknown", { code: res.failure.code }); // never risk a double text
  } else {
    await d.mark(id, "failed", { code: res.failure.code });
  }
  return { http: 502, json: { error: "twilio" } };
}
