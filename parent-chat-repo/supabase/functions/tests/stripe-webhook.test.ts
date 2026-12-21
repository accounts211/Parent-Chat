// Tests for the stripe-webhook function. They use a fake Supabase and a fake
// Stripe, so no live data is touched.
//
// Run with:  npm test
// (Node 22+:  node --experimental-strip-types --test supabase/functions/tests/)

import { test } from "node:test";
import assert from "node:assert/strict";
import { handleStripeWebhook, hmacSha256Hex } from "../stripe-webhook/index.ts";
import type { WebhookConfig } from "../stripe-webhook/index.ts";

const SECRET = "whsec_test";
const NOW = Date.parse("2026-12-21T12:00:00Z");
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

type Member = { id: string; email: string; premium: boolean; premium_since: string | null };

function makeWorld() {
  const members: Member[] = [
    { id: ALICE_ID, email: "alice@example.com", premium: false, premium_since: null },
    { id: BOB_ID, email: "bob@example.com", premium: false, premium_since: null },
  ];
  const stripeEvents = new Set<string>();
  const stripeSessionsBySubscription: Record<string, { client_reference_id: string | null }> = {};
  const stripeCustomers: Record<string, { email: string }> = {};
  const world = {
    members,
    stripeEvents,
    stripeSessionsBySubscription,
    stripeCustomers,
    failNextMemberUpdate: false,
    memberUpdates: 0,
  };

  const fakeFetch = async (input: any, init: any = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? "GET";
    const params = url.searchParams;

    if (url.hostname === "api.stripe.com") {
      if (url.pathname === "/v1/checkout/sessions") {
        const s = stripeSessionsBySubscription[params.get("subscription") ?? ""];
        return Response.json({ data: s ? [s] : [] });
      }
      const m = url.pathname.match(/^\/v1\/customers\/(.+)$/);
      if (m && stripeCustomers[decodeURIComponent(m[1])]) {
        return Response.json(stripeCustomers[decodeURIComponent(m[1])]);
      }
      return new Response("not found", { status: 404 });
    }

    const table = url.pathname.replace("/rest/v1/", "");
    if (table === "stripe_events") {
      if (method === "GET") {
        const id = (params.get("event_id") ?? "").replace(/^eq\./, "");
        return Response.json(stripeEvents.has(id) ? [{ event_id: id }] : []);
      }
      const { event_id } = JSON.parse(init.body);
      if (stripeEvents.has(event_id)) return new Response("duplicate", { status: 409 });
      stripeEvents.add(event_id);
      return new Response(null, { status: 201 });
    }

    if (table === "members") {
      const matches = members.filter((row) => {
        for (const [key, value] of params) {
          if (key === "select") continue;
          const field = (row as any)[key];
          if (value.startsWith("eq.") && String(field) !== value.slice(3)) return false;
          if (value === "is.false" && field !== false) return false;
        }
        return true;
      });
      if (method === "GET") return Response.json(matches.map((r) => ({ id: r.id })));
      if (method === "PATCH") {
        if (world.failNextMemberUpdate) {
          world.failNextMemberUpdate = false;
          return new Response("database unavailable", { status: 503 });
        }
        const patch = JSON.parse(init.body);
        for (const row of matches) {
          Object.assign(row, patch);
          world.memberUpdates++;
        }
        return new Response(null, { status: 204 });
      }
    }
    return new Response("unexpected request", { status: 500 });
  };

  const config: WebhookConfig = {
    webhookSecret: SECRET,
    supabaseUrl: "https://fake.supabase.co",
    serviceRoleKey: "service-role",
    stripeSecretKey: "sk_test",
    fetch: fakeFetch as typeof fetch,
    now: () => NOW,
  };
  return { world, config };
}

async function deliver(config: WebhookConfig, event: object, secret = SECRET): Promise<Response> {
  const body = JSON.stringify(event);
  const t = Math.floor(NOW / 1000);
  const sig = await hmacSha256Hex(secret, `${t}.${body}`);
  const req = new Request("https://fake/stripe-webhook", {
    method: "POST",
    headers: { "Stripe-Signature": `t=${t},v1=${sig}` },
    body,
  });
  return handleStripeWebhook(req, config);
}

function checkoutEvent(id: string, session: Record<string, unknown>) {
  return { id, type: "checkout.session.completed", data: { object: { id: "cs_" + id, ...session } } };
}

const member = (world: ReturnType<typeof makeWorld>["world"], id: string) =>
  world.members.find((m) => m.id === id)!;

test("matching email and member id: grants Premium", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_1", {
    client_reference_id: ALICE_ID,
    customer_details: { email: "alice@example.com" },
  }));
  assert.equal(res.status, 200);
  assert.equal(member(world, ALICE_ID).premium, true);
  assert.equal(member(world, ALICE_ID).premium_since, new Date(NOW).toISOString());
  assert.ok(world.stripeEvents.has("evt_1"));
});

test("different checkout email: still grants Premium to the member who clicked Upgrade", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_2", {
    client_reference_id: ALICE_ID,
    customer_details: { email: "alice.work@company.example" },
  }));
  assert.equal(res.status, 200);
  assert.equal(member(world, ALICE_ID).premium, true);
  assert.equal(member(world, BOB_ID).premium, false);
});

