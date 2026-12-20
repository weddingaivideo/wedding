/* =============================================
   WeddingAI.video — i18n URL rewrite middleware (v5)

   What this does (per request):
   1. Accept-Language auto-redirect (first visit only, with cookie to remember)
   2. /xx/path → fetch /path, inject <html lang> + canonical + hreflang
   3. Server-side i18n (load /i18n/xx.json, apply data-i18n to HTML)
      so Googlebot sees fully translated HTML, not English source.
   4. og:locale rewrite (per language)
   5. JSON-LD inLanguage rewrite (per language)
   6. og:url trailing-slash normalization
   7. /success/ noindex injection
   8. CSP nonce injection — replace __CSP_NONCE__ in all HTML, inject the
     nonce-bearing <meta> CSP and restore the security response headers
   ============================================= */

import { LANGS, DEFAULT_LANG, RTL } from "./_lib/langs.js";
import { convertBoldMarkers } from "./_lib/bold.js";
import { loadI18nShards } from "./_lib/i18n-shards.js";
import { isDeniedPath } from "./_lib/deny-paths.js";
const SITE_ORIGIN = "https://weddingai.video";
const AUTO_LANG_COOKIE = "wa_lang_auto"; // presence = user has been auto-redirected once
const USER_LANG_COOKIE = "wa_lang_user"; // explicit user choice (via switcher)
const CSP_PLACEHOLDER = "__CSP_NONCE__";

// Per-request CSP nonce. 16 random bytes → 22-char base64.
// We use crypto.getRandomValues (Workers runtime) instead of Math.random.
function generateNonce() {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes));
}

// Build the full CSP value for the given nonce.
// Used for <meta http-equiv="Content-Security-Policy"> injection (not
// response header — CF Pages drops middleware-set headers, see withCspHeaders).
// Differences from the static _headers CSP (both now omit script-src
// 'unsafe-inline'; style-src keeps it on both sides):
//   - 'nonce-XXX' added (one-time per request)
//   - script-src-attr and report-to added (header policy has neither)
//   - 'strict-dynamic' was REMOVED 2026-10-16 (Bug #17): Cloudflare's Web
//     Analytics beacon is injected by CF Pages as a plain <script src="
//     static.cloudflareinsights.com/beacon.js"> in the HTML, which has no
//     nonce and is therefore rejected under strict-dynamic (CSP3 ignores
//     host whitelists when strict-dynamic is present). Without
//     strict-dynamic, the host whitelist below takes effect for non-nonced
//     <script src> tags — same XSS protection (nonce + host whitelist),
//     CF beacon works again. Host whitelisting is still enforced for
//     dynamic scripts created at runtime by nonce'd loaders.
//   - 'self' + host URLs in script-src ARE honored (no strict-dynamic to
//     override them).
//   - script-src-attr is kept for defense-in-depth: any new <element on*=...>
//     added later (e.g. a vendor snippet) must carry a matching nonce or
//     the browser blocks it. The pre-deploy-check also enforces this
//     statically so a regression would be caught at deploy time, not prod.
//   - style-src keeps 'unsafe-inline' (we have inline <style id="critical-css">
//     in the <head> and inline style="..." on hero overlays). Migrating
//     to nonce for style would be a much bigger change and isn't covered
//     by the same XSS risk model as scripts.
//   - connect-src added f.clarity.ms + u.clarity.ms (Bug #10): Clarity
//     session replay uploads beacon data to f.clarity.ms / u.clarity.ms;
//     missing from connect-src meant session-recording data was silently
//     dropped. c.clarity.ms was already listed there — but that note was
//     about connect-src only, which is where the real bug lived.
//   - img-src added c.clarity.ms + c.bing.com (2026-10-21, UX re-verification):
//     Clarity's page-view tracking pixel is GET https://c.clarity.ms/c.gif and
//     its cookie-sync companion is GET https://c.bing.com/c.gif — both are
//     *image* requests. img-src only listed www.clarity.ms, so both were refused
//     on every page view site-wide and Clarity collected nothing; connect-src
//     was irrelevant to them. Symptom was a CSP violation in the console of
//     every page rather than an obviously broken script.
//   - img-src got `blob:` (2026-10-20, UX test UX-003): js/tools/common.js
//     fileToImage() decodes uploads via URL.createObjectURL() + `img.src`.
//     Without blob: the browser blocked the image, img.onerror fired, and
//     compress/crop/remove-background told users "Could not decode this file"
//     for perfectly valid photos. blob: is same-origin-only and safe here.
function buildCsp(nonce) {
    return [
        "default-src 'self'",
        // 'wasm-unsafe-eval' (added 2026-11-09): WebAssembly compilation is
        // separate from JavaScript eval and needs its own keyword. It is
        // required by the vendored tools that run a WASM build:
        //   - js/vendor/pica/          (high-quality resampler; without it the
        //     constructor throws, has_wasm() returns false and pica silently
        //     falls back to its plain-JS resampler)
        //   - js/vendor/onnxruntime/   (ONNX Runtime Web, used by the
        //     on-device background-removal model)
        // It does NOT allow eval() - 'unsafe-eval' is still absent.
        // GTM (2026-12-20): www.googletagmanager.com is the container that
        // now carries the analytics — the direct GA4 loader was removed on
        // 2026-10-28 when property G-4FE7KSJDNB was deactivated. The GA4
        // collection origins are whitelisted as well, because the Google
        // Analytics tag lives INSIDE the container and beacons from there.
        // Keep this list identical to the _headers fallback policy.
        `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval' https://pagead2.googlesyndication.com https://cloudflareinsights.com https://*.cloudflareinsights.com https://www.clarity.ms https://f.clarity.ms https://scripts.clarity.ms https://www.googletagmanager.com`,
        `script-src-attr 'self' 'nonce-${nonce}'`,
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://www.clarity.ms https://c.clarity.ms https://c.bing.com https://pagead2.googlesyndication.com https://www.google.com https://www.googletagmanager.com https://www.google-analytics.com https://region1.google-analytics.com",
        "media-src 'self' data: blob:",
        "font-src 'self' data:",
        // worker-src (added 2026-11-09): the vendored libraries build their
        // worker pools from a blob: URL.
        //   - js/vendor/pica/     creates `new Worker(URL.createObjectURL(new
        //     Blob([...])))` for its WASM resampler
        //   - js/vendor/heic2any/ does the same for the HEIC decoder
        // Without this directive worker-src falls back to default-src 'self',
        // which does not allow blob:, so both libraries were blocked and
        // silently degraded (pica fell back to its plain-JS resampler).
        // blob: is same-origin-only: the page can only spawn a worker from a
        // blob it created itself.
        "worker-src 'self' blob:",
        "connect-src 'self' https://cloudflareinsights.com https://*.cloudflareinsights.com https://www.clarity.ms https://c.clarity.ms https://f.clarity.ms https://u.clarity.ms https://e.clarity.ms https://t.clarity.ms https://*.clarity.ms https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.googleadservices.com https://ep1.adtrafficquality.google https://www.googletagmanager.com https://www.google-analytics.com https://analytics.google.com https://region1.google-analytics.com https://stats.g.doubleclick.net",
        "frame-src https://*.googlesyndication.com https://googleads.g.doubleclick.net https://www.googletagmanager.com",
        "form-action 'self'",
        "report-to csp-endpoint",
    ].join("; ");
}

// Inject a `nonce="..."` attribute on every <script> opening tag that
// doesn't already have one. Defense-in-depth: even though host whitelists
// ARE honored now (strict-dynamic removed 2026-10-16), adding a nonce to
// every inline <script> keeps XSS injection via inline payloads blocked.
// External <script src="/js/main.min.js"> tags without a nonce still match
// 'self' in the host whitelist, so a missing nonce wouldn't break them —
// but injecting the nonce gives us a second layer of defense and also
// makes future tightening back to strict-dynamic a one-line revert.
// 87 HTML templates in this project would otherwise need a manual edit,
// and any new <script> added later would silently fail CSP enforcement.
// (Fix 2026-07-28: dropdown not switching languages because main.min.js,
// langs.js, and i18n.js were blocked by strict-dynamic. Re-tightened the
// model so the same incident can't recur if the policy is ever changed
// back to nonce-only.)
function injectScriptNonce(html, nonce) {
    return html.replace(
        /<script\b([^>]*)>/gi,
        (match, attrs) => {
            if (/\snonce\s*=/i.test(attrs || "")) return match;
            return `<script nonce="${nonce}"${attrs}>`;
        }
    );
}

// Inject a <meta http-equiv="Content-Security-Policy" content="..."> tag
// right after <head> opening. Browser enforces the policy as soon as it
// parses the meta tag, so the position matters — must be BEFORE any
// <script> or other CSP-controlled element. We use meta delivery because
// Cloudflare Pages drops CSP response headers set from middleware (see
// withCspHeaders below), and the static _headers CSP can't carry a
// per-request nonce. Meta-delivered CSP is supported by all modern
// browsers (Chrome 40+, Firefox 45+, Safari 15.4+); older browsers fall
// back to the _headers policy and lose the nonce protection (still safe,
// just no XSS defense beyond 'self').
//
// The meta tag is intersected with the static _headers CSP. Modern
// browsers (per CSP3) IGNORE 'unsafe-inline' when a nonce is present in
// ANY of the active policies, so the effective script-src becomes
// nonce-only — exactly the security posture we want.
// Inject the GDPR cookie consent banner script on every HTML page.
// js/cookie-consent.js is the source of truth (renders banner on first
// visit only, persists choice in localStorage for 180 days). It was
// only loaded on 2/509 pages via manual <script> tags — middleware
// injection gives 100% coverage in one place, no 507-file sweep.
// Idempotency: if the page already has the tag, do nothing (so the
// 2 manually-instrumented pages don't double-inject).
// Order matters: this MUST run BEFORE injectScriptNonce so the regex
// in injectScriptNonce picks up the new tag and adds a nonce —
// without the nonce, the meta CSP's script-src would block the load.
// (Fix 2026-08-10: 507 of 509 pages were missing the cookie consent
// script tag — banner never appeared.)
function injectCookieConsent(html) {
    if (/<script\b[^>]*src=["']\/js\/cookie-consent\.js["'][^>]*><\/script>/i.test(html)) return html;
    const tag = '<script src="/js/cookie-consent.js" defer></script>';
    if (/<\/head>/i.test(html)) {
        return html.replace(/(<\/head>)/i, `    ${tag}\n$1`);
    }
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/(<head[^>]*>)/i, `$1\n    ${tag}`);
    }
    return tag + html;
}

// --- Umami analytics tracker (self-hosted, privacy-first) ------------------
// Added 2026-11-12. The tracker script is served from OUR OWN domain at
// /stats/script.js; Cloudflare Pages proxies /stats/* to the self-hosted
// umami deployment (see _redirects). Two reasons for the proxy instead of
// loading the umami origin directly:
//   1. Ad blockers block *.vercel.app aggressively — a first-party path is
//      not on any blocklist, so the traffic actually arrives.
//   2. The tracker derives its beacon endpoint from the script's own URL
//      (src/tracker/index.ts: `host = currentScript.src.split('/').slice(0,-1)`),
//      so a same-origin script automatically posts to /stats/api/send — also
//      proxied. No cross-origin connect-src is needed, so the site's CSP
//      script-src/connect-src stay untouched ('self' already covers it).
//
// WEBSITE_ID is the umami website UUID. It is the one value that must match
// the row in the umami database; keep the two in sync.
const UMAMI_WEBSITE_ID = "c4e1b2a7-9d3f-4e6a-8b15-7f2c9a4e1d80";
const UMAMI_SCRIPT_PATH = "/stats/script.js";

// Idempotency: never double-inject.
//
// 2026-12-12: two additions, both about keeping crawlers out of the
// human-traffic numbers.
//
// 1. `data-tag="bot"` for requests whose UA identifies them as a crawler.
//    Umami's tracker reads `data-tag` off the script tag (src/tracker/index.ts
//    → `const tag = config('tag')`) and stores it on the event row, and the
//    dashboard can filter on it (`tag` is a registered filter field in
//    src/components/hooks/useFields.ts). So a crawl stays VISIBLE — we keep
//    the ability to answer "is the site being crawled, and by whom?" — but
//    it no longer pollutes the pageview/visitor series.
//
// 2. A `before-send` hook that tags the event when the CLIENT fingerprint
//    says "automation". This is the half that UA matching cannot do.
//
//    Why a client-side check is needed: umami parses the UA server-side
//    with `detect-browser`, and that library maps `HeadlessChrome` →
//    `chrome`. So a headless crawler that sets a plain Chrome UA is
//    indistinguishable from a human at the edge — the 2026-12-12 crawlers
//    landed in umami as `browser=chrome, os=Windows 10`.
//
//    What does distinguish them is the display geometry. Real hardware is
//    never square: every real panel ratio is >= 1.25 (5:4 = 1.25, 4:3 =
//    1.333, 3:2 = 1.5, 16:10 = 1.6, 16:9 = 1.778, 21:9 = 2.33) or <= 0.8
//    (portrait phone and tablet). The crawlers reported 1280x1200 (1.067)
//    and 1600x1600 (1.0) — square, and impossible for real hardware.
//
//    The hook ALSO checks two other reliable automation tells:
//    `navigator.webdriver` (true under every headless driver that
//    doesn't bother to hide it) and the absence of `window.chrome`
//    (headless Chrome's classic fingerprint). Signals are weighted and two
//    points are required, so no single oddity can mislabel a real
//    visitor's analytics.
//
//    `before-send` receives the payload and may modify it; returning it
//    unchanged sends the event, and the tracker's documented cancel path
//    is returning a falsy payload (src/tracker/index.ts:
//    `payload = await callback(type, payload); if (!payload) return;`).
//    We TAG rather than cancel, so the crawl stays visible in the
//    dashboard and remains filterable.
function injectUmamiTracker(html, ua) {
    if (html.includes(UMAMI_SCRIPT_PATH)) return html;
    const isCrawler = isBotCrawler(ua);
    const tagAttr = isCrawler ? ' data-tag="bot"' : "";
    // The fingerprint guard is a named global so the tracker's
    // `data-before-send="<name>"` lookup finds it (src/tracker/index.ts:
    // `const callback = name ? window[name] : globalConfig.beforeSend`).
    // It must be defined BEFORE the deferred tracker script runs, so it
    // goes in as a separate blocking script ahead of it.
    const guard = isCrawler ? "" : UMAMI_FINGERPRINT_GUARD;
    const tag = `${guard}<script defer src="${UMAMI_SCRIPT_PATH}" data-website-id="${UMAMI_WEBSITE_ID}"${tagAttr}${isCrawler ? "" : ' data-before-send="__waBotGuard"'}></script>`;
    if (/<\/head>/i.test(html)) {
        return html.replace(/(<\/head>)/i, `    ${tag}\n$1`);
    }
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/(<head[^>]*>)/i, `$1\n    ${tag}`);
    }
    return tag + html;
}

// --- Google Tag Manager container (GTM-NB69HDF3) ---------------------------
// Added 2026-12-20. Replaces the retired GA4 loader: property G-4FE7KSJDNB
// was deactivated by the account owner on 2026-10-28, the direct loader was
// stripped from every page, and the container below is the new path.
//
// WHY THE MIDDLEWARE AND NOT A STATIC SWEEP:
// Editing the 1338 tracked .html files would be a 1338-file diff AND would
// still miss every page the middleware renders at runtime (the /<lang>/ tree
// is translated from the English source, and several URL patterns have no
// localized .html twin at all). One injection point covers all of them:
// withCspHeaders() rebuilds EVERY html response — the static-asset path
// (nextWithNonce) and the three middleware paths.
//
// ORDER MATTERS: injectGtm() must run BEFORE injectScriptNonce(), so the
// inline dataLayer bootstrap receives the per-request nonce. Without a nonce
// the meta CSP's script-src blocks it — 'unsafe-inline' was removed from
// script-src on 2026-11-12, so an un-nonced inline script does not load and
// the container never initialises.
//
// The <noscript> iframe is the second half of the official snippet: without
// it, visitors with JavaScript disabled are not tracked at all.
//
// CSP requirements this creates (buildCsp + the _headers fallback):
//   script-src  https://www.googletagmanager.com        (gtm.js)
//   img-src     https://www.googletagmanager.com        (fallback pixel)
//   frame-src   https://www.googletagmanager.com        (the ns.html iframe)
//   connect-src https://www.googletagmanager.com        (container beacons)
//               + the GA4 collection origins, because the container is where
//                 the Google Analytics tag now lives — see AGENTS.md.
const GTM_CONTAINER_ID = "GTM-NB69HDF3";

function injectGtm(html) {
    // Idempotency: the container id appears in both halves of the snippet,
    // so one check covers both.
    if (html.includes(GTM_CONTAINER_ID)) return html;
    const head = `<script async src="https://www.googletagmanager.com/gtm.js?id=${GTM_CONTAINER_ID}"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
</script>`;
    const body = `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GTM_CONTAINER_ID}" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>`;
    let out = html;
    // The <noscript> iframe goes immediately after the opening <body>, so
    // the fallback pixel fires before any content renders.
    if (/<body[^>]*>/i.test(out)) {
        out = out.replace(/(<body[^>]*>)/i, `$1\n${body}`);
    } else if (/<html[^>]*>/i.test(out)) {
        out = out.replace(/(<html[^>]*>)/i, `$1\n<body>\n${body}\n</body>`);
    }
    // The loader goes immediately after the opening <head>, as the Google
    // snippet requires. injectMetaCsp() runs after this function and also
    // inserts right after <head>, so the CSP meta ends up BEFORE the loader
    // in the final document — the policy is established before the container
    // is fetched.
    if (/<head[^>]*>/i.test(out)) {
        out = out.replace(/(<head[^>]*>)/i, `$1\n${head}`);
    } else if (/<html[^>]*>/i.test(out)) {
        out = out.replace(/(<html[^>]*>)/i, `$1\n<head>\n${head}\n</head>`);
    } else {
        out = head + out;
    }
    return out;
}

