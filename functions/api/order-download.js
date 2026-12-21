/**
 * functions/api/order-download.js
 * 交付物下载 —— GET /api/order/download?id=WS-20261221-XXXX&exp=1735000000&sig=<hex>
 *
 * 阶段 0 的交付通道：产物 mp4 以 base64 存在 ORDER_STORAGE KV 的 `asset:{order_id}`，
 * 这里用 HMAC 签名链接对外提供下载（自家域名、可撤销、可过期、不暴露 bucket）。
 *
 * 签名：sig = HMAC_SHA256(secret, `${order_id}.${exp}`) 的 hex
 * 密钥：env.DOWNLOAD_SECRET，未设置时回落 env.CRON_TOKEN
 * 过期：链接默认 7 天（由生成方写入 exp）
 */

import { createHmac, timingSafeEqual } from "node:crypto";

const MAX_BYTES = 25 * 1024 * 1024; // KV 单值上限

function fail(status, msg) {
  return new Response(msg, { status, headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
}

function safeEqual(a, b) {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function onRequestGet({ request, env }) {
  const kv = env.ORDER_STORAGE || env.LEAD_STORAGE;
  if (!kv) return fail(503, "storage not bound");

  const url = new URL(request.url);
  const id = url.searchParams.get("id") || "";
  const exp = url.searchParams.get("exp") || "";
  const sig = url.searchParams.get("sig") || "";

  if (!/^WS-\d{8}-[A-Z0-9]{4}$/.test(id)) return fail(400, "bad id");
  if (!/^\d{10,13}$/.test(exp)) return fail(400, "bad exp");
  if (!/^[0-9a-f]{16,128}$/i.test(sig)) return fail(400, "bad sig");

  const expSec = exp.length > 10 ? Number(exp) : Number(exp) * 1000;
  if (Date.now() > expSec) return fail(410, "link expired");

  const secret = (env.DOWNLOAD_SECRET || env.CRON_TOKEN || "").trim();
  if (!secret) return fail(503, "download secret not configured");
  const expected = createHmac("sha256", secret).update(`${id}.${exp}`).digest("hex");
  if (!safeEqual(expected, sig.toLowerCase())) return fail(403, "bad signature");

  const raw = await kv.get(`asset:${id}`);
  if (!raw) return fail(404, "asset not found (delivered, expired, or removed)");

  const bytes = Uint8Array.from(Buffer.from(raw, "base64"));
  if (!bytes.length) return fail(404, "asset empty");
  if (bytes.length > MAX_BYTES) return fail(413, "asset too large");

  const head = new Uint8Array(12);
  head.set(bytes.slice(0, 12));

  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(bytes.length),
      "Content-Disposition": `attachment; filename="${id}.mp4"`,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
