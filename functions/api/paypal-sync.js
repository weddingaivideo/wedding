/**
 * functions/api/paypal-sync.js
 * 对账轮询 —— GET /api/paypal-sync?token=XXX
 *
 * 用途：在中国大陆个人卖家拿不到 PayPal webhook（或审核未过）时，
 *       靠这个接口定时核对订单是否已付款，替代 webhook 推进流水线。
 *
 * 鉴权：?token= 需匹配 env.CRON_TOKEN（兼容 env.DLQ_TOKEN）。
 * 建议加到 Pages 的 Cron Triggers：每 5 分钟一次（cron 表达式 "每5分钟"，
 * 注意不要在块注释里直接写 cron 的星号，会提前结束注释），
 * 或由 scheduled.js 内部调用
 *
 * 处理三种情况：
 *   1) api 模式订单 → 查 PayPal Orders 状态，COMPLETED 即置为 paid 并创建生成任务
 *   2) manual 模式订单（人工付款链接）→ 返回「待人工确认」清单
 *   3) 已 paid 但任务丢失 → 重建 job
 */

import { getPayPalOrderStatus } from "../_lib/payment.js";

const ORDER_TTL_SECONDS = 60 * 60 * 24 * 180;
const PAGE = 200;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function onRequestGet({ request, env }) {
  const expected = ((env.CRON_TOKEN || env.DLQ_TOKEN || "") + "").replace(/^\ufeff+/, "").trim();
  if (!expected) return json({ ok: false, error: "token_not_configured" }, 404);
  const url = new URL(request.url);
  const provided = url.searchParams.get("token") || "";
  if (provided !== expected) return json({ ok: false, error: "forbidden" }, 403);

  const kv = env.ORDER_STORAGE || env.LEAD_STORAGE;
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 503);

  /* 人工确认到账后推进流水线：GET /api/paypal-sync?token=XXX&mark=WS-20261221-XXXX
     （有 token 鉴权；仅在 PayPal 后台人工核对金额与邮箱后调用） */
  const mark = url.searchParams.get("mark");
  if (mark) {
    if (!/^WS-\d{8}-[A-Z0-9]{4}$/.test(mark)) return json({ ok: false, error: "bad_id" }, 400);
    const rawMark = await kv.get(`ord:${mark}`);
    if (!rawMark) return json({ ok: false, error: "not_found" }, 404);
    let rec = null;
    try {
      rec = JSON.parse(rawMark);
    } catch {
      return json({ ok: false, error: "corrupt_record" }, 500);
    }
    if (rec.status === "paid" || rec.status === "delivered") {
      return json({ ok: true, order_id: mark, status: rec.status, already: true });
    }
    const rec2 = {
      ...rec,
      status: "paid",
      paid_at: rec.paid_at || new Date().toISOString(),
      manually_confirmed: true,
      rev: (rec.rev || 1) + 1,
    };
    await kv.put(`ord:${mark}`, JSON.stringify(rec2), { expirationTtl: ORDER_TTL_SECONDS });
    await kv.put(
      `job:${mark}`,
      JSON.stringify({
        order_id: mark,
        status: "queued",
        sku: rec2.sku,
        email: rec2.email,
        upload_link: rec2.upload_link,
        photo_count: rec2.photo_count,
        lang: rec2.lang,
        notes: rec2.notes,
        created_at: new Date().toISOString(),
      }),
      { expirationTtl: 60 * 60 * 24 * 30 }
    );
    return json({ ok: true, order_id: mark, status: "paid", queued: true });
  }

  const list = await kv.list({ prefix: "ord:", limit: PAGE });
  const now = Date.now();
  let paid = 0, requeued = 0, checked = 0;
  const manual = [];

  for (const k of list.keys) {
    const rawRec = await kv.get(k.name);
    if (!rawRec) continue;
    let rec = null;
    try {
      rec = JSON.parse(rawRec);
    } catch {
      continue;
    }
    checked++;

    if (rec.status === "paid" || rec.status === "queued" || rec.status === "generating") {
      // 任务丢了就补回来（渲染 worker 可能已消费并删除）
      const jobKey = `job:${rec.order_id}`;
      const rawJob = await kv.get(jobKey);
      let job = null;
      if (rawJob) {
        try {
          job = JSON.parse(rawJob);
        } catch {
          job = null;
        }
      }
      if (!job && rec.status === "paid") {
        await kv.put(
          jobKey,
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
        requeued++;
      }
      continue;
    }

    if (rec.status !== "awaiting_payment") continue;

    // 下单 2 分钟内不做对账，避免手续费/汇率抖动与延迟入账
    const age = now - Date.parse(rec.created_at || 0);
    if (age < 120000) continue;

    if (rec.payment_mode === "api" && rec.provider_ref) {
      const st = await getPayPalOrderStatus(env, rec.provider_ref);
      if (st && (st.status === "COMPLETED" || st.capture_status === "COMPLETED")) {
        const rec2 = { ...rec, status: "paid", paid_at: new Date().toISOString(), rev: (rec.rev || 1) + 1 };
        await kv.put(`ord:${rec.order_id}`, JSON.stringify(rec2), { expirationTtl: ORDER_TTL_SECONDS });
        await kv.put(
          `job:${rec.order_id}`,
          JSON.stringify({
            order_id: rec.order_id,
            status: "queued",
            sku: rec2.sku,
            email: rec2.email,
            upload_link: rec2.upload_link,
            photo_count: rec2.photo_count,
            lang: rec2.lang,
            notes: rec2.notes,
            created_at: new Date().toISOString(),
          }),
          { expirationTtl: 60 * 60 * 24 * 30 }
        );
        paid++;
      }
    } else {
      manual.push({
        order_id: rec.order_id,
        sku: rec.sku,
        amount_usd: (rec.amount_cents || 0) / 100,
        created_at: rec.created_at,
        email_masked: String(rec.email || "").replace(/^(.).*(@.*)$/, "$1***$2"),
      });
    }
  }

  return json({
    ok: true,
    checked,
    newly_paid: paid,
    requeued,
    manual_confirmation: manual,
    manual_count: manual.length,
    note: "manual_confirmation 里的订单需要人工在 PayPal 后台核对到账后再调用 /api/order/mark-paid",
  });
}
