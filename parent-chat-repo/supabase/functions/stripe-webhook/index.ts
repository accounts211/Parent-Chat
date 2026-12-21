// Supabase Edge Function: stripe-webhook
// Deploy via: Supabase Dashboard → Edge Functions → Create function → name it
// "stripe-webhook" → paste this in → Deploy.
//
// Then set these secrets (Dashboard → Edge Functions → stripe-webhook → Secrets,
// or Project Settings → Edge Functions → Secrets):
//   STRIPE_SECRET_KEY        (Stripe Dashboard → Developers → API keys)
//   STRIPE_WEBHOOK_SECRET    (created when you add the webhook endpoint below)
//   SUPABASE_URL             (Project Settings → API)
//   SUPABASE_SERVICE_ROLE_KEY (Project Settings → API — keep this secret, never
//                              put it in the frontend code)
//
// Then in Stripe Dashboard → Developers → Webhooks → Add endpoint, use:
//   https://<your-project-ref>.functions.supabase.co/stripe-webhook
// and select the "checkout.session.completed" and
// "customer.subscription.deleted" events.
//
// How a payment is matched to a member:
//   1. The Upgrade button sends the signed-in member's id to Stripe as
//      client_reference_id. We use it if it is a well-formed id that belongs
//      to a real member. (Anyone can edit that value in the payment link URL,
//      so it is never trusted on its own.)
//   2. Otherwise we fall back to the email typed at checkout.
//
// How retries are kept safe:
//   An event is only recorded as handled AFTER its work has succeeded. If
//   anything fails we answer with an error, so Stripe sends the event again
//   later. Granting Premium only changes members who are not Premium yet, so
//   a repeated or duplicate event never grants twice or resets premium_since.

export interface WebhookConfig {
  webhookSecret: string;
  supabaseUrl: string;
  serviceRoleKey: string;
  stripeSecretKey: string;
  fetch: typeof fetch;
  now?: () => number;
}

if (typeof Deno !== "undefined") {
  const config: WebhookConfig = {
    webhookSecret: Deno.env.get("STRIPE_WEBHOOK_SECRET")!,
    supabaseUrl: Deno.env.get("SUPABASE_URL")!,
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    stripeSecretKey: Deno.env.get("STRIPE_SECRET_KEY")!,
    fetch: (input, init) => fetch(input, init),
  };
  Deno.serve((req) => handleStripeWebhook(req, config));
}

