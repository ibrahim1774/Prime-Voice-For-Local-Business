import { ensureSchema, sql, twilioEnv } from "./dialer/core";
import { asciiSms } from "./websiteDesignLeads";
import { OWNER_ALERT_NUMBER } from "./setupCalls";
import { last4, type SignupDeps, type SignupRequest, type TwilioFailure } from "./primebarberSignupLogic";

// Prime Barber signup nudges: the Prime Barber server asks us to text a barber
// who signed up but has not paid. Sent from the same Twilio number as the
// website-design-lead texts; replies are forwarded to the owner by
// app/api/dialer/sms-inbound (see findSignupTextByPhone).

let ready = false;
export async function ensurePrimebarberSignupSchema() {
  await ensureSchema();
  if (ready) return;
  const q = sql();
  await q`CREATE TABLE IF NOT EXISTS primebarber_signup_texts (
    id serial PRIMARY KEY,
    phone text NOT NULL,
    user_id text NOT NULL,
    kind text NOT NULL,
    shop_name text NOT NULL DEFAULT '',
    status text NOT NULL DEFAULT 'reserved',
    sid text,
    error_code integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT primebarber_signup_texts_phone_kind UNIQUE (phone, kind),
    CONSTRAINT primebarber_signup_texts_user_kind UNIQUE (user_id, kind)
  )`;
  await q`ALTER TABLE primebarber_signup_texts ADD COLUMN IF NOT EXISTS last_inbound_at timestamptz`;
  await q`ALTER TABLE primebarber_signup_texts ADD COLUMN IF NOT EXISTS last_owner_reply_at timestamptz`;
  await q`CREATE INDEX IF NOT EXISTS primebarber_signup_texts_phone_idx ON primebarber_signup_texts (phone)`;
  ready = true;
}

async function sendSms(to: string, body: string) {
  const { sid, token, from } = twilioEnv();
  let resp: Response;
  try {
    resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: to, From: from, Body: body }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    // Network failure / timeout: unknown whether it went out; treated as retryable.
    return { ok: false as const, failure: { status: 0, code: null } satisfies TwilioFailure };
  }
  const json = (await resp.json().catch(() => ({}))) as { code?: unknown; sid?: unknown };
  if (!resp.ok) {
    const code = typeof json.code === "number" ? json.code : null;
    console.error("[primebarber-signup-text] twilio failed", { to4: last4(to), status: resp.status, code });
    return { ok: false as const, failure: { status: resp.status, code } satisfies TwilioFailure };
  }
  return { ok: true as const, sid: typeof json.sid === "string" ? json.sid : null };
}

export function realDeps(): SignupDeps {
  return {
    async reserve(r: SignupRequest) {
      const rows = (await sql()`
        INSERT INTO primebarber_signup_texts (phone, user_id, kind, shop_name)
        VALUES (${r.to}, ${r.userId}, ${r.kind}, ${r.shopName})
        ON CONFLICT DO NOTHING
        RETURNING id`) as { id: number }[];
      return rows[0]?.id ?? null;
    },
    async release(id) {
      await sql()`DELETE FROM primebarber_signup_texts WHERE id = ${id}`;
    },
    async mark(id, status, extra) {
      await sql()`
        UPDATE primebarber_signup_texts
        SET status = ${status}, sid = ${extra?.sid ?? null}, error_code = ${extra?.code ?? null}
        WHERE id = ${id}`;
    },
    async priorStatus(r) {
      const rows = (await sql()`
        SELECT status FROM primebarber_signup_texts
        WHERE kind = ${r.kind} AND (phone = ${r.to} OR user_id = ${r.userId})
        ORDER BY created_at ASC LIMIT 1`) as { status: string }[];
      return rows[0]?.status ?? null;
    },
    async firstTextAt(phone) {
      const rows = (await sql()`
        SELECT created_at FROM primebarber_signup_texts
        WHERE phone = ${phone} AND kind = 'pb_signup_1' LIMIT 1`) as { created_at: string }[];
      return rows[0] ? new Date(rows[0].created_at) : null;
    },
    async hasReplySince(phone, since) {
      const rows = (await sql()`
        SELECT 1 FROM dialer_messages
        WHERE phone = ${phone} AND direction = 'in' AND created_at > ${since.toISOString()}
        LIMIT 1`) as unknown[];
      return rows.length > 0;
    },
    send: sendSms,
    async logOutbound(phone, body, sid) {
      await sql()`
        INSERT INTO dialer_messages (phone, direction, body, sid, read)
        VALUES (${phone}, 'out', ${body}, ${sid}, true)`;
    },
  };
}

