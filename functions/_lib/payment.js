/**
 * functions/_lib/payment.js
 * 支付通道适配层 —— weddingai.video 自助档
 *
 * 设计原则：pipeline 不写死任何一家通道。
 *   provider = 'paypal'   → 首选 PayPal Orders v2（可拿到 webhook / 可对账）
 *                          无凭证时降级为 paypal_link（人工确认到账）
 *   provider = 'stripe'   → 第二阶段（Stripe Atlas 美国主体）再启用
 *
 * 依赖的 env 变量（Cloudflare Pages → Settings → Environment variables）：
 *   PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID   （有则走完整版）
 *   PAYPAL_ENV = 'live' | 'sandbox'（默认 live）
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET                   （第二阶段）
 */

export const SKUS = {
  sample:  { amount_cents: 990,  usd: 9.9,  title: "WeddingAI.video Sample Clip",  delivery: "24h" },
  reel:    { amount_cents: 2990, usd: 29.9, title: "WeddingAI.video Vertical Reel", delivery: "24h" },
  trailer: { amount_cents: 7900, usd: 79.0, title: "WeddingAI.video Wedding Trailer", delivery: "48h" },
};

export const FEES = {
  // 实测/官方口径：PayPal 结算费优惠 0.5%（标准 1.0%，限时至 2026-12-31）；
  // 收单端国际交易费率需登录「费用中心」确认，未核实前按 4.4% + $0.30 保守估计。
  paypal:   { pct: 0.044, fixed_cents: 30, fx_pct: 0.005, source: "ESTIMATE (unverified)" },
  paypal_link: { pct: 0.044, fixed_cents: 30, fx_pct: 0.005, source: "ESTIMATE (unverified)" },
  stripe:  { pct: 0.034, fixed_cents: 30, fx_pct: 0, source: "cross-border card assumption" },
};

export function estimateFeeCents(provider, amount_cents) {
  const f = FEES[provider] || FEES.paypal_link;
  return Math.round(amount_cents * (f.pct + f.fx_pct) + f.fixed_cents);
}

export function paypalBase(env) {
  return (env.PAYPAL_ENV || "live") === "sandbox"
    ? "https://api-m.sandbox.paypal.com"
    : "https://api-m.paypal.com";
}

function b64(s) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

