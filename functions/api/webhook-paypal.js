/**
 * functions/api/webhook-paypal.js
 * PayPal webhook —— POST /api/webhook/paypal
 *
 * 没有 webhook 也能跑：functions/api/paypal-sync.js 会轮询 PayPal Orders 状态做对账。
 * 两条路最终都写同一张订单表，并创建同一条生成任务 `job:{order_id}`。
 *
 * 安全：必须验签（用 PAYPAL_WEBHOOK_ID + transmission 字段回验），验签失败直接 400。
 * 幂等：以 provider_event_id 去重（键 `ev:paypal:{event_id}`）。
 */

import { verifyPayPalWebhook, normalizeEvent } from "../_lib/payment.js";

const ORDER_TTL_SECONDS = 60 * 60 * 24 * 180;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function onRequestPost({ request, env }) {
  const kv = env.ORDER_STORAGE || env.LEAD_STORAGE;
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 503);

  const raw = await request.text();
  let payload = {};
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const v = await verifyPayPalWebhook(env, { headers: request.headers, rawBody: raw });
  if (!v.ok) return json({ ok: false, error: "signature_invalid", detail: v.detail || v.error }, 400);

  const ev = normalizeEvent("paypal", payload);
  if (!ev.order_id) return json({ ok: true, ignored: "no_order_id" });

  // 幂等
  if (ev.event_id) {
    const dup = await kv.get(`ev:paypal:${ev.event_id}`);
    if (dup) return json({ ok: true, duplicated: true });
    await kv.put(`ev:paypal:${ev.event_id}`, "1", { expirationTtl: 60 * 60 * 24 * 30 });
  }

  const key = `ord:${ev.order_id}`;
  // NOTE: never kv.get(key, { type: "json" }) — on a missing key the runtime
  // throws while parsing the empty body, which turns the response into the
  // site's HTML 404 page instead of a JSON error.
  const curRaw = await kv.get(key);
  if (!curRaw) return json({ ok: true, ignored: "order_not_found" });
  let cur = null;
  try {
    cur = JSON.parse(curRaw);
  } catch {
    return json({ ok: false, error: "corrupt_record" }, 500);
  }

  const rec = { ...cur };
  rec.provider_event_id = ev.event_id;
  rec.rev = (cur.rev || 1) + 1;

  if (ev.status === "paid") {
    if (rec.status === "awaiting_payment" || rec.status === "failed") {
      rec.status = "paid";
      rec.paid_at = new Date().toISOString();
      await kv.put(key, JSON.stringify(rec), { expirationTtl: ORDER_TTL_SECONDS });
      // 创建生成任务（渲染 worker 轮询这个键）
      await kv.put(
        `job:${rec.order_id}`,
        JSON.stringify({
          order_id: rec.order_id,
          status: "queued",
          sku: rec.sku,
          email: rec.email,
          upload_link: rec.upload_link,
          photo_count: rec.photo_count,
          lang: rec.lang,
          notes: rec.notes,
          created_at: new Date().toISOString(),
        }),
        { expirationTtl: 60 * 60 * 24 * 30 }
      );
      return json({ ok: true, order_id: rec.order_id, status: "paid", queued: true });
    }
    await kv.put(key, JSON.stringify(rec), { expirationTtl: ORDER_TTL_SECONDS });
    return json({ ok: true, order_id: rec.order_id, status: rec.status, duplicate_paid: true });
  }

  if (ev.status === "refunded") {
    rec.status = "refunded";
    rec.refunded_at = new Date().toISOString();
    await kv.put(key, JSON.stringify(rec), { expirationTtl: ORDER_TTL_SECONDS });
    // 取消未开始的任务
    const jobKey = `job:${rec.order_id}`;
    const jobRaw = await kv.get(jobKey);
    if (jobRaw) {
      let job = null;
      try {
        job = JSON.parse(jobRaw);
      } catch {
        job = null;
      }
      if (job && job.status === "queued") {
        await kv.put(jobKey, JSON.stringify({ ...job, status: "cancelled" }), {
          expirationTtl: 60 * 60 * 24 * 30,
        });
      }
    }
    return json({ ok: true, order_id: rec.order_id, status: "refunded" });
  }

  if (ev.status === "failed") {
    rec.status = "failed";
    await kv.put(key, JSON.stringify(rec), { expirationTtl: ORDER_TTL_SECONDS });
    return json({ ok: true, order_id: rec.order_id, status: "failed" });
  }

  await kv.put(key, JSON.stringify(rec), { expirationTtl: ORDER_TTL_SECONDS });
  return json({ ok: true, ignored: ev.event_type });
}

export async function onRequestGet() {
  return json({ ok: false, error: "use_post" }, 405);
}
