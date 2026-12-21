/**
 * functions/api/order-status.js
 * 订单状态查询 —— GET /api/order/status?id=WS-20261221-XXXX
 *
 * 客户页用。只回传展示必需字段，不回传 email / upload_link / notes。
 * 限流：单 IP 每分钟 20 次。
 */

import { SKUS } from "../_lib/payment.js";

const STATUS_LABEL = {
  awaiting_payment: "Waiting for payment",
  paid: "Payment received — in production queue",
  queued: "In production queue",
  generating: "Rendering now",
  ready: "Ready — check your email",
  delivered: "Delivered",
  failed: "Needs attention",
  manual_review: "Needs attention",
  refunded: "Refunded",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function onRequestGet({ request, env }) {
  const kv = env.ORDER_STORAGE || env.LEAD_STORAGE;
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 503);

  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0].trim() ||
    "unknown";
  const rlKey = `rl:os:${ip}`;
  const n = parseInt((await kv.get(rlKey)) || "0");
  if (n >= 20) return json({ ok: false, error: "rate_limited" }, 429);
  await kv.put(rlKey, String(n + 1), { expirationTtl: 60 });

  const id = new URL(request.url).searchParams.get("id") || "";
  if (!/^WS-\d{8}-[A-Z0-9]{4}$/.test(id)) return json({ ok: false, error: "bad_id" }, 400);

  // NOTE: do NOT use kv.get(key, { type: "json" }) here — on a missing key the
  // runtime tries to JSON.parse an empty body and throws, which turns the
  // response into the site's HTML 404 page instead of our JSON error.
  const raw = await kv.get(`ord:${id}`);
  if (!raw) return json({ ok: false, error: "not_found" }, 404);
  let rec = null;
  try {
    rec = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "corrupt_record" }, 500);
  }

  const sku = SKUS[rec.sku] || {};
  return json({
    ok: true,
    order_id: rec.order_id,
    sku: rec.sku,
    title: sku.title || rec.sku_title,
    amount_usd: (rec.amount_cents || 0) / 100,
    currency: rec.currency || "usd",
    delivery: sku.delivery || null,
    status: rec.status,
    status_label: STATUS_LABEL[rec.status] || rec.status,
    created_at: rec.created_at,
    paid_at: rec.paid_at || null,
    delivered_at: rec.delivered_at || null,
    asset_url: rec.asset_url || null,
  });
}