export interface SignupTextRow {
  id: number;
  phone: string;
  shop_name: string;
}

// Inbound hook: is this phone a barber we texted a signup nudge?
export async function findSignupTextByPhone(phone: string): Promise<SignupTextRow | null> {
  await ensurePrimebarberSignupSchema();
  const rows = (await sql()`
    SELECT id, phone, shop_name FROM primebarber_signup_texts
    WHERE phone = ${phone} AND status IN ('sent', 'unknown')
    ORDER BY created_at DESC LIMIT 1`) as SignupTextRow[];
  return rows[0] || null;
}

// Forward a barber's reply to the owner, labelled as a Prime Barber signup.
// ASCII only so the forward never drops to 70-char UCS-2 segments.
export async function forwardSignupReplyToOwner(row: SignupTextRow, body: string, mediaCount: number): Promise<void> {
  // Record the reply first so the owner's un-prefixed answer routes back here.
  await sql()`UPDATE primebarber_signup_texts SET last_inbound_at = now() WHERE id = ${row.id}`;
  const { sid, token, from } = twilioEnv();
  const text = body.trim() || (mediaCount ? "(photo)" : "");
  const shop = row.shop_name ? ` ${row.shop_name}` : "";
  const msg = `${asciiSms(`Prime Barber signup${shop} (${row.phone}):`)}\n${asciiSms(text)}`.slice(0, 1500);
  const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${sid}:${token}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: OWNER_ALERT_NUMBER, From: from, Body: msg }),
  });
  if (!resp.ok) throw new Error(`Twilio ${resp.status}`);
}

export async function recentSignupSends() {
  await ensurePrimebarberSignupSchema();
  const rows = (await sql()`
    SELECT kind, phone, status, created_at FROM primebarber_signup_texts
    ORDER BY created_at DESC LIMIT 20`) as { kind: string; phone: string; status: string; created_at: string }[];
  return rows.map((r) => ({ kind: r.kind, phone_last4: last4(r.phone), status: r.status, created_at: r.created_at }));
}


// ── owner relay support (used by relayOwnerReply) ───────────────────────────

export interface SignupRelayTarget {
  phone: string;
  shop_name: string;
  at: string; // last_inbound_at
}

// Most recent barber who replied to a signup nudge, optionally by last 4 digits.
export async function latestSignupInbound(last4Digits?: string): Promise<SignupRelayTarget | null> {
  await ensurePrimebarberSignupSchema();
  const rows = last4Digits
    ? ((await sql()`
        SELECT phone, shop_name, last_inbound_at AS at FROM primebarber_signup_texts
        WHERE last_inbound_at IS NOT NULL AND phone LIKE ${"%" + last4Digits}
        ORDER BY last_inbound_at DESC LIMIT 1`) as SignupRelayTarget[])
    : ((await sql()`
        SELECT phone, shop_name, last_inbound_at AS at FROM primebarber_signup_texts
        WHERE last_inbound_at IS NOT NULL
        ORDER BY last_inbound_at DESC LIMIT 1`) as SignupRelayTarget[]);
  return rows[0] || null;
}

export async function markSignupOwnerReply(phone: string): Promise<void> {
  await sql()`UPDATE primebarber_signup_texts SET last_owner_reply_at = now() WHERE phone = ${phone}`;
}