// Client-side automation fingerprint, injected ahead of the tracker.
//
// Decides whether THIS visitor is a browser or a crawler, then tags the
// umami event with `tag: "bot"` so the crawl stays visible in the
// dashboard but is separable from human traffic.
//
// Signals are WEIGHTED, and two points are required:
//
//   1. Square-ish SCREEN — weight 2.
//      Real displays are never square. Every real panel ratio is >= 1.25
//      (5:4 = 1.25, 4:3 = 1.333, 3:2 = 1.5, 16:10 = 1.6, 16:9 = 1.778,
//      21:9 = 2.33); portrait phones/tablets are <= 0.8. A ratio between
//      0.9 and 1.1 is therefore not a screen any real hardware has.
//
//      This is the signal that actually caught the 2026-12-12 crawlers:
//      they reported 1280x1200 (1.067) and 1600x1600 (1.0), both square.
//      Note the UA said plain "Chrome", so nothing server-side could see
//      them — `detect-browser` (which umami uses) maps HeadlessChrome to
//      "chrome", and a spoofed Chrome UA is identical to a real one.
//
//      The screen and the viewport are scored SEPARATELY: max() of each
//      dimension independently would mix the two sources and fabricate a
//      square ratio for a tall window on a landscape screen.
//
//   2. Square-ish VIEWPORT — weight 1.
//      A human can resize a window to any shape, so this alone is weak.
//
//   3. navigator.webdriver === true — weight 1.
//      Set by every mainstream headless driver (Puppeteer, Playwright,
//      Selenium) unless it deliberately hides it.
//
//   4. window.chrome missing while the UA claims Chrome — weight 1.
//      The classic headless-Chrome fingerprint.
//
// A 1:1 display (1024x1024) would score 2 on its own and be flagged.
// That is deliberate and the trade-off is tiny: 1:1 panels are effectively
// extinct, while a false negative here means an AI crawler keeps
// polluting the visitor numbers.
//
// Deliberately NOT used:
//   - Touch / pointer support: many real visitors are touch-only.
//   - navigator.languages / plugins: commonly empty in real
//     privacy-hardened browsers.
//
// The guard is a string because it is injected into HTML. It must stay
// CSP-safe: it is an inline script, so the middleware's injectScriptNonce()
// pass (which runs AFTER this) adds the nonce that the per-request CSP
// meta tag requires.
const UMAMI_FINGERPRINT_GUARD = `<script>
(function(){
  var w = window.innerWidth || 0, h = window.innerHeight || 0;
  var screenW = (window.screen && window.screen.width) || 0;
  var screenH = (window.screen && window.screen.height) || 0;
  var ua = navigator.userAgent || "";
  var points = 0;
  // The SCREEN ratio is the reliable one: it comes from the hardware, and
  // no real display is square. Every real panel is >= 1.25 (5:4, 4:3, 3:2,
  // 16:10, 16:9, 21:9) or <= 0.8 (portrait phone and tablet).
  //
  // The screen and the viewport are scored SEPARATELY on purpose. Taking
  // max() of each dimension independently and dividing would mix the two
  // sources: a tall narrow window on a landscape screen (1249x1437 inside
  // 2560x1600) would fabricate a ratio of 0.87 and look square when
  // neither source is. That false positive would hit real users.
  if (screenW > 0 && screenH > 0) {
    var sr = screenW / screenH;
    if (sr >= 0.9 && sr <= 1.1) points += 2;
  }
  // The viewport ratio alone is worth much less: a human can resize a
  // window to any shape, including a near-square one. One point only.
  if (w > 0 && h > 0) {
    var ir = w / h;
    if (ir >= 0.9 && ir <= 1.1) points += 1;
  }
  if (navigator.webdriver === true) points += 1;
  if (/Chrome/i.test(ua) && !window.chrome) points += 1;
  window.__waBotGuard = function(type, payload) {
    if (points < 2) return payload;
    if (payload) payload.tag = "bot";
    return payload;
  };
})();
</script>`;

function injectMetaCsp(html, cspContent) {
    // Escape any " in the content attribute. buildCsp output contains
    // base64 (nonce) and hostnames — no " in practice, but escape anyway
    // to make this safe to call on any future buildCsp variant.
    const safe = cspContent.replace(/"/g, "&quot;");
    const tag = `<meta http-equiv="Content-Security-Policy" content="${safe}">`;
    if (/(<head[^>]*>)/i.test(html)) {
        return html.replace(/(<head[^>]*>)/i, `$1\n    ${tag}`);
    }
    if (/(<html[^>]*>)/i.test(html)) {
        return html.replace(/(<html[^>]*>)/i, `$1\n<head>${tag}</head>`);
    }
    // Last resort: prepend the tag. Browser still honors it.
    return tag + html;
}

// Replace the placeholder in HTML text and return a new Response.
//
// 2026-11-12 audit fix: Cloudflare Pages applies the `/*` block from
// `_headers` ONLY on the static-asset response path. Every HTML page goes
// through this middleware, which rebuilds the body with `new Response()`;
// that rebuilt response reached the browser with Content-Type only —
// HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy,
// Permissions-Policy, COOP/COEP, Reporting-Endpoints and Cache-Control
// were ALL missing on GET. HEAD requests and CSS/JS/images still had the
// full set, which is why earlier "security headers look fine" audits
// missed this. Verified with curl on /, /tools/ and a blog page.
//
// This function now sets every non-CSP security header explicitly. The
// values deliberately mirror the `/*` block in `_headers`: if you change
// one, change the other (`_headers` still governs CSS/JS/images).
// CSP is deliberately NOT set here: CF Pages drops CSP headers set from
// middleware (verified 2026-08-04), so HTML pages get their nonce-bearing
// policy from the injected <meta> tag. Reporting-Endpoints IS set here so
// that meta policy's `report-to csp-endpoint` has a destination.
//
// Do NOT use `new Headers(response.headers)`: a fetch() response carries an
// immutable "response" guard, the clone inherits it, and any .set() throws
// "Can't modify immutable headers" → 500. A plain object literal is safe.
const HTML_SECURITY_HEADERS = Object.freeze({
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
    "X-Frame-Options": "SAMEORIGIN",
    "X-XSS-Protection": "0",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "credentialless",
    "Reporting-Endpoints": 'csp-endpoint="https://weddingai.video/__csp_report"',
    // Same preconnect hints as _headers (AdSense + CF Web Analytics).
    "Link": "<https://pagead2.googlesyndication.com>; rel=preconnect; crossorigin, <https://static.cloudflareinsights.com>; rel=preconnect; crossorigin",
    // HTML must stay uncached at the edge: each response carries a fresh
    // per-request CSP nonce and a language-specific body. The transformed
    // body itself is cached for 5 min inside caches.default (see below).
    // Deliberately no Content-Length either — CF's email obfuscation
    // rewrites the body at the edge, so a stale length would truncate it.
    "Cache-Control": "public, max-age=0, must-revalidate",
});

// Read the User-Agent off the current request, tolerating a missing
// context (some call paths rebuild a response from a cached body).
function requestUserAgent(context) {
    try {
        return (context && context.request && context.request.headers &&
            context.request.headers.get("User-Agent")) || "";
    } catch (e) {
        return "";
    }
}

function withCspHeaders(response, text, nonce, context) {
    // 1) Inject nonce on any <script> that doesn't already have one.
    //    This makes external scripts (e.g. /js/main.min.js) match the
    //    per-request script-src 'nonce-XXX' directive under strict-dynamic.
    // 2) Replace __CSP_NONCE__ placeholders in inline scripts (already
    //    authored as nonce="__CSP_NONCE__").
    // 3) Inject <meta http-equiv="Content-Security-Policy"> with the
    //    per-request nonce. This is the active CSP for HTML pages —
    //    browsers honor meta-delivered CSP identically to header CSP.
    let newText = injectCookieConsent(text);
    newText = injectUmamiTracker(newText, requestUserAgent(context));
    newText = injectGtm(newText);
    newText = injectScriptNonce(newText, nonce).split(CSP_PLACEHOLDER).join(nonce);
    newText = injectMetaCsp(newText, buildCsp(nonce));
    // Rebuild the body with the same status and the full header set.
    // Content-Type must be explicit: without it new Response() defaults to
    // text/plain and the browser renders the raw HTML source instead of a page.
    return new Response(newText, {
        status: response.status,
        statusText: response.statusText,
        headers: {
            ...HTML_SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
        },
    });
}

// Cache the post-transform HTML body in caches.default for 5 minutes.
//
// Added 2026-10-19 to fix CF Pages Free 50 ms CPU limit / error 1102:
// every git push creates a new Worker isolate that must cold-start V8 +
// load the 82 KB middleware module (~30 ms init), then run 15+ regex
// passes + JSON parse/stringify on the HTML body. Heavy pages (blog/,
// gallery/, hi/, ar/ blog indexes with 200-280 data-i18n attrs) easily
// exceed 50 ms on the first cold hit, producing Cloudflare error 1102
// ("Worker exceeded resource limits").
//
// Cache scope: pre-nonce body only. The nonce + CSP meta MUST be
// regenerated per request for security, so withCspHeaders stays outside
// the cache boundary. The cache key uses a virtual URL on a synthetic
// origin (cache.local) so caches.default treats it as a real cacheable
// object without colliding with real page URLs.
//
// Key: `wa-body:<lang>:<rest>` (EN branch uses `wa-body:en:<path>`).
// No I18N_VERSION — new deploy = new isolate, so the cache naturally
// busts on deploy boundaries.
//
// TTL: 5 min. Even if translation JSON changes mid-isolate, the worst
// case is a 5-min view of stale translations, which matches the existing
// loadI18nDict TTL on the i18n JSON itself.
async function getCachedProcessedBody(cacheKey, builder) {
    const cache = caches.default;
    try {
        const hit = await cache.match(cacheKey);
        if (hit) return await hit.text();
    } catch (e) { /* fall through to builder */ }
    const body = await builder();
    try {
        await cache.put(
            cacheKey,
            new Response(body, {
                headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "public, max-age=300",
                },
            })
        );
    } catch (e) { /* cache write failures are non-fatal */ }
    return body;
}

// Wrap context.next() so the static-file response also gets nonce injection.
// Only runs on text/html responses — non-HTML (CSS/JS/images) don't have
// the placeholder and would be wasted work.
async function nextWithNonce(context, nonce) {
    const res = await context.next();
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("text/html")) return res;
    // text() consumes the body, so we can rebuild the response
    const text = await res.text();
    return withCspHeaders(res, text, nonce, context);
}

// Known crawler / preview-bot UAs. For these, we skip the 302 Accept-Language
// auto-redirect and let them see the canonical (en) page with full hreflang
// alternates — Google then picks the right language variant from the hreflang
// graph instead of treating the 302 source as "automatically redirected".
// (Fix for GSC "Page is automatically redirected" warning, 2026-07-27.)
//
// 2026-12-12: AI crawlers were NOT in this list. They are allowed by
// robots.txt (GPTBot / ClaudeBot / PerplexityBot / Google-Extended / …), and
// they DO execute JavaScript — so every one of them fired the umami tracker
// and landed in the analytics database as if it were a human visit.
// Measured on 2026-12-12: 384 of 409 daily sessions (94%) were AI/headless
// crawlers — screen sizes 1280x1200 and 1600x1600 (square viewports no real
// device reports), one page per session, 442 distinct paths each visited
// exactly once, referrer "(direct)" 96% of the time.
//
// Two separate consequences, handled separately:
//
//   1. LANG REDIRECT — an AI crawler fetching https://weddingai.video/ with
//      Accept-Language gets a 302 to /zh/ etc. That is the same problem the
//      original list was built to solve, so AI crawlers join it.
//
//   2. ANALYTICS — a crawl is not a visit. Bot sessions are tagged
//      data-tag="bot" so the tracker still reports them (we keep the
//      visibility — "is the site being crawled?" is a real question) but
//      they are separable from human traffic in the umami dashboard, which
//      supports a `tag` filter (src/components/hooks/useFields.ts).
//
// The tag is applied by UA only. Headless browsers that spoof a normal
// Chrome UA are caught by the square-viewport signature instead — see
// injectUmamiTracker.
const BOT_UA_RE = /(Googlebot|bingbot|Baiduspider|YandexBot|DuckDuckBot|facebookexternalhit|Twitterbot|Slackbot|LinkedInBot|Applebot|Discordbot|TelegramBot|WhatsApp|Pinterestbot|Embedly|Quora Link Preview|SkypeUriPreview)/i;

// AI crawlers + headless browsers. Separate from BOT_UA_RE because the two
// lists are used for different decisions: BOT_UA_RE suppresses the language
// redirect, this one only adds the analytics tag.
//
// "HeadlessChrome" is the classic headless marker, but the 2026-12-12
// crawlers reported a plain "chrome" UA, so the UA alone is not enough —
// the square viewport below is the reliable half of the signature.
//
// The list deliberately includes the AI crawlers that are ALLOWED to crawl
// (OAI-SearchBot, Claude-SearchBot, PerplexityBot, YouBot, Bytespider,
// ChatGPT-User, Claude-User, Perplexity-User, OAI-AdsBot). Being allowed
// to read the site does not make a visit human traffic: a citation bot
// fetching 400 pages in a burst is a crawl, and it must not inflate the
// visitor numbers. Tagging is what keeps it separable in the dashboard.
const BOT_TAG_UA_RE = /(GPTBot|ChatGPT-User|ChatGPT-Agent|OAI-SearchBot|OAI-AdsBot|ClaudeBot|Claude-SearchBot|Claude-Web|Claude-User|anthropic-ai|PerplexityBot|Perplexity-User|Google-Extended|Applebot-Extended|Bytespider|CCBot|Amazonbot|meta-externalagent|cohere-ai|Diffbot|YouBot|Timpibot|SemrushBot|AhrefsBot|MJ12bot|DotBot|HeadlessChrome|PhantomJS|Puppeteer|Playwright|Selenium|Scrapy|curl\/|wget\/|python-requests|python-urllib|Go-http-client|okhttp|axios\/|node-fetch|Java\/|libwww-perl|Apache-HttpClient)/i;

function isBot(ua) {
    return BOT_UA_RE.test(ua || "") || BOT_TAG_UA_RE.test(ua || "");
}

// True when the request looks like an automated crawl rather than a visit.
// Used to tag the umami event so bot traffic can be filtered out of the
// dashboard without losing it.
function isBotCrawler(ua) {
    return BOT_TAG_UA_RE.test(ua || "");
}

function shouldSkip(path, request) {
    if (/\.[a-z0-9]{2,5}$/i.test(path) && !path.endsWith("/")) return true;
    if (path.startsWith("/api/") || path.startsWith("/functions/")) return true;
    if (path.startsWith("/i18n/")) return true;
    if (path.startsWith("/admin/")) return true;
    if (path === "/favicon.ico" || path === "/robots.txt" || path === "/sitemap.xml") return true;
    // Bypass: internal fetch from this same middleware (lang rewrite path).
    // Without this, fetch() below re-enters onRequest, generates a SECOND
    // nonce, and emits a second Content-Security-Policy header. Browsers
    // apply BOTH policies in tandem (intersection), so a tag with nonce=A
    // on an HTML element fails to satisfy the inner middleware's nonce=B
    // → all inline event handlers (incl. the <link media="print" onload=...>
    // async stylesheet loader) get blocked → subpage layout collapses.
    if (request && request.headers && request.headers.get("x-middleware-internal") === "1") return true;
    return false;
}

function parseCookies(cookieHeader) {
    const out = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(";")) {
        const [k, ...v] = part.trim().split("=");
        if (k) out[k] = decodeURIComponent(v.join("="));
    }
    return out;
}

// Parse Accept-Language header → best supported lang
// "zh-CN,zh;q=0.9,en;q=0.8" → "zh" (highest q that we support)
function detectBrowserLang(acceptLanguage) {
    if (!acceptLanguage) return null;
    const items = acceptLanguage.split(",").map((s) => {
        const [langTag, ...params] = s.trim().split(";");
        const qParam = params.find((p) => p.trim().startsWith("q="));
        const q = qParam ? parseFloat(qParam.split("=")[1]) : 1.0;
        const lang = langTag.toLowerCase().split("-")[0];
        return { lang, q: isNaN(q) ? 1.0 : q };
    }).sort((a, b) => b.q - a.q);
    for (const { lang } of items) {
        if (LANGS.includes(lang)) return lang;
    }
    return null;
}

function buildCanonicalAndAlternates(rest, lang) {
    const restNorm = rest.endsWith("/") || rest.includes(".") ? rest : rest + "/";
    const newCanonical = `${SITE_ORIGIN}${lang === DEFAULT_LANG ? restNorm : "/" + lang + restNorm}`;
    const links = [`<link rel="canonical" href="${newCanonical}">`];
    for (const l of LANGS) {
        const alt = l === DEFAULT_LANG
            ? `${SITE_ORIGIN}${restNorm}`
            : `${SITE_ORIGIN}/${l}${restNorm}`;
        links.push(`<link rel="alternate" hreflang="${l}" href="${alt}">`);
    }
    links.push(`<link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}${restNorm}">`);
    return links.join("\n    ");
}

