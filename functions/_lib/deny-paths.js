/* =============================================
   WeddingAI.video — internal path deny list

   WHY THIS EXISTS
   ---------------
   The site used to hide internal files with 35 `_redirects` rules that ended
   in the status code `404`:

       /AGENTS.md    /404    404
       /scripts/*    /404    404

   Cloudflare Pages does NOT support the 404 status code in `_redirects`
   (it accepts 200 / 301 / 302 / 303 / 307 / 308 only). `wrangler pages dev`
   reports them as "Found N invalid redirect rules" and the Pages edge drops
   them at build time — so every one of those rules was DEAD in production:

       https://weddingai.video/indexnow-key.txt  -> 200   (rule said 404)
       https://weddingai.video/.gitignore        -> 200   (rule said 404)

   Measured on the live site (2026-12-14), the following internal files were
   publicly downloadable because nothing ever enforced the rules:

       /scripts/generate-blog.py                 -> 200
       /scripts/verify-i18n-shards.py            -> 200
       /qa/deploy.py                             -> 200
       /internal-tools/pre-deploy-check.ps1      -> 200
       /.github/workflows/ci.yml                 -> 200
       /tools/add_clarity.py                     -> 200
       /articles/01-restore-old-wedding-videos.md-> 200   (blog source markdown)
       /.gitignore  /.assetsignore  /.gitattributes  /.deploy_marker.txt -> 200

   Root cause of THAT leak: `.assetsignore` only applies to a `wrangler pages
   deploy` upload. This project deploys through the Cloudflare Pages GIT
   integration (DEPLOY.md), which publishes every TRACKED file in the repo
   regardless of `.assetsignore`.

   So the hide-internal-paths intent is implemented here, in the Pages
   Function, where it actually runs: a request for a denied path gets a real
   404 response. That is strictly better than a redirect — it keeps the URLs
   out of Search Console's "Page with redirect" bucket, which is one of the
   buckets this project is currently trying to empty.

   HOW TO ADD A PATH
   -----------------
   1. Add it to the right list below.
   2. Add the matching `Disallow:` line to /robots.txt.
   3. `scripts/check-seo-integrity.py` fails the deploy if a tracked file is
      neither public nor covered by this list — so a new internal file
      cannot leak silently again.
   ============================================= */

/* Exact paths. Compared case-insensitively against the request path. */
export const DENY_EXACT = [
    // Internal documentation / operating notes (never public).
    "/AGENTS.md",
    "/CHANGELOG.md",
    "/README.md",
    "/DEPLOY.md",
    "/RESEND_SETUP.md",
    "/TESTING-PLAN.md",
    // Legacy GSC verification template — deleted from the repo in 2026-07,
    // kept here so the `/*.html -> /:splat/ 308` rule cannot turn it into a
    // redirect chain into a 404.
    "/google-site-verification.html",
    // Cloudflare Pages control files. The edge never serves them as assets,
    // but a manual upload or a future Pages change must not start doing so.
    "/_redirects",
    "/_headers",
    "/_headers.bak",
    "/_routes.json",
    "/llms-full.fingerprints.json",
    // Repository metadata — publishes the deploy's ignore rules and the
    // line-ending policy. Harmless alone, but it maps the whole layout.
    "/.gitignore",
    "/.assetsignore",
    "/.gitattributes",
    "/.deploy_marker.txt",
    // IndexNow: `indexnow-key.txt` is the LOCAL source of the key.
    // The PUBLIC verification file is named after the key itself
    // (/5067b1e4382cb39d55b68727db7c4011.txt) and must stay reachable —
    // scripts/submit-indexnow.ps1 GETs it to prove site ownership.
    "/indexnow-key.txt",
    // Netlify leftovers.
    "/netlify.toml",
    // Local token caches. Both are gitignored, so the GIT integration never
    // publishes them; they are listed because a `wrangler pages deploy .`
    // upload would.
    "/.cf-tokens.txt",
    "/Custom Token key.txt",
];

/* Directory trees. A request matches when the path equals the entry or
   starts with "<entry>/". */
export const DENY_PREFIX = [
    "/admin",
    "/articles",      // blog source markdown — the published copy is /blog/<slug>/
    "/functions",     // the Pages Function source itself (CF never publishes it)
    "/internal-admin",
    "/internal-docs",
    "/internal-tools",
    "/private",
    "/qa",
    "/research",
    "/scripts",
    "/tests",
    "/tmp",
    "/.github",
    "/.tmp",
    "/__pycache__",
];

/* File extensions that never belong to the public site. The public surface
   is .html / .css / .js / .json / .xml / .txt / .png / .jpg / .webp / .avif
   / .svg / .ico / .mp4 / .webm / .woff2 / .vtt — none of these are listed.

   NOTE: `.vtt` (the video captions under /captions/) IS public, the
   gallery player loads it as a <track>. Do not add it here. */
export const DENY_EXTENSIONS = [
    ".md",
    ".py",
    ".pyc",
    ".ps1",
    ".psm1",
    ".psd1",
    ".cjs",
    ".mjs",
    ".yml",
    ".yaml",
    ".sh",
    ".bash",
    ".bat",
    ".cmd",
    ".ini",
    ".cfg",
    ".conf",
    ".toml",
    ".log",
    ".bak",
    ".key",
    ".pem",
];

const DENY_EXACT_SET = new Set(DENY_EXACT.map((p) => p.toLowerCase()));
const DENY_PREFIX_LOWER = DENY_PREFIX.map((p) => p.toLowerCase());

/**
 * True when the request path must never be served.
 *
 * @param {string} path  request pathname (e.g. "/scripts/generate-blog.py")
 * @returns {boolean}
 */
export function isDeniedPath(path) {
    if (!path) return false;
    const lower = path.toLowerCase();

    if (DENY_EXACT_SET.has(lower)) return true;

    for (let i = 0; i < DENY_PREFIX_LOWER.length; i++) {
        const prefix = DENY_PREFIX_LOWER[i];
        if (lower === prefix || lower.startsWith(prefix + "/")) return true;
    }

    for (let i = 0; i < DENY_EXTENSIONS.length; i++) {
        if (lower.endsWith(DENY_EXTENSIONS[i])) return true;
    }

    return false;
}