export async function paypalToken(env) {
  if (!env.PAYPAL_CLIENT_ID || !env.PAYPAL_CLIENT_SECRET) return null;
  const res = await fetch(`${paypalBase(env)}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: "Basic " + b64(`${env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) return null;
  const j = await res.json();
  return j.access_token || null;
}

/**
 * 建一笔 PayPal 订单（Orders v2）。
 * custom_id 存我们的 order_id —— 绝不能用买家邮箱做匹配（PayPal 允许买家改邮箱）。
 * 返回 { ok, provider, provider_ref, pay_url, mode }
 */
export async function createPayPalOrder(env, { order_id, sku, return_url, cancel_url }) {
  const s = SKUS[sku];
  if (!s) return { ok: false, error: "unknown sku" };
  const token = await paypalToken(env);
  if (!token) {
    return { ok: false, error: "paypal_credentials_missing", mode: "manual" };
  }
  const res = await fetch(`${paypalBase(env)}/v2/checkout/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
    },
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          custom_id: order_id,
          reference_id: order_id,
          description: `${s.title} (${s.delivery} delivery)`,
          amount: { currency_code: "USD", value: s.usd.toFixed(2) },
        },
      ],
      application_context: {
        shipping_preference: "NO_SHIPPING",
        user_action: "PAY_NOW",
        return_url: return_url || "https://weddingai.video/order/",
        cancel_url: cancel_url || "https://weddingai.video/order/",
      },
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, error: "paypal_order_failed", detail: j, mode: "api" };
  }
  const approve = (j.links || []).find((l) => l.rel === "approve" || l.rel === "payer-action");
  return {
    ok: true,
    provider: "paypal",
    mode: "api",
    provider_ref: j.id,
    pay_url: approve ? approve.href : null,
    status: j.status,
  };
}

/** 无 API 凭证时的兜底：手工付款链接（发财在 PayPal 后台建好，回填进 PAY_LINK_*）。 */
export function manualPayUrl(env, sku) {
  const map = {
    sample: env.PAY_LINK_SAMPLE,
    reel: env.PAY_LINK_REEL,
    trailer: env.PAY_LINK_TRAILER,
  };
  return map[sku] || null;
}

/** 查一笔 PayPal 订单当前状态 —— 用于「无 webhook 时」的对账轮询。 */
export async function getPayPalOrderStatus(env, provider_ref) {
  const token = await paypalToken(env);
  if (!token || !provider_ref) return null;
  const res = await fetch(`${paypalBase(env)}/v2/checkout/orders/${provider_ref}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const j = await res.json().catch(() => ({}));
  const pu = (j.purchase_units || [])[0] || {};
  return {
    status: j.status,                       // CREATED / APPROVED / COMPLETED / VOIDED
    custom_id: pu.custom_id || null,
    amount_cents: pu.amount ? Math.round(parseFloat(pu.amount.value) * 100) : null,
    currency: pu.amount ? pu.amount.currency_code : null,
    capture_status: pu.payments && pu.payments.captures && pu.payments.captures[0]
      ? pu.payments.captures[0].status
      : null,
  };
}

/**
 * 校验 PayPal webhook 签名（官方推荐做法：用 webhook_id + transmission 字段回验）。
 * 校验失败一律拒绝，不做任何状态变更。
 */
export async function verifyPayPalWebhook(env, { headers, rawBody }) {
  const webhookId = env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) return { ok: false, error: "webhook_id_missing" };
  const token = await paypalToken(env);
  if (!token) return { ok: false, error: "paypal_credentials_missing" };
  const get = (k) => headers.get(k) || "";
  const res = await fetch(`${paypalBase(env)}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      auth_algo: get("PAYPAL-AUTH-ALGO"),
      cert_url: get("PAYPAL-CERT-URL"),
      transmission_id: get("PAYPAL-TRANSMISSION-ID"),
      transmission_sig: get("PAYPAL-TRANSMISSION-SIG"),
      transmission_time: get("PAYPAL-TRANSMISSION-TIME"),
      webhook_id: webhookId,
      webhook_event: JSON.parse(rawBody),
    }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.verification_status !== "SUCCESS") {
    return { ok: false, error: "signature_invalid", detail: j };
  }
  return { ok: true };
}

/** 把 provider 的原始事件归一化成我们内部要用的字段。 */
export function normalizeEvent(provider, payload) {
  if (provider === "paypal") {
    const ev = payload.event_type || "";
    const pu = (payload.resource || {}).purchase_units || [];
    const custom_id =
      payload.resource?.custom_id ||
      payload.resource?.supplementary_data?.related_ids?.order_id ||
      pu[0]?.custom_id ||
      null;
    const capture = payload.resource?.supplementary_data?.related_ids || {};
    const amount =
      payload.resource?.amount?.value != null
        ? Math.round(parseFloat(payload.resource.amount.value) * 100)
        : pu[0]?.amount?.value != null
          ? Math.round(parseFloat(pu[0].amount.value) * 100)
          : null;
    let status = "ignored";
    if (ev === "PAYMENT.CAPTURE.COMPLETED") status = "paid";
    else if (ev === "PAYMENT.CAPTURE.REFUNDED") status = "refunded";
    else if (ev === "PAYMENT.CAPTURE.DENIED" || ev === "PAYMENT.CAPTURE.DECLINED") status = "failed";
    return {
      provider: "paypal",
      event_id: payload.id || null,
      event_type: ev,
      order_id: custom_id,
      provider_ref: capture.order_id || payload.resource?.id || null,
      amount_cents: amount,
      status,
    };
  }
  if (provider === "stripe") {
    const obj = (payload.data && payload.data.object) || {};
    const status =
      obj.type === "checkout.session.completed"
        ? "paid"
        : obj.type === "charge.refunded"
          ? "refunded"
          : "ignored";
    return {
      provider: "stripe",
      event_id: payload.id || null,
      event_type: obj.type || "",
      order_id: obj.client_reference_id || obj.metadata?.order_id || null,
      provider_ref: obj.payment_intent || obj.id || null,
      amount_cents: obj.amount_total != null ? obj.amount_total : null,
      status,
    };
  }
  return { provider, status: "ignored" };
}

/**
 * 统一的建单入口：能走 API 就走 API，拿不到凭证就回退到人工付款链接。
 * 两种模式都由 order-create.js 落库，后续由 webhook 或对账轮询推进到 paid。
 */
export async function createCheckout(env, { order_id, sku, return_url, cancel_url }) {
  const api = await createPayPalOrder(env, { order_id, sku, return_url, cancel_url });
  if (api.ok) {
    return { provider: "paypal", mode: "api", provider_ref: api.provider_ref, pay_url: api.pay_url };
  }
  const manual = manualPayUrl(env, sku);
  return {
    provider: "paypal_link",
    mode: "manual",
    provider_ref: null,
    pay_url: manual,
    note: api.error,
  };
}