export async function handleStripeWebhook(req: Request, config: WebhookConfig): Promise<Response> {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const signature = req.headers.get("Stripe-Signature");
  const body = await req.text();
  const now = config.now ?? Date.now;

  let event: any;
  try {
    event = await verifyStripeEvent(body, signature ?? "", config.webhookSecret, now());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("Webhook signature error:", message);
    return new Response(`Webhook Error: ${message}`, { status: 400 });
  }
  if (!event?.id) return new Response("Webhook Error: event has no id", { status: 400 });

  try {
    if (await isEventHandled(config, event.id)) {
      return new Response("ok", { status: 200 });
    }

    if (event.type === "checkout.session.completed") {
      await handleCheckoutCompleted(config, event.data?.object ?? {}, now());
    } else if (event.type === "customer.subscription.deleted") {
      await handleSubscriptionDeleted(config, event.data?.object ?? {});
    }

    await markEventHandled(config, event.id, event.type);
    return new Response("ok", { status: 200 });
  } catch (err) {
    // Not recorded as handled, so Stripe will retry this event.
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Webhook processing error for ${event.id}:`, message);
    return new Response(`Webhook Error: ${message}`, { status: 500 });
  }
}

async function handleCheckoutCompleted(config: WebhookConfig, session: any, nowMs: number) {
  const email = cleanEmail(session.customer_details?.email || session.customer_email);
  const memberId =
    (await findMemberById(config, session.client_reference_id)) ??
    (email ? await findMemberByEmail(config, email) : null);

  if (!memberId) {
    // Fail loudly: Stripe shows the event as failing and keeps retrying, so a
    // payer who has not finished signing up yet still gets Premium later.
    throw new Error(`No member matches checkout session ${session.id ?? "(no id)"}`);
  }
  await grantPremium(config, memberId, nowMs);
}

async function handleSubscriptionDeleted(config: WebhookConfig, sub: any) {
  let memberId: string | null = null;

  if (typeof sub.id === "string" && sub.id) {
    const ref = await fetchCheckoutReferenceForSubscription(config, sub.id);
    memberId = await findMemberById(config, ref);
  }
  if (!memberId && typeof sub.customer === "string" && sub.customer) {
    const email = cleanEmail(await fetchCustomerEmail(config, sub.customer));
    if (email) memberId = await findMemberByEmail(config, email);
  }

  if (!memberId) {
    // Nothing to revoke (e.g. the member deleted their account).
    console.warn(`No member matches cancelled subscription ${sub.id ?? "(no id)"}`);
    return;
  }
  await revokePremium(config, memberId);
}

// ---------- Member lookups and updates ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

async function findMemberById(config: WebhookConfig, candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || !UUID_RE.test(candidate)) return null;
  const rows = await supabaseRequest(
    config,
    "GET",
    `members?select=id&id=eq.${encodeURIComponent(candidate.toLowerCase())}`
  );
  return rows.length === 1 ? rows[0].id : null;
}

async function findMemberByEmail(config: WebhookConfig, email: string): Promise<string | null> {
  const rows = await supabaseRequest(
    config,
    "GET",
    `members?select=id&email=eq.${encodeURIComponent(email)}`
  );
  return rows.length === 1 ? rows[0].id : null;
}

async function grantPremium(config: WebhookConfig, memberId: string, nowMs: number) {
  // Only touches a member who is not Premium yet, so duplicates are harmless.
  await supabaseRequest(
    config,
    "PATCH",
    `members?id=eq.${encodeURIComponent(memberId)}&premium=is.false`,
    { premium: true, premium_since: new Date(nowMs).toISOString() }
  );
}

async function revokePremium(config: WebhookConfig, memberId: string) {
  await supabaseRequest(
    config,
    "PATCH",
    `members?id=eq.${encodeURIComponent(memberId)}`,
    { premium: false, premium_since: null }
  );
}

// ---------- Processed-event log ----------

async function isEventHandled(config: WebhookConfig, eventId: string): Promise<boolean> {
  const rows = await supabaseRequest(
    config,
    "GET",
    `stripe_events?select=event_id&event_id=eq.${encodeURIComponent(eventId)}`
  );
  return rows.length > 0;
}

async function markEventHandled(config: WebhookConfig, eventId: string, eventType: string) {
  const response = await config.fetch(`${config.supabaseUrl}/rest/v1/stripe_events`, {
    method: "POST",
    headers: supabaseHeaders(config),
    body: JSON.stringify({ event_id: eventId, event_type: eventType ?? "unknown" }),
  });
  // 409: a duplicate delivery running alongside this one recorded it first.
  if (response.status === 409) return;
  if (!response.ok) throw new Error(`Failed to record Stripe event: ${response.status}`);
}

function supabaseHeaders(config: WebhookConfig): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Prefer: "return=minimal",
    Authorization: `Bearer ${config.serviceRoleKey}`,
    apikey: config.serviceRoleKey,
  };
}

async function supabaseRequest(
  config: WebhookConfig,
  method: "GET" | "PATCH",
  path: string,
  body?: unknown
): Promise<any[]> {
  const response = await config.fetch(`${config.supabaseUrl}/rest/v1/${path}`, {
    method,
    headers: supabaseHeaders(config),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Supabase ${method} ${path.split("?")[0]} failed: ${response.status} ${text}`);
  }
  if (method !== "GET") return [];
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

// ---------- Stripe API ----------

async function stripeGet(config: WebhookConfig, path: string): Promise<any> {
  const response = await config.fetch(`https://api.stripe.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${config.stripeSecretKey}` },
  });
  if (!response.ok) throw new Error(`Stripe lookup ${path.split("?")[0]} failed: ${response.status}`);
  return response.json();
}

async function fetchCheckoutReferenceForSubscription(config: WebhookConfig, subscriptionId: string): Promise<string | null> {
  const data = await stripeGet(
    config,
    `checkout/sessions?subscription=${encodeURIComponent(subscriptionId)}&limit=1`
  );
  return data?.data?.[0]?.client_reference_id ?? null;
}

async function fetchCustomerEmail(config: WebhookConfig, customerId: string): Promise<string> {
  const data = await stripeGet(config, `customers/${encodeURIComponent(customerId)}`);
  return (data?.email ?? "") as string;
}

// ---------- Signature check ----------

async function verifyStripeEvent(body: string, signature: string, webhookSecret: string, nowMs: number): Promise<any> {
  if (!signature) throw new Error("Missing Stripe-Signature header");

  const parts = signature.split(",");
  const timestampPart = parts.find((part) => part.startsWith("t="));
  const timestamp = timestampPart ? Number(timestampPart.slice(2)) : NaN;

  if (!Number.isFinite(timestamp)) {
    throw new Error("Missing or invalid Stripe-Signature timestamp");
  }
  if (Math.abs(Math.floor(nowMs / 1000) - timestamp) > 300) {
    throw new Error("Stripe-Signature timestamp is outside the five-minute tolerance");
  }

  const hashes = parts
    .filter((part) => part.startsWith("v1="))
    .map((part) => part.slice(3));

  if (hashes.length === 0) {
    throw new Error("Missing Stripe-Signature v1 hash");
  }

  const digest = await hmacSha256Hex(webhookSecret, `${timestamp}.${body}`);
  const verified = hashes.some((candidate) => timingSafeEqual(candidate, digest));
  if (!verified) {
    throw new Error("Signature verification failed");
  }

  return JSON.parse(body);
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const digestBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))
  );
  return Array.from(digestBytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  if (aBytes.length !== bBytes.length) return false;

  let result = 0;
  for (let i = 0; i < aBytes.length; i++) {
    result |= aBytes[i] ^ bBytes[i];
  }
  return result === 0;
}