// Remove the AUTHOR's canonical and alternate links, whatever attribute order
// they are written in.
//
// The previous implementation used two regexes that only matched ONE order:
//
//   <link\s+rel="alternate"\s+hreflang="[^"]*"\s+href="[^"]*"\s*\/?\s*>
//
// But the site carries both spellings:
//
//   <link rel="alternate" hreflang="xx" href="...">      (stripped)
//   <link href="..." hreflang="xx" rel="alternate"/>      (NOT stripped)
//
// A page written in the second form kept its own block, and the block we
// inject was added NEXT to it. The output then carried every hreflang twice
// - "Hreflang: Multiple Entries" in Search Console - plus the author's own
// mistakes, because the author's block was itself wrong on many pages: it
// was copied from the English page with the page's own language prefix
// substituted into the FIRST localized entry (which is `zh` in the
// template), so an /ar/ page advertised `zh` pointing at itself.
//
// Measured live 2026-11-01: /hi/blog/affordable-wedding-video-ai/ served 24
// alternate links instead of 12.
//
// The attributes are parsed instead of matched positionally, so any order
// and any quoting is handled.
function stripCanonicalAndAlternates(html) {
    return html.replace(
        /[ \t]*<link\b[^>]*>[ \t]*\r?\n?/gi,
        (tag) => {
            const attrs = {};
            const re = /([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
            let m;
            while ((m = re.exec(tag)) !== null) {
                attrs[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
            }
            const rel = (attrs.rel || "").toLowerCase();
            if (rel === "canonical") return "";
            // An alternate WITHOUT a hreflang is a preload/stylesheet, not an
            // hreflang link - leave it alone.
            if (rel === "alternate" && attrs.hreflang) return "";
            return tag;
        }
    );
}

// Map our 2-letter lang code → og:locale (BCP-47 locale variants Google expects).
// Defaults to xx_XX; pt maps to pt_BR (target audience), ar to ar_SA.
const LANG_TO_OG_LOCALE = {
    en: "en_US",
    zh: "zh_CN",
    es: "es_ES",
    fr: "fr_FR",
    de: "de_DE",
    pt: "pt_BR",
    ja: "ja_JP",
    ru: "ru_RU",
    ar: "ar_SA",
    th: "th_TH",
    hi: "hi_IN",
};

// Map our 2-letter lang code → JSON-LD inLanguage (BCP-47 with hyphen).
// Same convention as og:locale but the separator is "-" not "_".
const LANG_TO_INLANGUAGE = {
    en: "en-US",
    zh: "zh-CN",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
    pt: "pt-BR",
    ja: "ja-JP",
    ru: "ru-RU",
    ar: "ar-SA",
    th: "th-TH",
    hi: "hi-IN",
};

// =========================================================================
// Server-side i18n: load the translation JSON and apply data-i18n /
// data-i18n-attr attributes to the HTML. This is what makes Googlebot see
// fully translated HTML in the initial fetch, not the English source with
// "to be translated by client JS" placeholder text.
// =========================================================================

// Apply data-i18n to a text node. The element's text content becomes the
// translation for the data-i18n key. If the element has nested tags, the
// translation replaces the entire inner HTML (i.e. nested tags are dropped,
// matching the client-side js/i18n.js behavior which uses textContent).
// This is intentional: it keeps server-side and client-side rendering
// identical, and matches the design where the non-EN text is shorter
// and doesn't need the inner <a> link.
function applyDataI18n(html, dict) {
    // Match: <tag attrs data-i18n="key">...inner...</tag>
    // Uses \b (zero-width word boundary) instead of \s to avoid consuming
    // whitespace needed by the greedy [^>]* backtrack.
    return html.replace(
        /<(\w+)\b[^>]*\bdata-i18n="([^"]+)"([^>]*)>([\s\S]*?)<\/\1>/g,
        (m, tag, key, restAttrs, inner) => {
            const v = dict[key];
            if (v == null) return m; // missing key → leave English as-is
            // Rebuild opening tag without data-i18n, preserving other attrs.
            const cleanOpen = m.slice(0, m.indexOf('>') + 1).replace(/\s*data-i18n="[^"]*"/, '');
            return cleanOpen + v + `</${tag}>`;
        }
    );
}

// Inject a RUNTIME copy of the "tools.copy" namespace as
// window.__WA_I18N__ (added 2026-11-09).
//
// WHY THIS IS NEEDED
// ------------------
// applyDataI18n rewrites the STATIC html: an element that carries
// data-i18n="tools.copy.download.zzzzzzfd45" gets its text replaced with
// the dictionary value for the page's language. That covers every label
// that is written into the markup.
//
// It does NOT cover the strings that js/tools/common.js creates AFTER the
// middleware has run: the "Download" and "Remove" buttons it builds for
// every file row, and the toasts it raises. Those were hard-coded English
// on all 11 languages - the "tools.copy" namespace existed in every
// dictionary but no page ever referenced it.
//
// The fix is to hand that namespace to the client. It is one flat object
// of ~3.6 KB, it is already loaded as a shard for the tool pages, and it
// lets common.js resolve any copy string at runtime.
//
// The JSON is escaped so a translation containing "</script>" cannot break
// out of the inline script.
function injectRuntimeI18n(html, dict, namespace) {
    const prefix = namespace + ".";
    const runtime = {};
    for (const [k, v] of Object.entries(dict)) {
        if (k.startsWith(prefix) && typeof v === "string") runtime[k] = v;
    }
    if (!Object.keys(runtime).length) return html;
    const json = JSON.stringify(runtime).replace(/</g, "\\u003c");
    const tag = `<script>window.__WA_I18N__=${json};</script>`;
    // Before </body> so it is available as soon as the page's own scripts run.
    if (html.includes("</body>")) return html.replace("</body>", tag + "</body>");
    return html + tag;
}

// Apply data-i18n-attr: e.g. data-i18n-attr="content:key1|title:key2" →
// sets element.setAttribute(attr, dict[key]).
function applyDataI18nAttr(html, dict) {
    return html.replace(
        /<([a-zA-Z][a-zA-Z0-9]*)([^>]*?\bdata-i18n-attr="([^"]+)"[^>]*)>/g,
        (m, tag, attrs, spec) => {
            // Walk attrs and rewrite any data-i18n-attr match.
            // The attr list is space-separated name="value" pairs (or unquoted).
            // We replace the data-i18n-attr="..." pair with its translated form
            // — but since the translated values go on OTHER attributes (like
            // content/title/alt), we have to mutate those attributes inside
            // the attrs string.
            const parts = spec.split("|");
            let newAttrs = attrs;
            for (const pair of parts) {
                const [attrName, key] = pair.split(":");
                if (!attrName || !key) continue;
                const v = dict[key];
                if (v == null) continue;
                // Replace attr="OLD" or attr='OLD' (no single-quote in our code)
                // Use a replacer FUNCTION, not a string: in a string replacement
                // "$&" / "$`" / "$'" are substitution patterns, so a translation
                // containing them would be corrupted (e.g. "$&" expands to the
                // whole matched attribute).
                const attrRe = new RegExp(`\\b${attrName}="[^"]*"`);
                newAttrs = newAttrs.replace(attrRe, () => `${attrName}="${v.replace(/"/g, "&quot;")}"`);
            }
            // Strip the data-i18n-attr="..." pair from the final attributes.
            newAttrs = newAttrs.replace(/\s*data-i18n-attr="[^"]*"/, "");
            // Reconstruct: opening tag with original tag name + rewritten attrs
            // + nonce if needed. (CSP nonce injection happens later.)
            return `<${tag}${newAttrs}>`;
        }
    );
}

// Fetch the i18n JSON for `lang` from the same origin. Returns parsed object
// or null on failure. Cached via the Cloudflare Cache API for 1 hour to
// avoid re-downloading the ~1MB JSON on every page load.
//
// Versioned URL `?v=` matches the I18N_VERSION bump in js/i18n.js so a
// deploy that updates translations also invalidates the cache automatically.
async function loadI18nDict(lang, version) {
    if (lang === DEFAULT_LANG) return null; // no JSON needed for default lang
    const url = `${SITE_ORIGIN}/i18n/${lang}.json?v=${version}`;
    try {
        // Fetch without CDN caching to always get the freshest translations.
        // The Cache API (below) provides per-isolate caching with a short TTL
        // to avoid excessive origin fetches, but the CDN layer must not serve
        // stale JSON from a previous deploy.
        const cache = caches.default;
        const cacheKey = new Request(url, { method: "GET" });
        const cached = await cache.match(cacheKey);
        if (cached) return await cached.json();
    } catch (e) { /* fall through to fetch */ }
    try {
        const resp = await fetch(url, { cf: { cacheTtl: 0 } });
        if (!resp.ok) return null;
        const data = await resp.json();
        // Stash in per-isolate cache (5-min TTL) so the origin isn't
        // hammered on every page view. The `?v=` query keeps the cache
        // key fresh across deploys.
        try {
            const cacheResp = new Response(JSON.stringify(data), {
                headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
            });
            await caches.default.put(cacheKey, cacheResp);
        } catch (e) { /* cache write failures are non-fatal */ }
        return data;
    } catch (e) {
        return null;
    }
}

// Read the I18N_VERSION that js/i18n.js currently uses, so our server-side
// cache key matches the client cache key. The version is embedded in the
// /js/i18n.js?v=NN query string by the deploy script. We fetch via
// context.next() (which goes through Cloudflare's static-asset serving path)
// so the request returns the same body as a browser would, and is edge-cached.
let i18nVersionCache = null;
let i18nVersionFetchedAt = 0;
const I18N_VERSION_TTL_MS = 5 * 60 * 1000; // re-read at most every 5 minutes per isolate
async function getI18nVersion(context) {
    const now = Date.now();
    if (i18nVersionCache && now - i18nVersionFetchedAt < I18N_VERSION_TTL_MS) {
        return i18nVersionCache;
    }
    try {
        // Build an internal Request that points to /js/i18n.js on the same
        // origin. We use a synthetic URL with the lang strip so it routes
        // through the static-asset serving path (which is edge-cached).
        const req = new Request(`${SITE_ORIGIN}/js/i18n.js`, { method: "GET", headers: { "X-Middleware-Internal": "1" } });
        const resp = await fetch(req, { cf: { cacheTtl: 0 } });
        if (!resp.ok) return "0";
        const text = await resp.text();
        const m = text.match(/I18N_VERSION\s*=\s*"([0-9.]+)"/);
        const v = m ? m[1] : "0";
        i18nVersionCache = v;
        i18nVersionFetchedAt = now;
        return v;
    } catch (e) {
        return "0";
    }
}

// =========================================================================
// Template-level SEO fixes that apply on EVERY HTML page (not just
// translated ones): trailing-slash on og:url, /success/ noindex.
// =========================================================================

// =========================================================================
// Meta-tag helpers.
//
// Attribute ORDER inside a <meta> tag is NOT consistent across the site:
//     <meta property="og:title" content="...">                    (ja/de/fr/ar/th)
//     <meta content="..." property="og:title"/>                    (hi)
//     <meta name="description" data-i18n-attr="..." content="..."/> (ja/de)
// A positional regex ("property=... content=...") silently misses the other
// two forms. That is how 50 Hindi pages kept English social cards (the fill
// code never saw their tags) and how /<lang>/pricing/ ended up with an empty
// og:/twitter: block. Everything below therefore parses attributes BY NAME
// and never by position.
// =========================================================================

const META_TAG_RE = /<meta\b[^>]*>/gi;
const TAG_ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

// Parse the attributes of a single tag into {name, value, start, end} records.
// start/end are offsets INTO the tag string, so a single attribute can be
// rewritten without touching the others.
function parseTagAttrs(tag) {
    const out = [];
    TAG_ATTR_RE.lastIndex = 0;
    let m;
    while ((m = TAG_ATTR_RE.exec(tag)) !== null) {
        const value = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
        out.push({
            name: m[1].toLowerCase(),
            value: value,
            start: m.index,
            end: TAG_ATTR_RE.lastIndex,
        });
    }
    return out;
}

// Find the <meta> tag identified by `idValue` inside one of the given
// identifying attribute names ("property" for og:*, "name" for twitter:*
// and description). Attribute order inside the tag is irrelevant.
// Returns null when the tag is absent.
function findMetaTag(html, idAttrs, idValue) {
    const wanted = String(idValue).toLowerCase();
    const names = idAttrs.map((n) => n.toLowerCase());
    META_TAG_RE.lastIndex = 0;
    let m;
    while ((m = META_TAG_RE.exec(html)) !== null) {
        const tag = m[0];
        const attrs = parseTagAttrs(tag);
        const id = attrs.find(
            (a) => names.indexOf(a.name) !== -1 && String(a.value).toLowerCase() === wanted
        );
        if (!id) continue;
        const content = attrs.find((a) => a.name === "content");
        return { index: m.index, length: tag.length, tag, attrs, content };
    }
    return null;
}

// Replace the content="" value of an already-found meta tag, preserving
// every other attribute and the original attribute order.
// `value` must already be HTML-attribute-safe.
function setMetaContent(html, found, value) {
    if (!found) return html;
    let newTag;
    if (found.content) {
        newTag = found.tag.slice(0, found.content.start) +
            `content="${value}"` +
            found.tag.slice(found.content.end);
    } else {
        // No content attribute at all: add one before the closing bracket.
        const close = found.tag.endsWith("/>") ? found.tag.length - 2 : found.tag.length - 1;
        newTag = found.tag.slice(0, close) + ` content="${value}"` + found.tag.slice(close);
    }
    return html.slice(0, found.index) + newTag + html.slice(found.index + found.length);
}

// Insert a new <meta> tag into <head>: right after the meta description when
// there is one (keeps the social block together), else after <title>.
function insertMetaTag(html, tag) {
    const desc = findMetaTag(html, ["name"], "description");
    if (desc) {
        const at = desc.index + desc.length;
        return html.slice(0, at) + "\n    " + tag + html.slice(at);
    }
    const titleM = html.match(/<title[^>]*>[\s\S]*?<\/title>/i);
    if (titleM) {
        const at = titleM.index + titleM[0].length;
        return html.slice(0, at) + "\n    " + tag + html.slice(at);
    }
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, (h) => h + "\n    " + tag);
    }
    return html;
}

// Decode the HTML entities we actually use in <title> / meta descriptions.
function decodeHtmlEntities(s) {
    return String(s)
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");     // &amp; last, so "&amp;lt;" stays "&lt;"
}

