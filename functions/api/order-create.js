/**
 * functions/api/order-create.js
 * 自助档建单 —— POST /api/order/create
 *
 * 作用：把「访客填表」变成一条可追踪的订单记录，并给出付款链接。
 * 落库：KV `ord:{order_id}`（主记录）+ `job:{order_id}`（生成任务，占位）
 *
 * 鉴权：无（公开下单接口）。防滥用靠：单 IP 限流 + 单邮箱每日单量上限 + 条款勾选。
 *
 * 请求（multipart/form-data 或 urlencoded 均可）：
 *   email*, sku*(sample|reel|trailer), upload_link?, photo_count?, lang?, notes?
 *   agree_terms*, agree_refund*
 * 返回：{ ok, order_id, provider, mode, pay_url, status_url }
 */

import { createCheckout, SKUS, estimateFeeCents } from "../_lib/payment.js";

const ORDER_TTL_SECONDS = 60 * 60 * 24 * 180; // 180 天
const IP_LIMIT = { max: 5, windowSec: 300 };   // 单 IP 5 分钟 5 单
const EMAIL_LIMIT = { max: 5, windowSec: 86400 }; // 单邮箱每日 5 单

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function clientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0].trim() ||
    "unknown"
  );
}

function orderId() {
  const d = new Date();
  const stamp =
    String(d.getUTCFullYear()) +
    String(d.getUTCMonth() + 1).padStart(2, "0") +
    String(d.getUTCDate()).padStart(2, "0");
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `WS-${stamp}-${rand}`;
}

async function hit(kv, key, max, windowSec) {
  const k = `rl:oc:${key}`;
  const current = parseInt((await kv.get(k)) || "0");
  if (current >= max) return false;
  await kv.put(k, String(current + 1), { expirationTtl: windowSec });
  return true;
}

export async function onRequestPost({ request, env }) {
  const kv = env.ORDER_STORAGE || env.LEAD_STORAGE;
  if (!kv) return json({ ok: false, error: "kv_not_bound" }, 503);

  const form = await request.formData();
  const email = String(form.get("email") || "").trim().toLowerCase();
  const sku = String(form.get("sku") || "").trim();
  const upload_link = String(form.get("upload_link") || "").trim() || null;
  const photo_count = parseInt(form.get("photo_count") || "0", 10) || 0;
  const lang = String(form.get("lang") || "en").trim();
  const notes = String(form.get("notes") || "").trim().slice(0, 2000) || null;
  const agree_terms = form.get("agree_terms") === "true" || form.get("agree_terms") === "on";
  const agree_refund = form.get("agree_refund") === "true" || form.get("agree_refund") === "on";

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ ok: false, error: "invalid_email" }, 400);
  if (!SKUS[sku]) return json({ ok: false, error: "invalid_sku" }, 400);
  if (!agree_terms || !agree_refund) return json({ ok: false, error: "terms_not_accepted" }, 400);

  const ip = clientIp(request);
  if (!(await hit(kv, ip, IP_LIMIT.max, IP_LIMIT.windowSec))) {
    return json({ ok: false, error: "rate_limited_ip" }, 429);
  }
  if (!(await hit(kv, `email:${email}`, EMAIL_LIMIT.max, EMAIL_LIMIT.windowSec))) {
    return json({ ok: false, error: "rate_limited_email" }, 429);
  }

  // 分享链接白名单（防 SSRF / 防垃圾站）
  if (upload_link) {
    let host = "";
    try {
      host = new URL(upload_link).hostname.toLowerCase();
    } catch {
      return json({ ok: false, error: "invalid_upload_link" }, 400);
    }
    const ALLOW = ["drive.google.com", "docs.google.com", "wetransfer.com", "mega.nz", "dropbox.com", "1drv.ms", "pan.baidu.com", "aliyundrive.com", "quark.cn"];
    if (!ALLOW.some((h) => host === h || host.endsWith("." + h))) {
      return json({ ok: false, error: "upload_host_not_allowed" }, 400);
    }
  }

  const id = orderId();
  const skuDef = SKUS[sku];
  const checkout = await createCheckout(env, {
    order_id: id,
    sku,
    return_url: `https://weddingai.video/order/status/?id=${id}&paid=1`,
    cancel_url: `https://weddingai.video/order/status/?id=${id}&cancel=1`,
  });

  const record = {
    order_id: id,
    sku,
    sku_title: skuDef.title,
    email,
    upload_link,
    photo_count,
    lang,
    notes,
    status: "awaiting_payment",
    amount_cents: skuDef.amount_cents,
    currency: "usd",
    est_fee_cents: estimateFeeCents(checkout.provider, skuDef.amount_cents),
    payment_provider: checkout.provider,
    payment_mode: checkout.mode,
    provider_ref: checkout.provider_ref || null,
    provider_event_id: null,
    pay_url: checkout.pay_url || null,
    created_at: new Date().toISOString(),
    paid_at: null,
    delivered_at: null,
    rev: 1,
  };
  await kv.put(`ord:${id}`, JSON.stringify(record), { expirationTtl: ORDER_TTL_SECONDS });

  return json({
    ok: true,
    order_id: id,
    provider: checkout.provider,
    mode: checkout.mode,
    pay_url: checkout.pay_url,
    status_url: `https://weddingai.video/order/status/?id=${id}`,
    note: checkout.note || null,
  });
}

export async function onRequestGet() {
  return json({ ok: false, error: "use_post" }, 405);
}