test("missing member id: falls back to the checkout email", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_3", {
    customer_details: { email: "Bob@Example.com " },
  }));
  assert.equal(res.status, 200);
  assert.equal(member(world, BOB_ID).premium, true);
});

test("member id that is not a real member: ignored, falls back to the checkout email", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_4", {
    client_reference_id: "99999999-9999-4999-8999-999999999999",
    customer_details: { email: "bob@example.com" },
  }));
  assert.equal(res.status, 200);
  assert.equal(member(world, BOB_ID).premium, true);
  assert.equal(member(world, ALICE_ID).premium, false);
});

test("malformed member id (e.g. tampered link): ignored, never sent to the database as a filter", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_5", {
    client_reference_id: `${ALICE_ID}&premium=is.true`,
    customer_details: { email: "bob@example.com" },
  }));
  assert.equal(res.status, 200);
  assert.equal(member(world, BOB_ID).premium, true);
  assert.equal(member(world, ALICE_ID).premium, false);
});

test("no matching member at all: answers 500 so Stripe retries, and the event is not marked handled", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(config, checkoutEvent("evt_6", {
    customer_details: { email: "stranger@example.com" },
  }));
  assert.equal(res.status, 500);
  assert.equal(world.stripeEvents.has("evt_6"), false);
});

test("failed update then retry: first attempt errors, Stripe's retry grants Premium", async () => {
  const { world, config } = makeWorld();
  const event = checkoutEvent("evt_7", {
    client_reference_id: ALICE_ID,
    customer_details: { email: "alice@example.com" },
  });

  world.failNextMemberUpdate = true;
  const first = await deliver(config, event);
  assert.equal(first.status, 500);
  assert.equal(member(world, ALICE_ID).premium, false);
  assert.equal(world.stripeEvents.has("evt_7"), false, "a failed event must not be marked handled");

  const retry = await deliver(config, event);
  assert.equal(retry.status, 200);
  assert.equal(member(world, ALICE_ID).premium, true);
  assert.ok(world.stripeEvents.has("evt_7"));
});

test("duplicate delivery: second copy is skipped and nothing is granted twice", async () => {
  const { world, config } = makeWorld();
  const event = checkoutEvent("evt_8", {
    client_reference_id: ALICE_ID,
    customer_details: { email: "alice@example.com" },
  });
  assert.equal((await deliver(config, event)).status, 200);
  const since = member(world, ALICE_ID).premium_since;
  const updatesAfterFirst = world.memberUpdates;

  assert.equal((await deliver(config, event)).status, 200);
  assert.equal(world.memberUpdates, updatesAfterFirst);
  assert.equal(member(world, ALICE_ID).premium_since, since);
});

test("duplicate deliveries arriving at the same time: Premium granted once, premium_since kept", async () => {
  const { world, config } = makeWorld();
  const event = checkoutEvent("evt_9", {
    client_reference_id: ALICE_ID,
    customer_details: { email: "alice@example.com" },
  });
  const [a, b] = await Promise.all([deliver(config, event), deliver(config, event)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(world.memberUpdates, 1);
  assert.equal(member(world, ALICE_ID).premium, true);
});

test("new checkout for someone already Premium: premium_since is not reset", async () => {
  const { world, config } = makeWorld();
  member(world, ALICE_ID).premium = true;
  member(world, ALICE_ID).premium_since = "2026-01-01T00:00:00.000Z";
  const res = await deliver(config, checkoutEvent("evt_10", { client_reference_id: ALICE_ID }));
  assert.equal(res.status, 200);
  assert.equal(member(world, ALICE_ID).premium_since, "2026-01-01T00:00:00.000Z");
});

test("cancellation: removes Premium from the member who paid, even with a different checkout email", async () => {
  const { world, config } = makeWorld();
  member(world, ALICE_ID).premium = true;
  world.stripeSessionsBySubscription["sub_1"] = { client_reference_id: ALICE_ID };
  world.stripeCustomers["cus_1"] = { email: "alice.work@company.example" };
  const res = await deliver(config, {
    id: "evt_11",
    type: "customer.subscription.deleted",
    data: { object: { id: "sub_1", customer: "cus_1" } },
  });
  assert.equal(res.status, 200);
  assert.equal(member(world, ALICE_ID).premium, false);
});

test("cancellation without a member id: falls back to the Stripe customer's email", async () => {
  const { world, config } = makeWorld();
  member(world, BOB_ID).premium = true;
  world.stripeCustomers["cus_2"] = { email: "bob@example.com" };
  const res = await deliver(config, {
    id: "evt_12",
    type: "customer.subscription.deleted",
    data: { object: { id: "sub_2", customer: "cus_2" } },
  });
  assert.equal(res.status, 200);
  assert.equal(member(world, BOB_ID).premium, false);
});

test("bad signature: rejected with 400 and nothing changes", async () => {
  const { world, config } = makeWorld();
  const res = await deliver(
    config,
    checkoutEvent("evt_13", { client_reference_id: ALICE_ID }),
    "whsec_wrong"
  );
  assert.equal(res.status, 400);
  assert.equal(member(world, ALICE_ID).premium, false);
  assert.equal(world.stripeEvents.size, 0);
});