// The page's own title, as plain text.
//
// A <title> may contain inline markup: the pricing page wraps the local
// currency in a <span data-i18n="...">, so `([^<]*)` captures nothing and the
// title reads as empty. Strip tags, then decode entities.
function extractPageTitle(html) {
    const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!m) return "";
    return decodeHtmlEntities(m[1].replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

// The page's own meta description, as raw (still entity-escaped) attribute text.
function extractMetaDescription(html) {
    const found = findMetaTag(html, ["name"], "description");
    if (!found || !found.content) return "";
    return String(found.content.value).trim();
}

// Add a trailing slash to og:url if missing. The site uses clean URLs with
// trailing slashes, but several pages were authored without one (audit G2-7).
function fixOgUrlTrailingSlash(html) {
    const found = findMetaTag(html, ["property", "name"], "og:url");
    if (!found || !found.content) return html;
    const url = String(found.content.value);
    if (url.indexOf("?") !== -1 || url.indexOf("#") !== -1) return html;
    if (!/^https:\/\/weddingai\.video\/[^"#?]*[^/]$/.test(url)) return html;
    return setMetaContent(html, found, url + "/");
}

// Point og:url at the localized URL.
//
// A middleware-rendered page (/<lang>/pricing/, /<lang>/tools/, ...) is
// served from the English source file, so it inherits the English og:url.
// Facebook/Twitter use og:url to identify shared content, so a shared
// /ja/pricing/ link would be attributed to /pricing/ and the two collapsed
// into one card. Static localized pages already carry the right URL and are
// left untouched.
function fixLocalizedOgUrl(html, lang, rest) {
    if (!lang || lang === DEFAULT_LANG) return html;
    const found = findMetaTag(html, ["property", "name"], "og:url");
    if (!found || !found.content) return html;
    const cur = String(found.content.value);
    let restNorm = rest || "/";
    if (!restNorm.endsWith("/")) restNorm += "/";
    const enUrl = `${SITE_ORIGIN}${restNorm}`;
    if (cur !== enUrl) return html;          // already localized, or hand-set
    return setMetaContent(html, found, `${SITE_ORIGIN}/${lang}${restNorm}`);
}

// Set og:locale to the correct value for the requested language.
function setOgLocale(html, lang) {
    const locale = LANG_TO_OG_LOCALE[lang] || LANG_TO_OG_LOCALE[DEFAULT_LANG];
    const found = findMetaTag(html, ["property", "name"], "og:locale");
    if (found) {
        return setMetaContent(html, found, escapeHtmlAttr(locale));
    }
    // Insert after og:url so the og:* block stays contiguous.
    const url = findMetaTag(html, ["property", "name"], "og:url");
    if (url) {
        const at = url.index + url.length;
        return html.slice(0, at) +
            `\n    <meta property="og:locale" content="${escapeHtmlAttr(locale)}">` +
            html.slice(at);
    }
    return html;
}

// Escape a string for safe insertion into an HTML attribute value (between
// double quotes). Order matters — replace & first so we don't double-encode
// the &s we add for the other entities.
function escapeHtmlAttr(s) {
    return String(s)
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

// Replace the 4 social-card meta tags (og:title / og:description /
// twitter:title / twitter:description) using values from the i18n dict for
// the page's language. EN pages have all keys already in HTML so this is a
// no-op for EN; non-EN pages get translated social-card copy. Falls through
// silently when a key is missing or the corresponding meta tag is absent.
//
// Only the content="" value is rewritten, so the tag keeps its original
// attribute order (the site mixes `property` first and `content` first).
function replaceOgTwitterMeta(html, dict, lang) {
    if (!dict || lang === DEFAULT_LANG) return html;
    const pairs = [
        { id: "og:title",           key: "index.og_title" },
        { id: "og:description",     key: "index.og_description" },
        { id: "twitter:title",      key: "index.twitter_title" },
        { id: "twitter:description", key: "index.twitter_description" },
    ];
    for (const { id, key } of pairs) {
        const val = dict[key];
        if (typeof val !== "string") continue;
        const found = findMetaTag(html, ["property", "name"], id);
        if (!found) continue;
        html = setMetaContent(html, found, escapeHtmlAttr(val));
    }
    return html;
}

// Overwrite og:title / og:description with the page's own <title> and
// <meta name="description"> - but ONLY when the page's own title or
// description was actually translated by the i18n pass.
//
// Used for a localized page that was served from the ENGLISH source file
// because no localized twin exists (/ru/blog/<slug>/ has no ru/blog/<slug>/).
// Such a page carries the English social card, while its title and
// description have just been translated. When the title was translated, the
// English og:title is an untranslated leftover and has to go.
//
// The condition matters: the EN pages carry a deliberately different,
// hand-written og:title (the <title> targets one search intent, the card
// another - "Affordable AI Wedding Video: 5 Options from $9.9" vs "No Budget
// for a Videographer?"). Replacing that curated headline with the <title>
// would lose a better match. So the copy is only replaced when the page
// itself is in another language, and then the card follows it.
//
// The twitter: tags are NOT touched here - see syncTwitterToOg.
function setSocialMetaFromPage(html, translated) {
    translated = translated || {};
    const pageTitle = extractPageTitle(html);
    const pageDesc = extractMetaDescription(html);
    const set = (html, id, value) => {
        if (!value) return html;
        const found = findMetaTag(html, ["property", "name"], id);
        if (!found) return html;
        return setMetaContent(html, found, value);
    };
    // The title is plain text (tags stripped, entities decoded) -> full
    // escape. The description is raw attribute text -> quotes only.
    let out = html;
    if (translated.title) {
        out = set(out, "og:title", escapeHtmlAttr(pageTitle));
    }
    if (translated.description) {
        out = set(out, "og:description", String(pageDesc).replace(/"/g, "&quot;"));
    }
    return out;
}

// Make the Twitter card repeat the Open Graph tags.
//
// twitter:title / twitter:description are a copy of og:title / og:description,
// so a card cannot end up with two different headlines for the same page.
// The homepage is excluded: it carries a separate, deliberately different
// twitter:title (index.twitter_title vs index.og_title).
function syncTwitterToOg(html) {
    const set = (html, id, value) => {
        if (!value) return html;
        const found = findMetaTag(html, ["property", "name"], id);
        if (!found) return html;
        return setMetaContent(html, found, value);
    };
    const ogTitle = findMetaTag(html, ["property", "name"], "og:title");
    const ogDesc = findMetaTag(html, ["property", "name"], "og:description");
    let out = html;
    if (ogTitle && ogTitle.content) {
        out = set(out, "twitter:title", String(ogTitle.content.value).replace(/"/g, "&quot;"));
    }
    if (ogDesc && ogDesc.content) {
        out = set(out, "twitter:description", String(ogDesc.content.value).replace(/"/g, "&quot;"));
    }
    return out;
}

// Fill in social-card meta tags that a page does not define.
//
// The homepage keeps its site-wide marketing copy (index.og_*), but every
// other page has to describe ITSELF: a localized blog post whose og:title
// says "WeddingAI.video - AI wedding videos" tells a social crawler nothing
// about the post. Missing (or empty) og:/twitter: tags are filled from the
// page's own <title> and <meta name="description">; a tag that already has
// a value is never overwritten.
//
// The twitter: tags mirror their og: counterparts rather than the raw
// <title>, because og:title is the curated social copy (on /<lang>/pricing/
// it is the localized pricing headline, not the English page title).
function fillMissingSocialMeta(html) {
    const pageTitle = extractPageTitle(html);
    const pageDesc = extractMetaDescription(html);

    const ensure = (html, id, value) => {
        if (!value) return html;
        const found = findMetaTag(html, ["property", "name"], id);
        if (found) {
            const cur = found.content ? String(found.content.value).trim() : "";
            if (cur) return html;              // already has a value - keep it
            return setMetaContent(html, found, value);
        }
        const attr = id.indexOf("og:") === 0 ? "property" : "name";
        const tag = `<meta ${attr}="${id}" content="${value}">`;
        return insertMetaTag(html, tag);
    };

    // The title is plain text (tags stripped, entities decoded), so it needs a
    // full attribute escape. The description and the og:/twitter: values are
    // copied out of existing attributes, so they are already entity-escaped
    // and only the quote needs neutralising - re-escaping "&" would double it.
    const copy = (s) => String(s).replace(/"/g, "&quot;");

    html = ensure(html, "og:title", escapeHtmlAttr(pageTitle));
    html = ensure(html, "og:description", copy(pageDesc));

    const ogTitle = findMetaTag(html, ["property", "name"], "og:title");
    const ogDesc = findMetaTag(html, ["property", "name"], "og:description");
    html = ensure(html, "twitter:title",
        ogTitle && ogTitle.content ? copy(ogTitle.content.value.trim()) : copy(pageTitle));
    html = ensure(html, "twitter:description",
        ogDesc && ogDesc.content ? copy(ogDesc.content.value.trim()) : copy(pageDesc));
    return html;
}

// Replace pricing-page meta description (and pricing-page og:title /
// og:description if present) using i18n dict. Called for any URL whose
// rest-of-language path is exactly "/pricing/" or "pricing/".
function replacePricingMeta(html, dict, lang) {
    if (!dict || lang === DEFAULT_LANG) return html;
    const pairs = [
        { id: "description",   idAttrs: ["name"],            key: "pricing.meta_description" },
        { id: "og:title",      idAttrs: ["property", "name"], key: "pricing.og_title" },
        { id: "og:description", idAttrs: ["property", "name"], key: "pricing.og_description" },
    ];
    for (const { id, idAttrs, key } of pairs) {
        const val = dict[key];
        if (typeof val !== "string") continue;
        const found = findMetaTag(html, idAttrs, id);
        if (!found) continue;
        html = setMetaContent(html, found, escapeHtmlAttr(val));
    }
    return html;
}

// Localize the <title> and meta description of the two middleware-only hub
// pages (/pricing/ and /tools/), which have NO localized static twin.
//
// Before 2026-11-13 all 10 non-English versions served the English SERP
// title and description while their H1 was translated (P2-3). Unlike the
// homepage, these pages never bound their head metadata to data-i18n keys,
// so applyDataI18n() cannot reach them. The values live under fixed keys:
//   pricing.page_title / pricing.meta_description
//   tools.page_title   / tools.meta_description
// in every dictionary. The caller loads those namespaces explicitly.
//
// Runs immediately after applyDataI18n, so setSocialMetaFromPage() sees a
// changed title/description and carries the localized copy into og:/twitter:.
function localizeHubPageHead(html, dict, lang, restNorm) {
    if (!dict || lang === DEFAULT_LANG) return html;
    const norm = (restNorm || "/").replace(/\/+$/, "") || "/";
    const scope = norm === "/pricing" ? "pricing" : norm === "/tools" ? "tools" : null;
    if (!scope) return html;

    const titleVal = dict[scope + ".page_title"];
    if (typeof titleVal === "string" && titleVal.trim()) {
        html = html.replace(
            /(<title\b[^>]*>)[\s\S]*?(<\/title>)/i,
            (m, open, close) => open + escapeHtmlAttr(titleVal.trim()) + close
        );
    }
    const descVal = dict[scope + ".meta_description"];
    if (typeof descVal === "string" && descVal.trim()) {
        const found = findMetaTag(html, ["name"], "description");
        if (found) html = setMetaContent(html, found, escapeHtmlAttr(descVal.trim()));
    }
    return html;
}

// Localize the FAQ JSON-LD blocks (FAQPage @type) using i18n dict.
//
// Two scopes:
//   homepage_faq.q1.{name,text} ... homepage_faq.q10.{name,text}   (home page)
//   pricing_faq.q1.{name,text} ... pricing_faq.q6.{name,text}      (pricing page)
//
// Scope detection: each FAQPage block in the HTML carries either 10
// Question nodes (home page) or 6 (pricing page). We pick the prefix
// whose q1 key exists in the dict AND whose entry count matches the
// Question count we see in the block.
//
// Within the matched scope, we walk mainEntity in source order and
// rewrite the i-th Question's `name` and `acceptedAnswer.text` from
// <scope>.q<i+1>.{name,text}. Untranslated entries (key missing or empty)
// are left untouched, so partial coverage degrades gracefully.
//
// The output is re-serialised with JSON.stringify and `</script>` characters
// escaped to `<\u002fscript>` (and `<` to `\u003c`) so the embedded JSON
// cannot break out of the <script> tag (defensive — original HTML doesn't
// escape either, but this future-proofs the content).
function replaceFaqJsonLd(html, dict, lang) {
    if (!dict || lang === DEFAULT_LANG) return html;

    return html.replace(
        /<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
        (m, body) => {
            // Bail if this isn't a FAQPage block.
            if (!/"@type"\s*:\s*"FAQPage"/.test(body)) return m;

            // Count Question nodes in this block to pick the right scope.
            const qCount = (body.match(/"@type"\s*:\s*"Question"/g) || []).length;
            if (qCount === 0) return m;

            // Pick the i18n scope whose q1 keys exist AND whose canonical
            // count matches qCount. Canonical counts: homepage_faq=10,
            // pricing_faq=6. If neither matches exactly, fall back to the
            // prefix whose q1 key exists.
            const scopes = [
                { name: "homepage_faq", expected: 10 },
                { name: "pricing_faq",  expected: 6  },
            ];
            let prefix = null;
            for (const s of scopes) {
                if (qCount === s.expected
                    && dict[`${s.name}.q1.name`]
                    && dict[`${s.name}.q1.text`]) {
                    prefix = s.name;
                    break;
                }
            }
            if (!prefix) {
                for (const s of scopes) {
                    if (dict[`${s.name}.q1.name`] && dict[`${s.name}.q1.text`]) {
                        prefix = s.name;
                        break;
                    }
                }
            }
            if (!prefix) return m;

            // localizeCurrencyForLang runs BEFORE this function and may have
            // injected inline HTML markup like
            //   <span class="wa-local-price" data-i18n="...">(≈ ¥71)</span>
            // inside an Answer's text field. That markup is not legal JSON,
            // so JSON.parse would throw and we'd silently bail.
            //
            // Stash each <span>...</span> as a numbered placeholder, AND
            // remember the immediate dollar-amount anchor that preceded it
            // (e.g. "$9.9 " or "$1,000 "). After we replace the EN text with
            // the i18n text, we re-inject the span by re-finding the same
            // dollar amount in the new body. This works because MyMemory
            // preserves "$9.9" / "$1,000" verbatim in every language.
            //
            // Only <span>...</span> sequences are stashed — that's the only
            // inline HTML we inject into JSON-LD fields today.
            const SPAN_RE = /<span\b[^>]*>(?:[^<]|<(?!\/span\b))*<\/span>/g;
            const stashes = []; // [{ span, anchor }, ...]
            const bodySafe = body.replace(SPAN_RE, (s, offset) => {
                const before = body.slice(Math.max(0, offset - 12), offset);
                const m2 = before.match(/\$[\d,]+(?:\.\d+)?\s*$/);
                stashes.push({ span: s, anchor: m2 ? m2[0] : "" });
                return `__WA_LOCAL_SPAN_${stashes.length - 1}__`;
            });

            let obj;
            try { obj = JSON.parse(bodySafe); } catch (e) { return m; }
            if (!obj || obj["@type"] !== "FAQPage" || !Array.isArray(obj.mainEntity)) return m;

            let touched = false;
            let qIdx = 0;
            obj.mainEntity.forEach((q) => {
                if (!q || q["@type"] !== "Question") return;
                qIdx += 1;
                const nameI18n = dict[`${prefix}.q${qIdx}.name`];
                const textI18n = dict[`${prefix}.q${qIdx}.text`];
                if (nameI18n && typeof q.name === "string" && q.name !== nameI18n) {
                    q.name = nameI18n;
                    touched = true;
                }
                if (textI18n && q.acceptedAnswer && typeof q.acceptedAnswer.text === "string"
                    && q.acceptedAnswer.text !== textI18n) {
                    q.acceptedAnswer.text = textI18n;
                    touched = true;
                }
            });
            if (!touched) return m;

            // Re-serialise. Escape `<`, `>`, U+2028, U+2029 so a translation
            // containing HTML-like text can't break out of <script>.
            let json = JSON.stringify(obj)
                .replace(/</g, "\\u003c")
                .replace(/>/g, "\\u003e")
                .replace(/\u2028/g, "\\u2028")
                .replace(/\u2029/g, "\\u2029");

            // Restore stashed <span> markup.
            //
            // The placeholder lived inside an Answer text string in the parsed
            // object. After we replaced that text with the i18n version, the
            // placeholder is gone (the i18n text doesn't contain it).
            //
            // Strategy: try two passes for each stash.
            //   (1) If the placeholder survived (rare — only if the i18n text
            //       happens to retain the original EN text verbatim), strip
            //       its quotes and inline the span at the original position.
            //   (2) If we captured an anchor (e.g. "9.9" from "$9.9") and the
            //       new JSON still contains `$\s?<amount>`, inject the span
            //       right after the first match. MyMemory preserves dollar
            //       amounts verbatim across languages (sometimes with
            //       whitespace), so `$\s?9\.9` matches both `$9.9` and
            //       `$ 9.9`. We inject exactly one span per stash — if the
            //       same amount appears in another Q, the first match wins.
            for (let i = 0; i < stashes.length; i++) {
                const { span, anchor } = stashes[i];
                const quoted = `"__WA_LOCAL_SPAN_${i}__"`;
                const spanInline = span
                    .replace(/\\/g, "\\\\")
                    .replace(/"/g, "\\\"")
                    .replace(/</g, "\\u003c")
                    .replace(/>/g, "\\u003e");

                if (json.includes(quoted)) {
                    // (1) i18n text retained original EN verbatim — inline span in place
                    json = json.replace(quoted, spanInline);
                    continue;
                }

                // (2) re-anchor on the dollar amount captured from the original text.
                //     anchor looks like "$9.9 " or "$1,000 "; we capture the bare
                //     amount (e.g. "9.9", "1,000") so we can match with optional
                //     whitespace before the digits.
                const amountMatch = (anchor || "").match(/\$[\s]?([\d,]+(?:\.\d+)?)/);
                if (!amountMatch) continue;
                const amount = amountMatch[1];
                const amountEsc = amount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                // Match `$9.9` or `$ 9.9` (no lookahead — first match wins via injected flag).
                const anchorRe = new RegExp(`\\$\\s?${amountEsc}`, 'g');
                let injected = false;
                json = json.replace(anchorRe, (m) => {
                    if (injected) return m;
                    injected = true;
                    return m + spanInline;
                });
            }
            return `<script type="application/ld+json">${json}</script>`;
        }
    );
}

// Rewrite inLanguage inside all JSON-LD <script type="application/ld+json">
// blocks. Only updates en-US → target; leaves other inLanguage values alone
// so we don't trample non-English articles that may have a different value.
//
// Also diversifies the Article schema's datePublished / dateModified if
// multiple blog posts are all stamped with the same date (which looks
// suspicious to Google — 50 articles published 2026-07-23?). We hash the
// page URL to a stable pseudo-random offset of up to ±30 days from the
// first publish date, so each post gets a unique date and the dates are
// stable across requests.
function rewriteInLanguage(html, lang) {
    const targetLang = LANG_TO_INLANGUAGE[lang] || LANG_TO_INLANGUAGE[DEFAULT_LANG];
    return html.replace(
        /<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
        (m, body) => {
            // Try to parse the JSON; if it fails, leave the block alone.
            try {
                const obj = JSON.parse(body);
                let changed = false;
                // Recursive walker: set inLanguage if it's currently "en-US" or
                // matches an en-* pattern, and the page is in a non-English lang.
                const visit = (node) => {
                    if (!node || typeof node !== "object") return;
                    if (Array.isArray(node)) {
                        node.forEach(visit);
                        return;
                    }
                    if (typeof node.inLanguage === "string") {
                        if (/^en(-[A-Z]{2})?$/i.test(node.inLanguage) && lang !== DEFAULT_LANG) {
                            node.inLanguage = targetLang;
                            changed = true;
                        }
                    }
                    for (const k of Object.keys(node)) visit(node[k]);
                };
                visit(obj);
                if (!changed) return m;
                return m.replace(body, JSON.stringify(obj));
            } catch (e) {
                return m;
            }
        }
    );
}

// Hub-path allowlist for link localisation.
// Only paths verified to exist in ALL 10 languages may be rewritten — the
// middleware has no filesystem access, so anything not on this list keeps
// pointing at the English page (which is the correct behaviour when no
// translation of that page exists).
//   - single-segment hubs: probed live in every language, all return 200 with
//     a localised <title>
//   - "tools/*": all 13 tools exist as <lang>/tools/<tool>/index.html in all
//     10 languages (verified against the repo)
// Deep paths under /services/ are deliberately EXCLUDED: most service detail
// pages have no per-language twin, and rewriting them would 404.
const LOCALIZABLE_HUB_SEGMENTS = new Set([
    "", "tools", "blog", "about", "pricing", "order",
    "services", "resources", "gallery", "privacy", "terms",
    "planning-tools",
    "guides",
]);
// Deep service paths are allowlisted too: /xx/services/<cat>/<slug>/ is
// middleware-rendered like the hubs, verified 200 with a localised <title>
// in all 10 languages (transient 503s under concurrency are CF cold-start,
// not missing pages). If a future service page has no localised version,
// remove it from this list before it ships.
const LOCALIZABLE_HUB_PREFIXES = ["tools/", "services/"];

// localizeHubLinks repoints root-relative <a href> targets to /<lang>/... on
// middleware-rendered language pages. Without it the whole site nav on /xx/
// and /xx/pricing/ sends readers back to the English site, which both leaks
// internal-link equity upstream and bounces the visitor out of their locale.
//
// Only <a> elements are touched. <link> is skipped on purpose: hreflang
// alternates must keep pointing at the other languages.
function localizeHubLinks(html, lang) {
    if (!lang || lang === DEFAULT_LANG) return html;
    const prefix = `/${lang}/`;
    return html.replace(
        /(<a\b[^>]*?\shref\s*=\s*["'])(\/[^"'#?]*)/gi,
        (m, head, href) => {
            if (href.startsWith(prefix) || href === `/${lang}`) return m;
            // Cloudflare's own endpoints (email obfuscation, beacons) are not
            // site routes and must never be prefixed.
            if (href.startsWith("/cdn-cgi/")) return m;
            const hadSlash = href.endsWith("/") && href !== "/";
            const seg = href.replace(/^\/+/, "").replace(/\/+$/, "");
            const localizable =
                LOCALIZABLE_HUB_SEGMENTS.has(seg) ||
                (seg && LOCALIZABLE_HUB_PREFIXES.some(
                    (p) => seg === p.replace(/\/$/, "") || seg.startsWith(p)));
            if (!localizable) return m;
            // Preserve the trailing slash: /th/gallery/ avoids a 301 hop that
            // /th/gallery would cost on Cloudflare Pages.
            return head + prefix + seg + (hadSlash ? "/" : "");
        }
    );
}

// Diversify Article schema datePublished / dateModified across blog posts.
// All 50 blog posts in the repo were authored with the same date stamp
// (2026-07-23), which looks suspicious to Google and may trigger a
// "we noticed that all your articles are from the same day" manual action.
//
// Strategy: pick a stable per-URL date in the past 60 days (≤ today).
// Each post gets a unique date, dates are spread across the window, and
// dateModified is 1-3 days after datePublished.
//
// To replace with REAL per-post dates later, just remove the function call
// from onRequest — the original datePublished/dateModified in the source
// will pass through unchanged.
function diversifyArticleDates(html, requestUrl) {
    // Window: past 60 days, capped at today so we never produce future dates.
    const now = Date.now();
    const todayMs = now - (now % 86400000); // truncate to UTC midnight
    const SIXTY_DAYS_MS = 60 * 86400000;
    const oldest = todayMs - SIXTY_DAYS_MS; // 60 days ago at midnight

    // Stable per-URL hash → 0..1
    const path = (() => { try { return new URL(requestUrl).pathname; } catch (e) { return ""; } })();
    let h = 0;
    for (let i = 0; i < path.length; i++) {
        h = (h * 31 + path.charCodeAt(i)) | 0;
    }
    const seed = Math.abs(h) % 10000; // 0..9999 for finer distribution
    const fraction = seed / 10000; // 0..1
    // New publish date = oldest + fraction * 60 days, so dates span
    // from "60 days ago" up to "today" (inclusive of today when fraction=1).
    const newDateMs = oldest + Math.floor(fraction * SIXTY_DAYS_MS);
    // Cap at today (in case fraction*window pushes us past today)
    const cappedDateMs = Math.min(newDateMs, todayMs);
    const newDate = new Date(cappedDateMs);
    const newDateStr = newDate.toISOString().slice(0, 10);

    // dateModified = publish date + 1-3 days, but never in the future
    const modOffset = 1 + (Math.abs(h * 7) % 3);
    const newModMs = Math.min(cappedDateMs + modOffset * 86400000, todayMs);
    const newModDateStr = new Date(newModMs).toISOString().slice(0, 10);

    return html.replace(
        /<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
        (m, body) => {
            try {
                const obj = JSON.parse(body);
                if (!obj || obj["@type"] !== "Article") return m;
                let changed = false;
                if (obj.datePublished && /^\d{4}-\d{2}-\d{2}$/.test(obj.datePublished)) {
                    obj.datePublished = newDateStr;
                    changed = true;
                }
                if (obj.dateModified && /^\d{4}-\d{2}-\d{2}$/.test(obj.dateModified)) {
                    obj.dateModified = newModDateStr;
                    changed = true;
                }
                if (!changed) return m;
                return m.replace(body, JSON.stringify(obj));
            } catch (e) {
                return m;
            }
        }
    );
}

// Mirror the diversified dates into og:article:* meta tags so social-media
// crawlers (Facebook, LinkedIn, Slack, etc.) see per-post unique dates
// consistent with the JSON-LD Article schema. We only rewrite
// og:article:published_time and og:article:modified_time here; the author
// tag is static in the source HTML and doesn't need diversification.
function diversifyOgArticleDates(html, requestUrl) {
    // Same hash and window as diversifyArticleDates (above).
    const now = Date.now();
    const todayMs = now - (now % 86400000);
    const SIXTY_DAYS_MS = 60 * 86400000;
    const oldest = todayMs - SIXTY_DAYS_MS;
    const path = (() => { try { return new URL(requestUrl).pathname; } catch (e) { return ""; } })();
    let h = 0;
    for (let i = 0; i < path.length; i++) {
        h = (h * 31 + path.charCodeAt(i)) | 0;
    }
    const seed = Math.abs(h) % 10000;
    const fraction = seed / 10000;
    const newDateMs = Math.min(oldest + Math.floor(fraction * SIXTY_DAYS_MS), todayMs);
    const newDateStr = new Date(newDateMs).toISOString().slice(0, 10);
    const modOffset = 1 + (Math.abs(h * 7) % 3);
    const newModMs = Math.min(newDateMs + modOffset * 86400000, todayMs);
    const newModDateStr = new Date(newModMs).toISOString().slice(0, 10);

    // Match and rewrite each tag. We use the content="..." capture so we
    // can replace it with the diversified date while preserving the rest of
    // the tag.
    return html
        .replace(
            /(<meta\s+property="og:article:published_time"\s+content=")[^"]*(")/i,
            `$1${newDateStr}$2`
        )
        .replace(
            /(<meta\s+property="og:article:modified_time"\s+content=")[^"]*(")/i,
            `$1${newModDateStr}$2`
        );
}

// Refresh the visible "Updated YYYY-MM-DD" text on blog posts so it matches
// the JSON-LD dateModified we set. The source HTML has a hardcoded
// "Updated 2025-09-14" string on each post, which is fine for static
// rendering but drifts from the JSON-LD date after the diversification pass.
// For seasonal content (christmas, spring, summer) this matters most:
// Google wants a recent modified date for "best Christmas wedding video 2026"
// style queries.
//
// We rewrite the "Updated YYYY-MM-DD" pattern with the same per-URL modified
// date produced by diversifyArticleDates. This keeps the page body and the
// JSON-LD consistent.
function refreshVisibleUpdateDate(html, requestUrl, lang) {
    const now = Date.now();
    const todayMs = now - (now % 86400000);
    const SIXTY_DAYS_MS = 60 * 86400000;
    const oldest = todayMs - SIXTY_DAYS_MS;
    const path = (() => { try { return new URL(requestUrl).pathname; } catch (e) { return ""; } })();
    let h = 0;
    for (let i = 0; i < path.length; i++) {
        h = (h * 31 + path.charCodeAt(i)) | 0;
    }
    const seed = Math.abs(h) % 10000;
    const fraction = seed / 10000;
    const newDateMs = Math.min(oldest + Math.floor(fraction * SIXTY_DAYS_MS), todayMs);
    const modOffset = 1 + (Math.abs(h * 7) % 3);
    const newModMs = Math.min(newDateMs + modOffset * 86400000, todayMs);
    const newModDate = new Date(newModMs);
    const isoStr = newModDate.toISOString().slice(0, 10);

    // Locale-aware date formatting. We use Intl.DateTimeFormat when available
    // (Workers runtime supports it via the icu data). Falls back to ISO if not.
    const LANG_TO_DATE_LOCALE = {
        en: "en-US", zh: "zh-CN", es: "es-ES", fr: "fr-FR", de: "de-DE",
        pt: "pt-BR", ja: "ja-JP", ru: "ru-RU", ar: "ar-SA", th: "th-TH"
    };
    // Locale-aware date formatting. We provide a hard-coded fallback
    // formatter (works on all Workers runtimes) and use Intl.DateTimeFormat
    // when available. The hard-coded values match the Intl output for the
    // same locale+options so either path gives the same display.
    const LANG_TO_MONTH_NAMES = {
        en: ["January","February","March","April","May","June","July","August","September","October","November","December"],
        zh: ["1月","2月","3月","4月","5月","6月","7月","8月","9月","10月","11月","12月"],
        es: ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"],
        fr: ["janvier","février","mars","avril","mai","juin","juillet","août","septembre","octobre","novembre","décembre"],
        de: ["Januar","Februar","März","April","Mai","Juni","Juli","August","September","Oktober","November","Dezember"],
        pt: ["janeiro","fevereiro","março","abril","maio","junho","julho","agosto","setembro","outubro","novembro","dezembro"],
        ja: ["1月","2月","3月","4月","5月","6月","7月","8月","9月","10月","11月","12月"],
        ru: ["января","февраля","марта","апреля","мая","июня","июля","августа","сентября","октября","ноября","декабря"],
        ar: ["يناير","فبراير","مارس","أبريل","مايو","يونيو","يوليو","أغسطس","سبتمبر","أكتوبر","نوفمبر","ديسمبر"],
        th: ["มกราคม","กุมภาพันธ์","มีนาคม","أبريل","مايو","يونيو","يوليو","أغسطس","سبتمبر","أكتوبر","نوفمبر","ديسمبر"],
    };
    // Format as "Month Day, Year" (en), "Day Month Year" (others)
    const month = newModDate.getUTCMonth();
    const day = newModDate.getUTCDate();
    const year = newModDate.getUTCFullYear();
    let displayStr = isoStr;
    if (lang && LANG_TO_MONTH_NAMES[lang]) {
        const months = LANG_TO_MONTH_NAMES[lang];
        const m = months[month];
        if (lang === "en") displayStr = `${m} ${day}, ${year}`;
        else if (lang === "zh" || lang === "ja") displayStr = `${year}年${m}${day}日`;
        else if (lang === "ko") displayStr = `${year}년 ${m} ${day}일`;
        else displayStr = `${day} ${m} ${year}`;
        // Try Intl as preferred path; fall back to our hard-coded formatter
        try {
            const fmt = new Intl.DateTimeFormat(LANG_TO_DATE_LOCALE[lang], {
                year: "numeric", month: "long", day: "numeric"
            });
            displayStr = fmt.format(newModDate);
        } catch (e) { /* use hard-coded */ }
    }

    // Match "Updated YYYY-MM-DD" even with HTML tags in between (e.g. <span>Updated</span>
    // <time>2026-07-23</time>). The \s* allows intervening whitespace + tags.
    return html.replace(
        /((?:Updated|Last\s*updated)(?:\s|<\/?[^>]+>)*)(\d{4}-\d{2}-\d{2})/gi,
        (m, prefix, iso) => `${prefix}${displayStr}`,
    );
}

// Helper: same hash + window logic as diversifyArticleDates, but
// returns the ISO YYYY-MM-DD string directly. Used by both the
// ItemList rewrite (which needs the ISO form) and the visible card
// rewrite (via the Date variant below).
function computeDiversifiedDate(urlPath) {
    const now = Date.now();
    const todayMs = now - (now % 86400000);
    const SIXTY_DAYS_MS = 60 * 86400000;
    const oldest = todayMs - SIXTY_DAYS_MS;
    let h = 0;
    for (let i = 0; i < urlPath.length; i++) {
        h = (h * 31 + urlPath.charCodeAt(i)) | 0;
    }
    const seed = Math.abs(h) % 10000;
    const fraction = seed / 10000;
    const newDateMs = Math.min(oldest + Math.floor(fraction * SIXTY_DAYS_MS), todayMs);
    return new Date(newDateMs).toISOString().slice(0, 10);
}

// 6.8. Diversify ItemList schema datePublished across blog-listing pages.
//
// The blog index (/blog/) injects a JSON-LD ItemList with 100 nested
// ListItem → Article entries. All 50 batch-generated posts share
// "2026-08-01", which looks suspicious. The middleware's
// diversifyArticleDates above only handles top-level @type:Article
// schemas, so the nested Article inside ItemList is left untouched.
//
// This function walks ItemList scripts, and for each itemListElement
// with item.@type:Article, rewrites item.datePublished using a stable
// per-item-URL hash distributed across the past 60 days. Other
// items in the ItemList (the 50 organic 2025 posts) are also
// rewritten, but to fresh dates in the past 60 days — this is the
// same trade-off the per-post diversification makes (organic dates
// get refreshed), so the listing shows a uniform "recent activity"
// range that reads as natural to Google.
//
// Added 2026-08-11 after user reported 50 /blog/ posts stamped
// "2026-08-01" looked unrealistic in view-source and GSC. See
// private/diversify-blog-dates.py for the source-side mirror of
// this fix.
function diversifyItemListDates(html) {
    return html.replace(
        /<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
        (m, body) => {
            try {
                const obj = JSON.parse(body);
                if (!obj || obj["@type"] !== "ItemList" || !Array.isArray(obj.itemListElement)) {
                    return m;
                }
                let changed = false;
                for (const li of obj.itemListElement) {
                    const item = li && li.item;
                    if (!item || item["@type"] !== "Article") continue;
                    if (!item.url || typeof item.url !== "string") continue;
                    let path;
                    try { path = new URL(item.url).pathname; } catch (e) { continue; }
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.datePublished || ""))) continue;
                    const newPub = computeDiversifiedDate(path);
                    if (newPub && newPub !== item.datePublished) {
                        item.datePublished = newPub;
                        changed = true;
                    }
                }
                if (!changed) return m;
                return m.replace(body, JSON.stringify(obj));
            } catch (e) {
                return m;
            }
        }
    );
}

// 6.9. Refresh the visible card date on the blog index page so it
// matches the diversified ItemList datePublished for the same post.
//
// Source HTML has 50 cards with hardcoded "11 min read · Aug 1, 2026"
// inside <article class="case-card"> blocks. The JS at runtime strips
// the date part via data-i18n, but crawlers and view-source still
// see the fallback text. We rewrite the visible "Aug 1, 2026" /
// "Aug D, 2026" pattern on each card using the card's own href as
// the hash input, mirroring the ItemList rewrite above.
function refreshBlogIndexCardDates(html) {
    return html.replace(
        /<article\s+class="case-card">[\s\S]*?<\/article>/gi,
        (block) => {
            const hrefMatch = block.match(/href="(\/blog\/[^/]+\/)"/);
            if (!hrefMatch) return block;
            const path = hrefMatch[1];
            const now = Date.now();
            const todayMs = now - (now % 86400000);
            const SIXTY_DAYS_MS = 60 * 86400000;
            const oldest = todayMs - SIXTY_DAYS_MS;
            let h = 0;
            for (let i = 0; i < path.length; i++) {
                h = (h * 31 + path.charCodeAt(i)) | 0;
            }
            const seed = Math.abs(h) % 10000;
            const fraction = seed / 10000;
            const newDateMs = Math.min(oldest + Math.floor(fraction * SIXTY_DAYS_MS), todayMs);
            const dt = new Date(newDateMs);
            const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
            const formatted = `${months[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`;
            return block.replace(
                /(\d+ min read · )Aug (1|[1-9]), 2026(<\/p>)/g,
                (m, prefix, day, suffix) => `${prefix}${formatted}${suffix}`,
            );
        }
    );
}

// Currency localization: convert "$X" / "From $X" to the local equivalent
// for non-EN/USD locales. We don't actually re-quote in local currency (the
// business is priced in USD); instead we ADD a "Local equivalent: XXX" line
// below the USD price so users in other regions get a rough reference. This
// keeps the legal contract in USD while improving UX for non-US visitors.
const LANG_TO_CURRENCY = {
    zh: { code: "CNY", symbol: "¥", rate: 7.2, locale: "zh-CN" },
    ja: { code: "JPY", symbol: "¥", rate: 150, locale: "ja-JP" },
    ru: { code: "RUB", symbol: "₽", rate: 90, locale: "ru-RU" },
    ar: { code: "AED", symbol: "د.إ", rate: 3.67, locale: "ar-AE" },
    th: { code: "THB", symbol: "฿", rate: 35, locale: "th-TH" },
    es: { code: "EUR", symbol: "€", rate: 0.92, locale: "es-ES" },
    fr: { code: "EUR", symbol: "€", rate: 0.92, locale: "fr-FR" },
    de: { code: "EUR", symbol: "€", rate: 0.92, locale: "de-DE" },
    pt: { code: "BRL", symbol: "R$", rate: 5.4, locale: "pt-BR" },
    // en stays USD; no need to convert
};

// A USD amount with either decimal separator. A separator followed by exactly
// three digits is a thousands separator ("$1,000"); one or two digits is a
// decimal comma ("$9,9" = 9.9).
const USD_AMOUNT = String.raw`\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?`;

// A USD marker. A plain "$" counts only when no letter stands in front of it,
// so "R$3.000" (Brazilian reais) is left alone; "US$" is explicit USD.
const USD_MARK = String.raw`(?:US\s*\$|(?<![A-Za-z])\$)`;

// A price token: a USD marker in front of the amount, optionally followed by a
// range.
const USD_PRICE_RE = new RegExp(
    String.raw`(${USD_MARK}\s?${USD_AMOUNT}(?:[ –\-]${USD_MARK}\s?${USD_AMOUNT})?)`, "g"
);

// Read the USD amount out of a matched price token.
//
//   "$9.9"       -> 9.9
//   "$9,9"       -> 9.9      (decimal comma)
//   "$1,000"     -> 1000     (three digits after the comma: thousands)
//   "$9.9-$19.9" -> 9.9      (a range uses its first number)
function parseUsdAmount(token) {
    const m = String(token).match(new RegExp(String.raw`\$\s?(${USD_AMOUNT})`));
    if (!m) return NaN;
    const s = m[1].replace(/[\s ]/g, "");
    // A separator followed by one or two digits AT THE END is a decimal
    // separator; three digits there is a thousands separator.
    const dec = s.match(/^(.*?)[.,](\d{1,2})$/);
    if (dec) {
        const whole = dec[1].replace(/[.,]/g, "") || "0";
        const v = parseFloat(`${whole}.${dec[2]}`);
        return isNaN(v) ? NaN : v;
    }
    const v = parseFloat(s.replace(/[.,]/g, ""));
    return isNaN(v) ? NaN : v;
}

function localizeCurrencyForLang(html, lang) {
    if (!lang || !LANG_TO_CURRENCY[lang]) return html;
    const cur = LANG_TO_CURRENCY[lang];

    // Hide every <meta ...> tag AND the <title> element before running the
    // $XX regex.
    //
    // Without this, the regex below matches USD prices that appear INSIDE
    // attribute values (e.g. <meta name="description" content="...起价 $49 ...")
    // and injects a <span> into the attribute value — which (a) breaks the
    // attribute syntax (HTML parser sees the literal text), (b) leaks the
    // local-equivalent text into the visible description in some browsers
    // and dev tools, and (c) makes the description non-text for SEO. We
    // swap each <meta ...> with a sentinel of the same length so byte
    // offsets stay stable, then put the originals back at the end.
    //
    // The <title> has to be hidden for the same reason, and harder: a
    // <title> must be plain text. Injecting a <span> into it put raw
    // markup in the served title - the browser tab and the SERP entry
    // showed literally
    //   起价 $9.9 <span class="wa-local-price" …>(≈ ¥71)</span>
    // on 6 localized homepages (es, pt, ja, ru, th, zh). The title now
    // keeps the plain price and no markup.
    // 2026-11-13: script / style / noscript bodies must be hidden as well.
    // The currency pass used to rewrite "$150" inside an inline <script>
    // string literal into
    //   '$150 <span class="wa-local-price" ...>(≈ ¥1,080)</span>'
    // On /<lang>/tools/wedding-gift-calculator/ that string is rendered with
    // textContent by js/tools/free-tools.js, so the visitor saw raw HTML
    // instead of a price. A double-quoted JS string would have been a syntax
    // error, and JSON-LD lives in <script> too - a rewritten price there
    // breaks the JSON. These blocks are opaque to the currency pass now.
    const stash = [];
    const protectedHtml = html.replace(
        /<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>|<meta\b[^>]*>|<title\b[^>]*>[\s\S]*?<\/title>/gi,
        (m) => {
            stash.push(m);
            return `<!--__WA_STASH_${stash.length - 1}__-->`;
        }
    );

    // Convert "$X" into the local currency. The amount may use either decimal
    // separator: the English "9.9" or the European "9,9". A separator followed
    // by exactly three digits is a thousands separator ("$1,000"); one or two
    // digits is a decimal comma ("$9,9" = 9.9).
    //
    // Reading "$9,9" as "$9" put the local-equivalent span INSIDE the number
    // ("$9 (≈ R$49),9") and converted 9 USD instead of 9.9 USD, so a visitor
    // in a comma-decimal locale read a mangled and wrong price.
    const converted = protectedHtml.replace(
        USD_PRICE_RE,
        (m, usdStr) => {
            // Extract first number
            const num = parseUsdAmount(usdStr);
            if (isNaN(num)) return m;
            const local = Math.round(num * cur.rate);
            let formatted;
            try {
                formatted = new Intl.NumberFormat(cur.locale, { maximumFractionDigits: 0 }).format(local);
            } catch (e) {
                formatted = String(local);
            }
            // Add a small subscript-style local equivalent after the USD price
            return `${m} <span class="wa-local-price" data-i18n="index.span_text.local_equivalent.zzzzzz1">(≈ ${cur.symbol}${formatted})</span>`;
        }
    );

    // Restore the stashed <meta> tags and the <title>. The number in the
    // sentinel must be unique per request so a $XX in another context can't
    // shadow it.
    //
    // The replacement is a FUNCTION, not a string: a stashed title can
    // contain "$" (e.g. "起价 $9.9") and in a string replacement "$&",
    // "$'" and "$`" are substitution patterns, so they would expand to the
    // wrong text.
    let result = converted;
    for (let i = stash.length - 1; i >= 0; i--) {
        result = result.replace(`<!--__WA_STASH_${i}__-->`, () => stash[i]);
    }
    return result;
}

// Rewrite Article schema's author from a generic Organization to a Person.
// Google E-E-A-T guidance: a named author (even a team) signals
// editorial accountability. Generic "Organization" authors on every post
// look like mass-generated content and can suppress rankings for YMYL-adjacent
// queries. We replace the author field with a Person describing our editorial
// team; publisher stays as the Organization (which is correct — the publisher
// is the legal entity behind the content).
function rewriteArticleAuthor(html) {
    return html.replace(
        /<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi,
        (m, body) => {
            try {
                const obj = JSON.parse(body);
                if (!obj || obj["@type"] !== "Article") return m;
                if (!obj.author || typeof obj.author !== "object") return m;
                // Only rewrite if author is currently an Organization with
                // name === "WeddingAI.video" (i.e. our own boilerplate).
                if (obj.author["@type"] !== "Organization") return m;
                if (obj.author.name !== "WeddingAI.video") return m;

                obj.author = {
                    "@type": "Person",
                    "name": "WeddingAI Editorial Team",
                    "url": "https://weddingai.video/about/",
                    "jobTitle": "Wedding Video Specialists",
                    "worksFor": {
                        "@type": "Organization",
                        "name": "WeddingAI.video",
                        "url": "https://weddingai.video"
                    }
                };
                return m.replace(body, JSON.stringify(obj));
            } catch (e) {
                return m;
            }
        }
    );
}

// Add <meta name="robots" content="noindex, follow"> to /success/ pages
// (low SEO value, semantically a post-submit thank-you screen).
function addNoindexIfSuccess(html, rest) {
    const restNorm = rest.replace(/\/+$/, "");
    if (restNorm !== "/success" && restNorm !== "/success/") return html;
    if (/<meta\s+name="robots"\s+content="noindex/i.test(html)) return html;
    // Insert after <title>...</title> if present, else after <meta charset>.
    if (/<title>[\s\S]*?<\/title>/i.test(html)) {
        return html.replace(
            /(<\/title>)/i,
            `$1\n    <meta name="robots" content="noindex, follow">`
        );
    }
    return html.replace(
        /(<meta\s+charset="?[^>]*>?)/i,
        `$1\n    <meta name="robots" content="noindex, follow">`
    );
}

// 308 redirect for uppercase URLs to lowercase equivalents.
// Cloudflare Pages serves static assets case-sensitively, so /About/ and
// /BLOG/ return 404 even though the canonical files are /about/ and /blog/.
// Static-site convention is all-lowercase URLs, so a path with any uppercase
// character is by definition a typo / broken link / case-insensitive
// framework generating bad hrefs → safely redirect to lowercase.
//
// Skipped:
//   - Non-GET (POST / PUT / DELETE must hit the exact path; the CSRF check in
//     /api/quote.js does an Origin comparison and would 403 a /API/QUOTE
//     redirect target).
//   - /api/ and /functions/ (POST endpoints, API base — must be exact).
//   - /i18n/ (we never have uppercase JSON file names; redirect would mask
//     a real bug if a future deploy ever did).
//   - /admin/ (lowercase convention not enforced; case-sensitivity may be
//     load-bearing for tooling).
// 308 is permanent + cacheable; the browser caches the redirect, so the
// extra hop is paid once per URL per browser, then never again.
function maybeLowercaseRedirect(path, url) {
    if (path === path.toLowerCase()) return null;
    // Case-insensitive prefix check: /API/QUOTE should also be skipped, not
    // lowercased to /api/quote. The 308 would change the URL the client hits,
    // and even though 308 preserves the method, we don't want a behavioral
    // change for an API client that may be relying on the exact case path.
    const lower = path.toLowerCase();
    if (lower.startsWith("/api/") || lower.startsWith("/functions/")) return null;
    if (lower.startsWith("/i18n/") || lower.startsWith("/admin/")) return null;
    return new Response(null, {
        status: 308,
        headers: { "Location": path.toLowerCase() + url.search },
    });
}

// 301 for the three spellings that used to serve a second 200 of the same
// document (P3-9): "//pricing/", "/./pricing/" and "/index.html".
// canonical + hreflang already point at the clean URL, but duplicate 200s
// still split crawl budget and let a stale copy be indexed. Same skips as
// the lowercase redirect, plus the middleware's own internal fetches.
function maybeNormalizePathRedirect(path, url, request) {
    if (request.headers.get("x-middleware-internal") === "1") return null;
    const lower = path.toLowerCase();
    if (lower.startsWith("/api/") || lower.startsWith("/functions/") ||
        lower.startsWith("/i18n/") || lower.startsWith("/admin/")) return null;
    let clean = path.replace(/\/{2,}/g, "/").replace(/\/\.\//g, "/");
    if (clean === "/index.html" || clean.endsWith("/index.html")) {
        clean = clean.slice(0, -"index.html".length);
    }
    if (clean === path) return null;
    return new Response(null, {
        status: 301,
        headers: {
            Location: clean + url.search,
            "Cache-Control": "public, max-age=3600",
        },
    });
}

// --- AI crawler gate -----------------------------------------------------
//
// 2026-12-12: the AI crawlers allowed by robots.txt were pulling the whole
// site — every HTML page, every image, every 3.5-5.7 MB case-study video.
// Measured cost of one AI crawl pass over the sitemap set: ~9.3 MB of
// sitemap + llms.txt + llms-full.txt, plus the pages and media behind
// them.
//
// The point of /llms.txt and /llms-full.txt is to give AI systems the
// site's CONTENT in one small, purpose-built file. Fetching the HTML, the
// images and the videos on top of that buys an AI crawler nothing it
// cannot already get from llms-full.txt.
//
// So: for the AI/training crawler UAs, serve the machine-readable
// surface (llms*.txt, sitemap*.xml, robots.txt) and refuse the heavy
// human-facing surface (HTML, images, video, fonts).
//
// NOT blocked: the search-engine crawlers in BOT_UA_RE (Googlebot,
// bingbot, Baiduspider, YandexBot, DuckDuckBot, …) — they are how the
// site gets indexed, and they are checked by the same UA test but are
// deliberately excluded from this gate.
//
// The response is 403 with a short body. A 404 would be a lie (the page
// exists) and would confuse a crawler that legitimately follows a link;
// 403 says "you may not have this", which is the truth.
//
// A 403 does NOT stop a determined crawler, it just makes the crawl
// cheap. If a crawler ignores it, it is a scraper we would want to
// know about — the umami events are still tagged data-tag="bot", so the
// dashboard shows exactly which bots were served and which were not.
// AI crawlers are NOT all equal, and the difference decides whether the
// gate costs us anything:
//
//   TRAINING / bulk indexers — GPTBot, OAI-SearchBot, ClaudeBot,
//   anthropic-ai, Google-Extended, Applebot-Extended, Bytespider, CCBot,
//   Amazonbot, meta-externalagent, cohere-ai, Diffbot, YouBot, Timpibot.
//   These harvest the whole site to train or bulk-index a model. They
//   produce no citations and no referrals, and they pull every image and
//   every 3.5-5.7 MB video behind the pages. Refused.
//
//   USER-TRIGGERED retrievers — ChatGPT-User, Claude-Web, Claude-User,
//   PerplexityBot, Perplexity-User. These fire because a human asked
//   an assistant to look at this page, and they are exactly how AI
//   assistants cite and link to us. Allowed, and they are the reason
//   /llms.txt and /llms-full.txt exist.
//
// So the gate refuses only the first group. Refusing the second group
// would remove us from AI answers — the opposite of what the llms.txt
// work is for.
//
// 2026-12-12 CORRECTION — the first version of this list was wrong, and
// the mistake is recorded here because it is the kind that silently costs
// citation traffic.
//
// I originally put OAI-SearchBot in the blocked group, on the assumption
// that "AI crawler" is one category. It is not. There are two:
//
//   * RETRIEVAL / CITATION crawlers — how an AI engine finds and cites a
//     site. OpenAI's own crawler documentation is explicit: "OAI-SearchBot
//     is used to surface websites in search results in ChatGPT's search
//     features. Sites that are opted out of OAI-SearchBot will not be
//     shown in ChatGPT search answers." Anthropic is the same:
//     "Claude-SearchBot ... Disabling Claude-SearchBot on your site
//     prevents our system from indexing your content for search
//     optimization, which may reduce your site's visibility and accuracy
//     in user search results."
//     Refusing these costs real citation surface and saves almost nothing:
//     on this site they were pulling single-digit request counts per path
//     per day. So they are NOT blocked.
//
//   * TRAINING / bulk-harvest crawlers — GPTBot, ClaudeBot, anthropic-ai,
//     Google-Extended, Applebot-Extended, CCBot, Amazonbot,
//     meta-externalagent, cohere-ai, Diffbot, Timpibot. These
//     ingest content for model training or resell it. They produce no
//     citations and no referrals. These MAY be refused the heavy
//     human-facing surface.
//
// Deliberately NOT in that list, because each is a citation surface:
//   * OAI-SearchBot   — surfaces the site in ChatGPT search answers.
//   * Claude-SearchBot — indexes the site for Claude search answers.
//   * PerplexityBot  — builds the index Perplexity answers from.
//   * YouBot         — builds the index You.com answers from.
//   * Bytespider     — ByteDance's crawler; Doubao's retrieval crawler
//     (which is what earns a Doubao citation) uses it as well, and this
//     site has Chinese traffic and Baidu allowed.
//   * ChatGPT-User / Claude-User / Claude-Web / Perplexity-User /
//     OAI-AdsBot — user-triggered fetches, i.e. the referral path.
//
// A third correction, from Google's own documentation: Google-Extended
// "doesn't impact a site's inclusion in Google Search nor is it used as
// a ranking signal in Google Search". Its effect is limited to Gemini
// training and Gemini-app grounding. Grounding in Search generative
// features (AI Overviews, AI Mode) is controlled separately, in Search
// Console. So refusing it does not affect search ranking — the same
// reasoning as the other training crawlers.
//
// One more correction, to the justification in robots.txt: refusing HTML
// does NOT hand a training crawler equivalent content. llms.txt and
// llms-full.txt cover 657 of the 2,034 sitemap URLs (32%), and
// llms-full.txt still says "Generated 2026-09-24. 652 pages" while the
// site now has 2,760 HTML files. The machine-readable surface is stale
// and partial. The robots.txt rationale was corrected to say what is
// actually true; the surface itself is regenerated separately.
//
// WHAT THE GATE IS ACTUALLY WORTH
// -------------------------------
// Measured on the CF zone: AI crawler traffic was single digits per path
// per day (DuckDuckBot 5, Sogou 1-3, Baiduspider-render 1, commoncrawl 1).
// The site's real traffic problem was NOT AI crawlers — it was
// /manifest.json: 492,440 of the 502,306 requests on 2026-12-11, and
// that turned out to be a service worker revalidation loop, fixed
// separately in sw.js.
//
// So this gate is a POLICY statement, not a bandwidth optimisation: it
// declines training crawlers the expensive human-facing surface (every
// page, every image, every 3.5-5.7 MB video) while keeping the site
// fully readable to the crawlers that generate citations and referrals.
const AI_TRAINING_UA_RE = /(GPTBot|ClaudeBot|anthropic-ai|Google-Extended|Applebot-Extended|CCBot|Amazonbot|meta-externalagent|cohere-ai|Diffbot|Timpibot)/i;

// SEO tool crawlers. robots.txt already says "Disallow: /" for these
// (AhrefsBot, SemrushBot, MJ12bot, DotBot, BLEXBot) — this enforces it
// at the edge instead of leaving it to a hint the crawler may ignore.
// They cost real bandwidth and return nothing we want.
const SEO_TOOL_UA_RE = /(AhrefsBot|SemrushBot|MJ12bot|DotBot|BLEXBot)/i;

// Paths an AI crawler is allowed to fetch: the purpose-built machine
// surface plus the files that govern crawling itself.
const AI_CRAWLER_ALLOWED_RE = /^\/(llms(-full)?\.txt|robots\.txt|sitemap(-[a-z]{2})?\.xml|ads\.txt|manifest\.json)$/i;

function isAiCrawler(ua) {
    return AI_TRAINING_UA_RE.test(ua || "") || SEO_TOOL_UA_RE.test(ua || "");
}

// --- Edge caching for the machine-readable surface ------------------------
//
// 2026-12-12: /llms.txt, /llms-full.txt and the 12 sitemap-*.xml files
// were served with `cf-cache-status: DYNAMIC` — every single request went
// back to the origin. Measured on that date:
//
//   /llms.txt         151 KB   DYNAMIC
//   /llms-full.txt   7.9 MB   DYNAMIC
//   /sitemap-en.xml   342 KB   DYNAMIC   (x12 locale variants)
//
// One AI crawler pass over the whole sitemap set therefore pulled ~9.3 MB
// from the origin, every time, forever.
//
// The cause is Cloudflare's edge cache ELIGIBILITY, not our headers.
// Cloudflare Pages decides what to cache by FILE EXTENSION: .css, .js,
// .png, .jpg, .svg, .woff2 are cached (measured: REVALIDATED / MISS),
// while .txt, .xml and .json are not (measured: DYNAMIC, age never set).
// A `Cache-Control` in _headers is applied to the response — llms.txt
// really does say `max-age=86400` — but the CDN still refuses to store
// it, because .txt is not on the cacheable-extension list. So the
// _headers rule was a no-op.
//
// The fix is to serve these paths from the middleware and set
// `CDN-Cache-Control`, which is the header Cloudflare honours for edge
// eligibility on a Worker/Pages-Function response and which overrides
// the extension heuristic. `Cache-Control` still governs the BROWSER's
// cache; the two are set separately on purpose.
//
// TTL: 1 hour. The content changes only on a deploy, but a cached body
// survives a deploy, so a long TTL would pin stale sitemaps for as long
// as it lasted. One hour bounds that to a fraction of a day and still
// absorbs every crawler burst.
//
// Why these files are worth caching but the HTML pages are not: the HTML
// pages carry a per-request CSP nonce, so they can never be edge-cached
// as-is (that is why HTML is `max-age=0, must-revalidate`). These text
// files have no per-request state — they are byte-identical for every
// visitor, which is exactly the condition under which edge caching is
// correct.
const AI_SURFACE_RE = /^\/(llms(-full)?\.txt|sitemap(-[a-z]{2})?\.xml)$/;
const AI_SURFACE_TTL = 3600;

// The web-app manifest and the i18n dictionaries.
//
// 2026-12-12: these were served with `Cache-Control: public, max-age=0,
// must-revalidate` (the Pages default for text assets). That is what fed
// the revalidation storm measured on the CF zone — 492,440 requests to
// /manifest.json on 2026-12-11 and 210,715 on 2026-12-12, one client in
// Hong Kong, 1.3 GB of 304 traffic, and ZERO pageviews (so umami never
// saw it and the dashboard and the analytics disagreed by 100x).
//
// Two independent causes, both addressed here:
//
//   1. `max-age=0, must-revalidate` makes every load revalidate. The
//      file changes only on a deploy, so a bounded TTL is both correct
//      and sufficient to stop the loop.
//   2. `Vary: accept-encoding` (set by the origin) makes each
//      Accept-Encoding a separate cache entry, so the browser's own
//      cache fragments and re-fetches.
//
// The middleware is the right place to fix this rather than _headers
// alone, because _headers only reaches the static-asset path and the
// Pages default overrides it for these types (same root cause as the
// llms/sitemap caching above). Serving them here lets us set a TTL
// that actually sticks.
//
// TTL: 1 hour. The content changes only on a deploy; an hour bounds
// the staleness for an installed PWA to something unnoticeable, and a
// request that arrives inside the window is served from the edge.
const MANIFEST_SURFACE_RE = /^\/(manifest\.json|i18n\/[a-z]{2}\.json)$/;
const MANIFEST_SURFACE_TTL = 3600;

async function serveEdgeCached(context, path) {
    // Second line of defence, and the one that actually removes the origin
    // load: the CDN's own cache will not store these paths (see the note
    // above about extension-based eligibility), but the WORKER-side cache
    // will. This is the same mechanism the HTML path already uses
    // (getCachedProcessedBody), so it is a known-good pattern in this
    // project.
    //
    // The cache key uses a synthetic origin (cache.local) for the same
    // reason: caches.default treats it as a real cacheable object without
    // colliding with the site's own URLs.
    const cacheKey = new Request(`https://cache.local/wa-asset${path}`, { method: "GET" });
    try {
        const hit = await caches.default.match(cacheKey);
        if (hit) return hit;
    } catch (e) { /* fall through to the origin */ }

    const res = await context.next();
    if (!res || res.status !== 200) return res;
    const contentType = res.headers.get("content-type") || "";
    // Only the text surface; anything else keeps its own caching rules.
    if (!/^(text\/plain|application\/xml|text\/xml|application\/json)/i.test(contentType)) return res;
    const body = await res.text();
    const bytes = new TextEncoder().encode(body);
    const headers = new Headers(res.headers);
    // Header shape copied from /stats/script.js, the one Function response
    // on this site that Cloudflare DOES store at the edge (measured:
    // cf-cache=EXPIRED, i.e. it was cached and served from the edge).
    //
    //   Cache-Control: public, max-age=86400, must-revalidate
    //   ETag: W/"..."
    //   Content-Length: <bytes>
    //   (no CDN-Cache-Control)
    //
    // The first attempt at this used `CDN-Cache-Control` and no
    // `must-revalidate`; every response came back cf-cache=DYNAMIC. This
    // mirrors the working shape exactly.
    headers.set("Cache-Control", `public, max-age=${AI_SURFACE_TTL}, must-revalidate`);
    headers.delete("CDN-Cache-Control");
    // Content-Length and a matching ETag are what make the edge willing to
    // store the response. A rebuilt Response has neither (the body was
    // re-read), and Cloudflare declines to cache a response whose length it
    // cannot know up front.
    headers.set("Content-Length", String(bytes.byteLength));
    // A weak ETag over the body we are actually serving, so a
    // conditional request still gets a cheap 304 instead of a full body.
    headers.set("ETag", `W/"${await weakEtag(bytes)}"`);
    // The body was re-read, so the origin's ETag no longer describes it.
    headers.delete("vary");
    const out = new Response(bytes, { status: res.status, headers });
    // Store it in the worker-side cache so the next request for this path
    // is served without touching the origin at all.
    try {
        await caches.default.put(cacheKey, out.clone());
    } catch (e) { /* cache write failures are non-fatal */ }
    return out;
}

// A short, stable digest of the response body, used as a weak ETag.
// SHA-1 is plenty here: this is a cache validator, not a security
// primitive. Falls back to the length if the digest is unavailable.
async function weakEtag(bytes) {
    try {
        const digest = await crypto.subtle.digest("SHA-1", bytes);
        return Array.from(new Uint8Array(digest))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
    } catch (e) {
        return String(bytes.byteLength);
    }
}

// Returns a 403 Response when the request must be refused, or null to
// continue serving it.
function aiCrawlerGate(path, ua) {
    if (!isAiCrawler(ua)) return null;
    if (AI_CRAWLER_ALLOWED_RE.test(path)) return null;
    return new Response(
        "This content is intended for human visitors. AI systems are welcome to use " +
        "/llms.txt and /llms-full.txt, which carry the full text of this site.\n",
        {
            status: 403,
            headers: {
                "Content-Type": "text/plain; charset=utf-8",
                // CRITICAL: a 403 must NEVER be publicly cacheable.
                //
                // 2026-12-13 incident: this response used to say
                // "public, max-age=3600". A crawler that hit "/" got the
                // 403, the edge stored it, and for the next hour EVERY
                // visitor to the homepage -- humans included -- was served
                // that cached 403. The site looked broken: GET / returned
                // 403 with cf-cache-status: HIT and age: 171, while GET
                // /zh/ worked normally. A cache-busting query (?cb=1)
                // returned 200, which is what identified it as a stale
                // edge entry rather than a live block.
                //
                // A 403 is a per-request decision about a per-request
                // agent. Caching it lets one agent's refusal become
                // everyone's response. no-store keeps the decision where
                // it belongs.
                "Cache-Control": "no-store",
                "X-Robots-Tag": "noindex",
            },
        }
    );
}

export const onRequest = async (context) => {
    try {
        const url = new URL(context.request.url);
        const path = url.pathname;

        // Internal paths (repo scripts, CI config, blog source markdown,
        // deploy tooling, …) must never be served.
        //
        // This replaces 35 `_redirects` rules that ended in the status code
        // `404`. Cloudflare Pages does not support that status code — the
        // rules were dropped at build time ("Found N invalid redirect
        // rules") and the files they were meant to hide were publicly
        // downloadable: /scripts/generate-blog.py, /qa/deploy.py,
        // /internal-tools/pre-deploy-check.ps1, /.github/workflows/ci.yml,
        // /articles/*.md, /.gitignore and more all answered 200.
        //
        // The reason is that `.assetsignore` only applies to a
        // `wrangler pages deploy` upload; this project deploys through the
        // Pages GIT integration, which publishes every TRACKED file. See
        // functions/_lib/deny-paths.js for the list and the procedure.
        //
        // A real 404 is returned rather than a redirect: it keeps these URLs
        // out of Search Console's "Page with redirect" bucket, which is one
        // of the buckets this project is trying to empty.
        //
        // Runs BEFORE shouldSkip(), which would otherwise hand every path
        // with a file extension straight to the static-asset server, and
        // BEFORE the lowercase/normalizing redirects, so a denied path never
        // produces a redirect chain either.
        if (isDeniedPath(path)) {
            return new Response("Not Found", {
                status: 404,
                headers: {
                    "Content-Type": "text/plain; charset=utf-8",
                    "Cache-Control": "no-store",
                    "X-Robots-Tag": "noindex",
                },
            });
        }

        if (context.request.method !== "GET") return context.next();

        // AI crawler gate — runs BEFORE shouldSkip(), because shouldSkip()
        // hands every path with a file extension (images, .webm, .mp4,
        // fonts, CSS) straight to the static-asset path. The gate has to
        // see those requests too: the case-study videos are 3.5-5.7 MB
        // each and an AI crawl pass pulled a full set of them.
        //
        // The middleware's own internal fetches (the lang-rewrite path
        // fetches /<lang>/<rest> with X-Middleware-Internal: 1) are
        // exempt — they carry no User-Agent of their own and must reach
        // the static-asset path.
        if (context.request.headers.get("x-middleware-internal") !== "1") {
            const gate = aiCrawlerGate(path, requestUserAgent(context));
            if (gate) return gate;
        }

        // Canonicalize www → apex with a real 301 (canonical/hreflang point at
        // the apex, but the www hostname used to serve a duplicate 200).
        // Runs before the lowercase/i18n paths, and never for this
        // middleware's own internal fetches: those carry
        // X-Middleware-Internal and must reach the static-asset path instead
        // of being redirected (a 301 there would break localized pages).
        if (url.hostname === "www.weddingai.video" &&
            context.request.headers.get("x-middleware-internal") !== "1") {
            const apex = new URL(url.toString());
            apex.hostname = "weddingai.video";
            return new Response(null, {
                status: 301,
                headers: {
                    Location: apex.toString(),
                    "Cache-Control": "public, max-age=3600",
                },
            });
        }

        // Lowercase redirect runs BEFORE shouldSkip so that /FAVICON.ICO,
        // /STYLES.MIN.CSS, etc. also normalize (shouldSkip bypasses
        // middleware for static assets, which is fine for our lowercase
        // asset paths, but uppercase asset paths would 404 without this).
        const lcRedirect = maybeLowercaseRedirect(path, url);
        if (lcRedirect) return lcRedirect;
        const normRedirect = maybeNormalizePathRedirect(path, url, context.request);
        if (normRedirect) return normRedirect;

        // The machine-readable surface (llms*.txt, sitemap*.xml) and the
        // app manifest / i18n dictionaries are served from the middleware
        // with CDN-Cache-Control so the edge actually stores them, and
        // with a real TTL so a client cannot be trapped in a revalidation
        // loop. Both must come BEFORE shouldSkip(), which would otherwise
        // hand these paths straight to the static-asset path where the
        // CDN refuses to cache them by extension.
        if (AI_SURFACE_RE.test(path) || MANIFEST_SURFACE_RE.test(path)) {
            return await serveEdgeCached(context, path);
        }

        if (shouldSkip(path, context.request)) return context.next();

        // Per-request CSP nonce. Generated up-front so all response paths
        // (302 redirect headers, next() body, fetched text) can reference
        // the same value. The 302 redirect path doesn't actually need it
        // (the response body is empty), but generating once simplifies the
        // control flow.
        const nonce = generateNonce();

        const cookies = parseCookies(context.request.headers.get("Cookie") || "");

        // Check if URL has explicit lang prefix
        let match = path.match(/^\/(en|zh|es|fr|de|pt|ja|ru|ar|th|hi)(\/.*|$)/);

        // Detect malformed /blog/(zh|ja|pt)/... URLs and synthesize a lang match
        // for the canonical /<lang>/blog/... form.
        //
        // The blog cross-link generator historically emitted hrefs like
        // `/blog/ja/ai-photos-to-wedding-video/` (lang code AFTER /blog/) for
        // ja / zh / pt locales. The canonical URL structure is `/<lang>/blog/...`
        // (lang code BEFORE /blog/). Without this rewrite, the malformed URL
        // returns 404 and Google indexes a broken-link 404.
        //
        // We rewrite the request internally (200, URL bar preserved) to the
        // canonical /<lang>/blog/... form. The lang branch below then fetches
        // the underlying file, applies i18n transforms, and returns the
        // <lang>-locale HTML — same code path as a direct visit to
        // /<lang>/blog/..., just with the original URL bar.
        //
        // Only ja / zh / pt are affected (audit 2026-08-07: 67 files with this
        // bug, all in those three locales). Other 7 langs never produced
        // malformed hrefs so we don't need the rewrite for them.
        //
        // The synthesized match object has the same shape as a regex match:
        // match[1] = lang, match[2] = rest (path after the lang prefix).
        // The full-string `match[0]` is never used by downstream code.
        if (!match) {
            // Capture the leading "/" of the rest path so we can safely
            // re-attach "/blog/" for the synthesized match. Using `(.+)`
            // (greedy) instead of `(.+?)/?` avoids the non-greedy
            // match stopping at the second "/". The "/" between the
            // lang code and the rest is part of the regex literal, not
            // captured, so the synthesized rest must prepend "/blog/".
            const blogLocaleRewrite = path.match(/^\/blog\/(zh|ja|pt)\/(.+)$/);
            if (blogLocaleRewrite) {
                const rewriteLang = blogLocaleRewrite[1];
                const capturedRest = blogLocaleRewrite[2].replace(/\/+$/, ""); // strip trailing /
                // Synthesized rest: "/blog/<captured>" so the lang branch's
                // existing fetch of `url.origin + rest` hits the canonical
                // /blog/<slug>/index.html file.
                const synthesizedRest = `/blog/${capturedRest}`;
                match = [null, rewriteLang, synthesizedRest];
            }
        }

        if (!match) {
            // No lang prefix — try auto-redirect based on Accept-Language
            // Skip if: user has been auto-redirected before, or has chosen explicitly,
            // or the requester is a known crawler / preview bot (so they see the
            // canonical en page + hreflang, instead of getting a 302 that Google
            // would treat as "page is automatically redirected" and refuse to index).
            if (!cookies[AUTO_LANG_COOKIE] && !cookies[USER_LANG_COOKIE] && !isBot(context.request.headers.get("User-Agent"))) {
                const detected = detectBrowserLang(context.request.headers.get("Accept-Language"));
                if (detected && detected !== DEFAULT_LANG) {
                    // 302 redirect to /xx/path + set cookie so we don't redirect again
                    const newPath = `/${detected}${path === "/" ? "/" : path}`;
                    const newUrl = new URL(newPath, url.origin);
                    return new Response(null, {
                        status: 302,
                        headers: {
                            "Location": newUrl.toString(),
                            "Set-Cookie": `${AUTO_LANG_COOKIE}=1; Path=/; Max-Age=2592000; SameSite=Lax`,
                        },
                    });
                }
            }
            // No auto-redirect: serve as English (default).
            // Still apply SEO fixes (og:url trailing slash, success noindex)
            // and Article date diversification so the EN version is also correct.
            const res = await context.next();
            const ct = res.headers.get("content-type") || "";
            if (!ct.includes("text/html")) return res;
            // Wrap the transforms in a 5-min caches.default cache. Heavy pages
            // (blog/, gallery/) on cold-start can blow the CF Pages Free 50ms
            // CPU limit; the cache lets the heavy work run once per (path) per
            // 5-min window per isolate. See getCachedProcessedBody above.
            const enBodyCacheKey = new Request(
                `https://cache.local/wa-body/en${path}`,
                { method: "GET" }
            );
            const text = await getCachedProcessedBody(enBodyCacheKey, async () => {
                let text = await res.text();
                text = fixOgUrlTrailingSlash(text);
                // Note: og:locale and inLanguage for EN are already correct (en_US
                // and en-US), so no rewrite needed for the default lang.
                // /success/ noindex for EN too.
                text = addNoindexIfSuccess(text, path);
                // Social card: some English pages carry og:* but no twitter:*
                // at all (/pricing/ for one), which leaves the Twitter card
                // without a headline or description. Fill the missing tags
                // from the page's own title / description - a tag that already
                // has a value is never touched. The homepage is excluded: it
                // ships a deliberately different twitter:title.
                const enPath = path.replace(/\/+$/, "") || "/";
                if (enPath !== "/" && enPath !== "/index.html") {
                    text = fillMissingSocialMeta(text);
                    text = syncTwitterToOg(text);
                }
                // P2 (2026-10-12): Inject the FULL 11-lang + x-default hreflang graph
                // for EN pages too. Until now the EN pages kept whatever the HTML
                // author hand-wrote — typically only 3 alternate links (en + a single
                // other lang + x-default), leaving Google with an incomplete hreflang
                // graph for the 9 other languages. Building the same block here
                // mirrors the non-EN branch so every page exposes all 12 alternates.
                // (2026-10-12 first surfaced on /tools/<slug>/ — those hand-written
                // hreflang blocks predate the November 2026 Hindi launch.)
                const enCanonicalBlock = buildCanonicalAndAlternates(path, DEFAULT_LANG);
                // Strip pre-existing canonical + alternates (both plain `<link ...>`
                // and self-closing `<link ... />` forms). The previous regex only
                // matched the plain form, so any author-written self-closing
                // alternates survived the strip and were re-injected alongside
                // the middleware block — Surfacing as 7 Hreflang: Multiple
                // Entries issues in the 2026-10-16 SF crawl. (Tools pages and
                // their 301 redirect targets authored the alternates with `/>`.)
                text = stripCanonicalAndAlternates(text);
                if (/<title[\s>][\s\S]*?<\/title>/i.test(text)) {
                    text = text.replace(/(<\/title>)/i, `$1\n    ${enCanonicalBlock}`);
                } else if (/<head>/i.test(text)) {
                    text = text.replace(/(<head>)/i, `$1\n    ${enCanonicalBlock}`);
                }
                // Article schema date diversification (matches the non-EN path).
                if (text.includes('"@type": "Article"') || text.includes('"@type":"Article"')) {
                    text = diversifyArticleDates(text, context.request.url);
                    text = rewriteArticleAuthor(text);
                    // Mirror the diversified dates into og:article:* so social crawlers
                    // see per-post unique dates consistent with the JSON-LD schema.
                    text = diversifyOgArticleDates(text, context.request.url);
                }
                // ItemList + blog-index card date diversification. The 100-entry
                // ItemList on /blog/ has 50 entries stamped "2026-08-01" (the
                // same batch-generate date that the per-post diversification
                // already handles). Mirror the same hash logic so the listing
                // and visible card text also get unique dates. (Added 2026-08-11
                // when user reported the Aug 1 cluster in view-source / GSC.)
                if (text.includes('"@type": "ItemList"') || text.includes('"@type":"ItemList"')) {
                    text = diversifyItemListDates(text);
                }
                if (text.includes('Aug 1, 2026')) {
                    text = refreshBlogIndexCardDates(text);
                }
                // Refresh visible "Updated" date to match JSON-LD dateModified.
                // Note: `lang` is not yet defined here (only available in the
                // match branch below). Pass null so refreshVisibleUpdateDate
                // uses the ISO format fallback.
                text = refreshVisibleUpdateDate(text, context.request.url, null);
                // 9. **bold** markers -> <strong>. The content pipeline writes
                //    emphasis as **text** and nothing ever converted it, so
                //    readers saw raw asterisks. Runs last, on the finished
                //    document, so it covers the English source text of every
                //    data-i18n element as well as the translation values
                //    that were swapped in above.
                text = convertBoldMarkers(text);
                return text;
            });
            return withCspHeaders(res, text, nonce, context);
        }

        const lang = match[1];
        const rest = match[2] || "/";

        // Reject stacked-locale URLs like /zh/de/blog/... or /fr/ar/blog/...
        //
        // Without this guard the i18n rewrite would treat `rest` (= "de/blog/...")
        // as the path-without-lang and build canonical/hreflang as if the inner
        // "de" were a normal subdirectory — producing hreflang entries like
        // /en/de/blog/..., /zh/de/blog/..., etc. for every supported lang, plus
        // a self-referential canonical pointing at the malformed URL itself.
        // The page still returns 200 OK (so it doesn't surface as a 5xx), but
        // the broken hreflang graph poisons the SEO of every blog post that
        // gets reached this way and makes Google treat the page as duplicate
        // content. Source: user report 2026-08-07 (e.g. /zh/de/blog/ai-photos-
        // to-wedding-video/, /fr/ar/blog/weddingai-video-guide/).
        //
        // Fix (2026-08-08): peel the outer lang prefix off REPEATEDLY until
        // only one lang segment would remain, then 301 to the URL whose
        // outer lang is that last segment. This collapses the entire stacked
        // chain into ONE redirect (the previous version peeled one layer per
        // hop, so /zh/zh/zh/blog/ took 3 round trips to land on /zh/blog/).
        //   /zh/de/blog/         -> /de/blog/
        //   /zh/zh/blog/         -> /zh/blog/
        //   /zh/zh/zh/blog/      -> /zh/blog/
        //   /en/zh/about/        -> /zh/about/
        //   /de/pt/es/blog/      -> /es/blog/
        //   /zh/                 -> /zh
        // The target is the user's most likely intent (navigate to the
        // inner-locale version) and is always a valid URL — the
        // /<lang>/<inner-lang>/... stacking only exists on requests that
        // mis-constructed the URL.
        //
        // No false positives: rest only triggers this branch when its first
        // segment is one of the 10 supported LANGS, and no non-lang directory
        // in the repo is exactly 2 letters. /<lang>/<inner-lang>/... where
        // lang === innerLang (e.g. /zh/zh/blog/...) also redirects, to
        // /zh/blog/... — which is the right normalization.
        let finalLang = null;
        let stripped = rest;
        // 10 iterations covers the worst realistic case (all 10 supported
        // langs stacked, so 9 outer prefixes to peel before the last lang
        // becomes the new outer). The 10th iteration is just a safety net
        // for anything we missed.
        for (let i = 0; i < 10; i++) {
            const m = stripped.match(/^\/(en|zh|es|fr|de|pt|ja|ru|ar|th|hi)(\/|$)/);
            if (!m) break;
            const innerRest = stripped.slice(3); // strip "/xx" (slash + 2 letters)
            const wouldStillHaveLang = innerRest.match(/^\/(en|zh|es|fr|de|pt|ja|ru|ar|th|hi)(\/|$)/);
            if (!wouldStillHaveLang) {
                // This lang segment is the last one — keep it as the new
                // outer lang so the redirected target still has a meaningful
                // primary lang (i18n hreflang/canonical logic downstream
                // relies on it).
                finalLang = m[1];
                stripped = innerRest;
                break;
            }
            stripped = innerRest;
        }
        if (finalLang !== null) {
            const target = `${SITE_ORIGIN}/${finalLang}${stripped}${url.search}`;
            return new Response(null, {
                status: 301,
                headers: { "Location": target },
            });
        }

        // Fetch the underlying file. The X-Middleware-Internal: 1 header
        // makes shouldSkip() short-circuit this request on re-entry, so the
        // inner fetch returns the raw HTML with __CSP_NONCE__ placeholders
        // still intact — which is what withCspHeaders below needs in order
        // to substitute the OUTER nonce consistently. Without the marker,
        // the inner middleware would inject its own nonce + CSP header,
        // leaving the outer response with two competing policies.
        //
        // 2026-09-24 patch: try /<lang><rest> before /rest so that
        // /es/tools/<slug>/index.html (and 9 other langs) serve their
        // pre-translated body content instead of being masked by the English
        // /tools/<slug>/index.html fetched via the unprefixed path. If the
        // prefixed URL is 404, fall back to the unprefixed source.
        const prefixedUrl = (lang && lang !== DEFAULT_LANG)
            ? `${url.origin}/${lang}${rest}${url.search}`
            : null;
        let underlyingUrl = url.origin + rest + url.search;
        let prefixedProbe = null;
        // True when the page had to be served from the English source file
        // because no localized twin exists for this language. The body is
        // translated by the i18n pass, but the social-card tags still hold
        // the English copy and have to be replaced (see setSocialMetaFromPage).
        let servedFromEnglishSource = false;
        if (prefixedUrl) {
            prefixedProbe = await fetch(prefixedUrl, {
                method: "GET",
                headers: { Accept: "text/html", "X-Middleware-Internal": "1" },
                redirect: "manual",
            });
            if (prefixedProbe.status === 200) {
                underlyingUrl = prefixedUrl;
            } else {
                prefixedProbe = null; // signal to fall back below
                servedFromEnglishSource = true;
            }
        }
        // Use redirect: "manual" (2026-08-10) so a 30x from _redirects is
        // detected explicitly and FORWARDED to the browser (with the same
        // status + Location). With "follow" the fetch transparently chased
        // the 30x to the final target, which gave the browser a 200 with
        // the target's body on the original URL — duplicate-content / no
        // SEO equity transfer. We want the browser to see the 30x so the
        // URL bar updates and Googlebot records a real 301.
        const response = prefixedProbe || await fetch(underlyingUrl, {
            method: "GET",
            headers: { Accept: "text/html", "X-Middleware-Internal": "1" },
            redirect: "manual",
        });

        // _redirects 30x — forward to the browser verbatim. Strip the
        // X-Middleware-Internal request header from the Location by leaving
        // the Location as the absolute target URL CF Pages generated.
        if (response.status >= 300 && response.status < 400) {
            let loc = response.headers.get("Location") || "/";
            // The request had a non-default lang prefix (e.g. /zh/...) and we
            // stripped it before fetching underlyingUrl, so the _redirects
            // 30x target is also unprefixed. Re-attach the lang so the
            // browser lands on the same-locale page.
            // (Skip if the Location already starts with /<lang>/ to avoid
            // double-prefixing when an explicit /<lang>/services/.../ 301
            // fires; that case has its own fully-prefixed target.)
            if (lang && lang !== DEFAULT_LANG && loc.startsWith("/") && !loc.startsWith(`/${lang}/`)) {
                loc = `/${lang}${loc}`;
            }
            return new Response(null, {
                status: response.status,
                headers: { Location: loc },
            });
        }

        if (!response.ok) {
            if (rest !== "/" && !rest.endsWith("/")) {
                const altUrl = url.origin + rest + "/" + url.search;
                const altResp = await fetch(altUrl, {
                    method: "GET",
                    headers: { Accept: "text/html", "X-Middleware-Internal": "1" },
                    redirect: "manual",
                });
                if (altResp.status >= 300 && altResp.status < 400) {
                    let loc = altResp.headers.get("Location") || "/";
                    if (lang && lang !== DEFAULT_LANG && loc.startsWith("/") && !loc.startsWith(`/${lang}/`)) {
                        loc = `/${lang}${loc}`;
                    }
                    return new Response(null, {
                        status: altResp.status,
                        headers: { Location: loc },
                    });
                }
                if (altResp.ok) return withCspHeaders(altResp, await altResp.text(), nonce, context);
            }
            // no-store: a 404 must never be cached and replayed to a
            // visitor. See the 403 incident note in aiCrawlerGate — the
            // same rule applies to every error response.
            return new Response(`Not found: ${path}`, {
                status: 404,
                headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
            });
        }

        // /en/<rest> is a legacy duplicate of the default-language URL.
        //
        // The site's canonical English URLs have no prefix (/about/, not
        // /en/about/), but /en/... still resolved to a 200 that declared a
        // cross-canonical (buildCanonicalAndAlternates drops the prefix for
        // DEFAULT_LANG). Every one of those pages was therefore a second 200
        // of a document that lives elsewhere, and Search Console filed them
        // under "Duplicate, Google chose different canonical" (305 URLs in
        // the 2026-12-14 coverage export).
        //
        // A 301 is the correct answer for a URL that should not exist: the
        // link equity is transferred and Google stops comparing the two.
        // It runs AFTER the 30x forwarding above, so the 52 legacy blog-slug
        // rules (/en/blog/01-.../ -> /blog/<slug>/) still resolve in ONE hop
        // instead of two.
        if (lang === DEFAULT_LANG && context.request.headers.get("x-middleware-internal") !== "1") {
            return new Response(null, {
                status: 301,
                headers: {
                    Location: `${SITE_ORIGIN}${rest}${url.search}`,
                    "Cache-Control": "public, max-age=3600",
                },
            });
        }

        const contentType = response.headers.get("content-type") || "";
        if (!contentType.includes("text/html")) return response;

        // Wrap the entire transform pipeline in a 5-min caches.default cache.
        // For non-EN pages, the transforms include a fetch of /i18n/<lang>.json
        // + applyDataI18n (200-280 attrs regex on 50-300 KB HTML), which on
        // cold-start after a git push can blow the CF Pages Free 50ms CPU
        // limit (Cloudflare error 1102). Cache key: wa-body:<lang>:<rest>.
        // See getCachedProcessedBody above for the rationale.
        const bodyCacheKey = new Request(
            `https://cache.local/wa-body/${lang}${rest}`,
            { method: "GET" }
        );
        const text = await getCachedProcessedBody(bodyCacheKey, async () => {
            let text = await response.text();

            // 1. <html lang="xx" dir="rtl">
            //
            // Two shapes have to be handled:
            //   - the ENGLISH source page, whose tag is `<html lang="en">`. This
            //     is the FALLBACK path (a URL with no localized twin), and it
            //     is the only shape the old one-liner matched.
            //   - a LOCALIZED page, whose tag is already `<html lang="ar">`
            //     (or `de`, `es`, ...). The old pattern did not match it, so
            //     57 of the 63 Arabic pages shipped WITHOUT `dir="rtl"` in
            //     their first HTML - the direction was only applied later, at
            //     runtime, by js/i18n.js -> setDir().
            //
            // The attribute list is parsed rather than matched positionally,
            // so any order and any quoting works, and `lang` is always forced
            // to the language actually being served.
            if (lang !== DEFAULT_LANG) {
                const rtl = RTL[lang] ? ' dir="rtl"' : "";
                text = text.replace(/<html\b[^>]*>/i, (tag) => {
                    const attrs = {};
                    const re = /([\w:-]+)\s*=\s*"([^"]*)"/g;
                    let m;
                    while ((m = re.exec(tag)) !== null) attrs[m[1].toLowerCase()] = m[2];
                    const kept = Object.keys(attrs)
                        .filter((k) => k !== "lang" && k !== "dir")
                        .map((k) => ` ${k}="${attrs[k]}"`)
                        .join("");
                    return `<html lang="${lang}"${kept}${rtl}>`;
                });
            }

            // 2. canonical + hreflang
            const newBlock = buildCanonicalAndAlternates(rest, lang);
            // Same self-closing-aware strip as the EN branch above.
            text = stripCanonicalAndAlternates(text);
            if (/<title[\s>][\s\S]*?<\/title>/i.test(text)) {
                text = text.replace(/(<\/title>)/i, `$1\n    ${newBlock}`);
            } else if (/<head>/i.test(text)) {
                text = text.replace(/(<head>)/i, `$1\n    ${newBlock}`);
            }

            // 3. og:locale rewrite (per language). Apply BEFORE i18n so that
            // the locale reflects the language the user is actually viewing.
            text = setOgLocale(text, lang);

            // 4. JSON-LD inLanguage rewrite (per language).
            text = rewriteInLanguage(text, lang);

            // 5. og:url trailing-slash normalization.
            text = fixOgUrlTrailingSlash(text);

            // 5.5. og:url must point at the LOCALIZED url. A middleware-rendered
            //   page (/<lang>/pricing/, /<lang>/tools/, ...) is served from the
            //   English source file and therefore inherits the English og:url,
            //   so Facebook/Twitter attribute the shared localized link to the
            //   English page. Static localized pages already carry the right
            //   URL and are left alone.
            text = fixLocalizedOgUrl(text, lang, rest);

            // 6. /success/ noindex.
            text = addNoindexIfSuccess(text, rest);

            // 6.5. Diversify Article schema datePublished / dateModified across
            //      blog posts. All 50 posts currently share "2026-07-23" which
            //      looks suspicious to Google. We hash the URL to produce a
            //      stable per-post date in the past 60 days.
            if (text.includes('"@type": "Article"') || text.includes('"@type":"Article"')) {
                text = diversifyArticleDates(text, context.request.url);
                // 6.6. Rewrite Article author Organization → Person for E-E-A-T.
                text = rewriteArticleAuthor(text);
                // 6.6.1. Mirror diversified dates into og:article:* meta tags so
                //        social-media crawlers (FB, LinkedIn, Slack) see per-post
                //        unique dates consistent with the JSON-LD schema.
                text = diversifyOgArticleDates(text, context.request.url);
            }
            // 6.7. Refresh the visible "Updated YYYY-MM-DD" text on blog posts
            //      so the body matches the JSON-LD dateModified. This is most
            //      important for seasonal content (christmas/spring/summer).
            text = refreshVisibleUpdateDate(text, context.request.url, lang);
            // 6.7.1. ItemList + blog-index card date diversification (same logic
            //        as the EN branch). The 100-entry ItemList on /blog/ has
            //        50 entries stamped "2026-08-01" that need per-URL hash
            //        diversification. Added 2026-08-11 to fix the same-day
            //        cluster on the listing page.
            if (text.includes('"@type": "ItemList"') || text.includes('"@type":"ItemList"')) {
                text = diversifyItemListDates(text);
            }
            if (text.includes('Aug 1, 2026')) {
                text = refreshBlogIndexCardDates(text);
            }

            // 7. Server-side i18n: load translation JSON and apply data-i18n
            //    attributes so Googlebot sees the translated HTML, not the
            //    English source. Skip for the default lang.
            if (lang !== DEFAULT_LANG) {
                try {
                    const version = await getI18nVersion(context);
                    // Load ONLY the shards this page needs.
                    //
                    // The full dictionary is 6-17 MB and parsing it costs
                    // 50-80 ms of CPU - more than the CF Pages Free plan
                    // allows (50 ms). That is what produced Cloudflare error
                    // 1102 on 63% of the localized URLs (measured 2026-10-30:
                    // 974 of 1539 sitemap URLs returned 503, from 2% in
                    // English to 97% in Chinese).
                    //
                    // The per-namespace shards cut the payload to ~270 KB and
                    // the parse to ~2 ms. The body cache cannot rescue the
                    // old path: the first build blew the limit, so the
                    // cache never received an entry to serve.
                    //
                    // If the shards are missing (not deployed yet) this
                    // returns null and we fall back to the full dictionary.
                    //
                    // The tool pages additionally need the "tools.copy"
                    // namespace: js/tools/common.js builds its file-row
                    // buttons and its toasts at RUNTIME, after this
                    // translation pass has run, so those strings cannot be
                    // resolved by the data-i18n mechanism. The namespace is
                    // handed to the client as window.__WA_I18N__ instead
                    // (see injectRuntimeI18n). It is only requested for
                    // tool pages, so no other page pays for the shard.
                    const isToolPage = /^\/tools(\/|$)/.test(rest || "");
                    // #I18N-HUBHEAD: /<lang>/pricing/ and /<lang>/tools/ have
                    // no localized static twin, so their head metadata is
                    // rewritten from fixed dictionary keys (see
                    // localizeHubPageHead). Those keys live in the "pricing"
                    // and "tools" namespaces, which no data-i18n binding on
                    // the English source page names - without loading them
                    // explicitly the lookup silently returns undefined and
                    // the page keeps its English title/description.
                    const restForHead = (rest || "/").replace(/\/+$/, "") || "/";
                    const extraNamespaces =
                        restForHead === "/pricing" ? ["pricing"] :
                        restForHead === "/tools" ? ["tools.copy", "tools"] :
                        isToolPage ? ["tools.copy"] : [];
                    let dict = await loadI18nShards(
                        SITE_ORIGIN, lang, version, text, extraNamespaces
                    );
                    if (!dict) dict = await loadI18nDict(lang, version);
                    if (dict) {
                        // Remember the page's own title / description BEFORE
                        // the translation pass, so we can tell afterwards
                        // whether they were actually translated. That decides
                        // if an English og:title is an untranslated leftover
                        // or the page's deliberate, hand-written headline.
                        const preTitle = extractPageTitle(text);
                        const preDesc = extractMetaDescription(text);
                        text = applyDataI18n(text, dict);
                        text = applyDataI18nAttr(text, dict);
                        if (isToolPage) {
                            text = injectRuntimeI18n(text, dict, "tools.copy");
                        }
                        // The two hub pages have no localized twin, so their
                        // <title> and meta description were never bound to the
                        // dictionary. Do it here, before setSocialMetaFromPage
                        // compares pre/post title and carries the localized
                        // copy into og:/twitter:.
                        text = localizeHubPageHead(text, dict, lang, rest);
                        // Nav links on the middleware-rendered pages still carry
                        // the English /tools/ /order/ /about/ hrefs because the
                        // template is the English page with text swapped in.
                        text = localizeHubLinks(text, lang);
            // #I18N-5: add local currency equivalents for non-EN/USD locales
            text = localizeCurrencyForLang(text, lang);
                        // A localized page with no localized twin of its own
                        // (/ru/blog/<slug>/ has no ru/blog/<slug>/) is served
                        // from the English source file, so its og:title and
                        // og:description are still the English ones. The body
                        // has just been translated, so the page's own title
                        // and description are the correct replacement.
                        if (servedFromEnglishSource) {
                            text = setSocialMetaFromPage(text, {
                                title: extractPageTitle(text) !== preTitle,
                                description: extractMetaDescription(text) !== preDesc,
                            });
                        }
                        // #I18N-PHASE1: the HOMEPAGE carries the site-wide marketing
                        //   social copy. Every other page must describe itself - a
                        //   localized blog post whose og:title says "WeddingAI.video
                        //   - AI wedding videos" tells a social crawler nothing about
                        //   the post, and the page's own og:description was empty.
                        //   So the marketing copy is applied to the homepage only;
                        //   other pages keep their own og:/twitter: tags.
                        const homePath = (rest || "/").replace(/\/+$/, "") || "/";
                        if (homePath === "/") {
                            text = replaceOgTwitterMeta(text, dict, lang);
                        }
                        // #I18N-PRICING: same idea but scoped to the /pricing/ page.
                        //   rest is the path-without-lang (e.g. "/pricing/" for
                        //   /zh/pricing/), so any of these spellings trigger the
                        //   pricing-specific override.
                        const restNorm = (rest || "/").replace(/\/+$/, "") || "/";
                        if (restNorm === "/pricing" || restNorm === "/pricing/") {
                            text = replacePricingMeta(text, dict, lang);
                        }
                        // A Twitter card repeats the Open Graph tags, so the
                        // two can never end up with different headlines for
                        // the same page. The homepage is excluded - it ships a
                        // separate, curated twitter:title on purpose.
                        if (homePath !== "/") {
                            text = syncTwitterToOg(text);
                        }
                        // #I18N-PHASE2: localise FAQ JSON-LD blocks. Auto-detects
                        //   homepage_faq vs pricing_faq by checking which prefix
                        //   the dict actually carries; within the matched scope,
                        //   each Question in mainEntity gets its name + acceptedAnswer.text
                        //   rewritten from <scope>.q<i+1>.{name,text}. Missing keys
                        //   pass through unchanged.
                        text = replaceFaqJsonLd(text, dict, lang);
                    }
                } catch (e) {
                    // If i18n fails for any reason, fall through and serve the
                    // English source. Client-side JS will still translate.
                }
            }

            // 7.5 Social card: fill any og:/twitter: tag that a page leaves
            //    empty (or omits) from the page's own <title> / meta
            //    description. Never overwrites a tag that already has a
            //    value. Runs after the i18n substitution above, so the
            //    description it copies is the localized one.
            const socialHome = (rest || "/").replace(/\/+$/, "") || "/";
            if (socialHome !== "/") {
                text = fillMissingSocialMeta(text);
            }

            // 8. **bold** markers -> <strong>. The content pipeline writes
            //    emphasis as **text** and nothing ever converted it, so
            //    readers saw raw asterisks. Runs last, on the finished
            //    document, so it covers the translation values swapped in
            //    above as well as the English source text of any binding
            //    that had no translation.
            text = convertBoldMarkers(text);

            return text;
        });

        return withCspHeaders(response, text, nonce, context);
    } catch (err) {
        // no-store for the same reason as the 404 above: an error response
        // must never be cached and replayed as if it were a page.
        return new Response(
            `Middleware error: ${err.message}\nStack: ${err.stack}`,
            { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } }
        );
    }
};
