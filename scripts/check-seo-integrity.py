#!/usr/bin/env python
"""
SEO link + review-schema integrity gate (added 2026-12-14).

Three checks, all of which map to a bucket in the Search Console coverage /
review-snippet reports. Each one was invisible to the gate before, and each
one was found by a GSC export rather than by a deploy check:

  1. SITEMAP SHAPE
     A malformed URL in a sitemap is not a broken link, so nothing caught it.
     253 URLs were shipped as "https://weddingai.video//de/gallery/..." -- the
     builder glued a "/" between the host and the language segment. Google read
     each as its own URL, every one of them 301s to the clean form, and they
     landed in "Page with redirect" / "Discovered - currently not indexed".
     Rules:
       - no "//" after the host
       - a language sitemap must not list a URL without its language prefix
       - no duplicate <loc> inside one sitemap
       - every <loc> must resolve (file present, or an English twin the
         middleware can serve)

  2. INTERNAL LINKS
     An <a href> that 404s is a crawl hole. The gate's old
     internal-tools/check-bad-links.ps1 only LISTS the links, it never checks
     whether the target exists, so 77 dead targets survived across 82 pages
     and all 11 dictionaries. Rules:
       - every internal href in a deployed HTML page must resolve
       - every href inside an i18n dictionary value must resolve
         (those values are injected into the page at runtime)

  3. REVIEW SCHEMA
     Google validates Review / AggregateRating markup strictly, and every
     error it finds lands in the "Review snippets" report:
       - AggregateRating needs ratingValue + ratingCount + reviewCount
         and (unless nested) itemReviewed
       - Review needs author + reviewRating.ratingValue
       - itemReviewed must be a type Google supports for reviews. "Service"
         is NOT one -- that produced "Invalid object type for field
         itemReviewed" on every gallery page.

  4. INTERNAL FILE EXPOSURE
     The site deploys through the Cloudflare Pages GIT integration, which
     publishes every TRACKED file and ignores .assetsignore. The 35
     `_redirects` rules that were supposed to hide internal files used the
     status code `404`, which Cloudflare Pages does not support -- they were
     dropped at build time, and /scripts/generate-blog.py, /qa/deploy.py,
     /internal-tools/pre-deploy-check.ps1, /.github/workflows/ci.yml,
     /articles/*.md and /.gitignore all answered 200. The hide list now
     lives in functions/_lib/deny-paths.js. Rules:
       - every tracked file must be denied by the deny list, or live in a
         public directory / be a known public root file
       - the paths that leaked must stay denied
       - the paths that must stay public (IndexNow key file, robots.txt,
         sitemap*.xml, i18n/*.json, captions/*.vtt) must NOT be denied

  5. REDIRECT STATUS CODES
     Cloudflare Pages accepts only 200 / 301 / 302 / 303 / 307 / 308 in
     _redirects. Anything else is reported as "Found N invalid redirect
     rules" and silently dropped at build time. A 404 rule therefore looks
     correct in the file and does nothing in production.

Usage:  python scripts/check-seo-integrity.py [--quiet]
Exit code 0 = clean, 1 = at least one problem.
"""
import json
import os
import re
import sys
import glob
import html as html_mod
import subprocess

ROOT = os.environ.get("WEDDINGAI_ROOT") or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LANGS = ["en", "zh", "es", "fr", "de", "pt", "ja", "ru", "ar", "th", "hi"]
NON_EN = [l for l in LANGS if l != "en"]

# directories that are not deployed (mirrors .assetsignore)
SKIP_DIRS = {".git", "node_modules", ".tmp", ".workbuddy", ".en-backup", "__pycache__",
              ".wrangler", "qa", "tmp", "private", "scripts", "internal-tools", "tests",
              ".github", "dist", "build"}

ASSET_EXT = (".css", ".js", ".jpg", ".jpeg", ".png", ".webp", ".svg", ".gif", ".mp4",
             ".txt", ".json", ".xml", ".ico", ".woff2", ".woff", ".pdf", ".webm", ".avif", ".mp3")

HREF_RE = re.compile(r'(?:href|src)\s*=\s*["\']([^"\']+)["\']', re.I)

# Attribute order MUST NOT matter. The middleware's injectScriptNonce() adds
# `nonce="..."` BEFORE the type attribute, so a rendered page carries
#     <script nonce="..." type="application/ld+json">
# and a regex that insists on `type=` coming first silently matches NOTHING.
# The same applies to the social-card meta tags.
JSONLD_RE = re.compile(
    r'<script[^>]*\btype\s*=\s*["\']application/ld\+json["\'][^>]*>(.*?)</script>',
    re.S)
OG_IMAGE_RE = re.compile(
    r'<meta\b[^>]*\b(?:property|name)\s*=\s*["\'](?:og:image|twitter:image)["\'][^>]*'
    r'\bcontent\s*=\s*["\']([^"\']+)["\']', re.I)

# schema.org types Google accepts for reviews (developers.google.com/search/docs/
# appearance/structured-data/review-snippet). "Service" is deliberately absent.
REVIEW_SUPPORTED = {
    "Book", "Course", "CourseList", "Event", "LocalBusiness", "Movie", "Product",
    "ProductGroup", "Recipe", "SoftwareApplication", "WebApplication",
    "CreativeWorkSeason", "CreativeWorkSeries", "Episode", "Game", "MediaObject",
    "MusicPlaylist", "MusicRecording", "Organization",
}

# ------------------------------------------------- 4. internal file exposure
# Top-level directories that ARE part of the public site. A tracked file
# inside one of these is published on purpose.
PUBLIC_DIRS = {
    "about", "ai-wedding-video-generator", "ar", "blog", "captions", "checkout",
    "de", "es",
    "fonts", "fr", "gallery", "guides", "hi", "i18n", "images", "ja", "js",
    "order", "planning-tools", "pricing", "privacy", "pt", "resources", "ru",
    "search", "services", "styles", "success", "terms", "th", "tools", "zh",
    ".well-known",
}

# Root-level files that ARE published on purpose.
PUBLIC_ROOT_EXACT = {
    "index.html", "404.html", "offline.html",
    "robots.txt", "ads.txt", "llms.txt", "llms-full.txt", "manifest.json", "sw.js",
    "styles.css", "styles.min.css",
    "favicon.ico", "favicon.svg", "apple-touch-icon.png",
    "icon-192.png", "icon-192.webp", "icon-512.png", "icon-512.webp",
    "icon-512-maskable.png",
}

PUBLIC_ROOT_PATTERNS = [
    re.compile(r"^sitemap(-[a-z]{2})?(-video)?\.xml$"),
    # IndexNow public verification file: named after the key, content == key.
    re.compile(r"^[0-9a-f]{32}\.txt$"),
    re.compile(r"^icon-[0-9a-z-]+\.(png|webp)$"),
]

# Paths that leaked to the public edge before the deny list existed. They must
# stay denied -- a regression here is a source-code disclosure.
MUST_BE_DENIED = [
    "/AGENTS.md", "/README.md", "/CHANGELOG.md", "/DEPLOY.md",
    "/.gitignore", "/.assetsignore", "/.gitattributes", "/.deploy_marker.txt",
    "/indexnow-key.txt",
    "/scripts/generate-blog.py", "/scripts/verify-i18n-shards.py",
    "/qa/deploy.py",
    "/internal-tools/pre-deploy-check.ps1",
    "/.github/workflows/ci.yml",
    "/tools/add_clarity.py",
    "/articles/01-restore-old-wedding-videos.md",
    "/tests/middleware-i18n-check.cjs",
    "/admin/leads/",
    "/google-site-verification.html",
]

# Paths that MUST stay reachable. Denying any of these breaks a live feature:
# the IndexNow key file is how Bing proves site ownership, captions/*.vtt are
# the gallery video tracks, i18n/*.json are the client dictionaries.
MUST_BE_PUBLIC = [
    "/5067b1e4382cb39d55b68727db7c4011.txt",
    "/robots.txt", "/ads.txt", "/llms.txt", "/llms-full.txt",
    "/sitemap.xml", "/sitemap-video.xml", "/manifest.json",
    "/.well-known/security.txt",
    "/i18n/en.json",
    "/captions/case-1.vtt",
    "/index.html", "/404.html",
]

# Cloudflare Pages accepts only these status codes in _redirects.
CF_REDIRECT_STATUS = {"200", "301", "302", "303", "307", "308"}

# Cloudflare Pages applies at most 100 rules AFTER the first dynamic rule.
# miniflare's parser (wrangler/node_modules/miniflare/dist/src/index.js):
#
#     if (canCreateStaticRule && !from.match(SPLAT) && !from.match(PLACEHOLDER)) {
#         staticRules += 1;                       // limit 2000, over-limit = skip line
#     } else {
#         dynamicRules += 1;
#         canCreateStaticRule = false;            // <-- from here EVERY rule is dynamic
#         if (dynamicRules > maxDynamicRules) {  // limit 100
#             invalid.push({ message: "Maximum number of dynamic rules supported is 100.
#                                     Skipping remaining N lines of file." });
#             break;                              // <-- the rest of the file is DROPPED
#         }
#     }
#
# The counter is incremented BEFORE the status code is validated, so a rule
# with an illegal status still burns a slot.
#
# The first dynamic rule used to be "/*.html" in the middle of the file, so
# 126 of the 857 rules were silently dropped by the edge: every /<lang>/...
# 301 variant, the *.md 301s and the i18n 200-rewrite globs. Measured then:
# 19 probed redirects, 2 answered, 17 answered 404.
#
# 2026-12-14: the dead i18n globs were deleted and "/*.html" was moved to the
# very end of the file, so it is the ONLY dynamic rule and EVERY rule is
# applied. The gate now holds that invariant: if any rule is dropped again,
# the deploy fails.
#
# A dynamic rule must therefore always be the LAST rule in the file. When
# one is added, move "/*.html" back to the end in the same edit.
problems = []


def fail(section, message):
    problems.append((section, message))


def is_file(rel):
    return os.path.exists(os.path.join(ROOT, rel.strip("/")))


def page_exists(rel):
    p = rel.strip("/")
    if p == "":
        return is_file("index.html")
    if p.endswith(".html"):
        return is_file(p)
    return os.path.isdir(os.path.join(ROOT, p)) and is_file(p.rstrip("/") + "/index.html")


def resolvable(target):
    """True when the target answers 200 in production.

    A localized path resolves when the localized file exists OR when the
    English twin exists (the middleware serves the English source under a
    localized URL). Cloudflare injects its own /cdn-cgi/ assets.
    """
    p = target.split("#")[0].split("?")[0].strip("/")
    if p == "":
        return True
    if p.startswith("cdn-cgi/"):
        return True
    if p.lower().endswith(ASSET_EXT):
        return is_file(p)
    if page_exists(p):
        return True
    parts = p.split("/")
    if parts and parts[0] in LANGS and parts[0] != "en":
        rest = "/".join(parts[1:])
        if rest == "" or page_exists(rest):
            return True
    return False


def deployed_html_files():
    out = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            if not fn.endswith(".html"):
                continue
            if fn.startswith(".tmp_") or fn.endswith(".bak"):
                continue
            full = os.path.join(dirpath, fn)
            out.append((os.path.relpath(full, ROOT).replace("\\", "/"), full))
    return out


# ---------------------------------------------------------------- 1. sitemaps
def check_sitemaps():
    section = "sitemap"
    total = 0
    for path in sorted(glob.glob(os.path.join(ROOT, "sitemap*.xml"))):
        name = os.path.basename(path)
        text = open(path, encoding="utf-8").read()
        lang = name[len("sitemap-"):-len(".xml")] if name.startswith("sitemap-") else None
        locs = re.findall(r"<loc>\s*([^<]+?)\s*</loc>", text)
        total += len(locs)
        seen = set()
        for loc in locs:
            if loc in seen:
                fail(section, "%s: duplicate <loc> %s" % (name, loc))
            seen.add(loc)
            if "video//" in loc or re.search(r"weddingai\.video//", loc):
                fail(section, "%s: double slash in %s" % (name, loc))
            if not loc.startswith("https://weddingai.video/"):
                fail(section, "%s: foreign host in %s" % (name, loc))
            if not resolvable(loc.replace("https://weddingai.video", "")):
                fail(section, "%s: <loc> does not resolve -> %s" % (name, loc))
            if lang in NON_EN:
                path_part = loc.replace("https://weddingai.video", "")
                if re.match(r"^/(tools|guides|blog|services|order|pricing|about|gallery)/", path_part):
                    fail(section, "%s: language sitemap lists an English path -> %s" % (name, loc))
        # XML must parse
        try:
            import xml.etree.ElementTree as ET
            ET.parse(path)
        except Exception as exc:
            fail(section, "%s: XML parse error: %s" % (name, exc))
    return total


# ------------------------------------------------------------ 2. internal links
def check_internal_links():
    section = "links"
    files = deployed_html_files()
    broken = {}
    for rel, full in files:
        text = open(full, encoding="utf-8", errors="ignore").read()
        for href in set(HREF_RE.findall(text)):
            if not href.startswith("/"):
                continue
            if not resolvable(href):
                broken.setdefault(href, set()).add(rel)

    dict_broken = {}
    for path in sorted(glob.glob(os.path.join(ROOT, "i18n", "*.json"))):
        if ".manifest." in path or path.endswith(".bak"):
            continue
        lang = os.path.basename(path)[:-5]
        try:
            data = json.load(open(path, encoding="utf-8"))
        except Exception as exc:
            fail(section, "i18n/%s.json: invalid JSON: %s" % (lang, exc))
            continue
        for key, value in data.items():
            if not isinstance(value, str) or "href=" not in value:
                continue
            for href in set(HREF_RE.findall(value)):
                if not href.startswith("/"):
                    continue
                if not resolvable(href):
                    dict_broken.setdefault(href, set()).add("i18n/%s.json" % lang)

    for href, srcs in sorted(broken.items()):
        fail(section, "dead internal link %s (in %d page(s), e.g. %s)"
             % (href, len(srcs), sorted(srcs)[0]))
    for href, srcs in sorted(dict_broken.items()):
        fail(section, "dead link in a dictionary value %s (in %s)" % (href, ", ".join(sorted(srcs))))
    return len(files), len(broken), len(dict_broken)


# ------------------------------------------------------------ 3. review schema
def check_social_cards():
    """og:image / twitter:image must point at a file that exists.

    A dead social-card image is not a crawl error, so nothing else catches it:
    the page still returns 200 and the link is simply ignored. Found in the
    2026-12-14 pass - 11 pages (one post in all 11 languages) declared
    images/blog/hero/19-wedding-dress-code-guide.jpg, which is not on disk.
    """
    section = "social-card"
    count = 0
    for rel, full in deployed_html_files():
        text = open(full, encoding="utf-8", errors="ignore").read()
        for url in set(OG_IMAGE_RE.findall(text)):
            if url.startswith("https://weddingai.video/"):
                path = url.replace("https://weddingai.video/", "")
            elif url.startswith("/"):
                path = url.lstrip("/")
            else:
                continue
            count += 1
            if not is_file(path):
                fail(section, "%s: social-card image does not exist -> %s" % (rel, url))
    # A checker that reports "0 found" must be re-proven before its zero is
    # believed: a regex that silently matches nothing looks exactly like
    # "nothing is wrong". (Same rule as the FAQPage DETAILS_RE trap.)
    if count == 0:
        fail(section, "no social-card image was parsed at all - OG_IMAGE_RE "
                      "matches nothing and this check is blind")
    return count


def check_review_schema():
    section = "schema"
    blocks = 0
    for rel, full in deployed_html_files():
        text = open(full, encoding="utf-8", errors="ignore").read()
        for raw in JSONLD_RE.findall(text):
            try:
                node = json.loads(raw.strip())
            except Exception as exc:
                fail(section, "%s: JSON-LD parse error: %s" % (rel, exc))
                continue
            blocks += 1
            stack = [node]
            while stack:
                cur = stack.pop()
                if isinstance(cur, dict):
                    kind = cur.get("@type")
                    if kind == "AggregateRating":
                        value = cur.get("ratingValue")
                        if value is None or (isinstance(value, str) and not value.strip()):
                            fail(section, "%s: AggregateRating has an empty ratingValue" % rel)
                        for field in ("ratingCount", "reviewCount"):
                            if cur.get(field) in (None, ""):
                                fail(section, "%s: AggregateRating is missing %s" % (rel, field))
                        item = cur.get("itemReviewed")
                        if item is None:
                            fail(section, "%s: AggregateRating is missing itemReviewed" % rel)
                        elif isinstance(item, dict) and item.get("@type") not in REVIEW_SUPPORTED:
                            fail(section, "%s: AggregateRating itemReviewed type %s is not review-supported"
                                 % (rel, item.get("@type")))
                    if kind == "Review":
                        item = cur.get("itemReviewed")
                        if item is None:
                            fail(section, "%s: Review is missing itemReviewed" % rel)
                        elif isinstance(item, dict) and item.get("@type") not in REVIEW_SUPPORTED:
                            fail(section, "%s: Review itemReviewed type %s is not review-supported"
                                 % (rel, item.get("@type")))
                        rating = cur.get("reviewRating")
                        if not isinstance(rating, dict) or rating.get("ratingValue") in (None, ""):
                            fail(section, "%s: Review is missing reviewRating.ratingValue" % rel)
                        if not cur.get("author"):
                            fail(section, "%s: Review is missing author" % rel)
                    for value in cur.values():
                        stack.append(value)
                elif isinstance(cur, list):
                    stack.extend(cur)
    # Same rule as the social-card check: a regex that matches nothing must
    # not be able to report a clean result.
    if blocks == 0:
        fail(section, "no JSON-LD block was parsed at all - JSONLD_RE matches "
                      "nothing and this check is blind")
    return blocks


# --------------------------------------------------- 4. internal file exposure
def parse_deny_list():
    """Read the deny list out of functions/_lib/deny-paths.js.

    The JS module is the single source of truth: the Pages Function uses it at
    runtime and this gate reads the same file, so the two cannot drift apart.
    """
    path = os.path.join(ROOT, "functions", "_lib", "deny-paths.js")
    if not os.path.exists(path):
        fail("exposure", "functions/_lib/deny-paths.js is missing")
        return set(), [], []
    text = open(path, encoding="utf-8").read()

    def extract(name):
        m = re.search(r"export const %s\s*=\s*\[(.*?)\]" % name, text, re.S)
        if not m:
            fail("exposure", "functions/_lib/deny-paths.js: %s not found" % name)
            return []
        return re.findall(r'"([^"]+)"', m.group(1))

    exact = extract("DENY_EXACT")
    prefix = extract("DENY_PREFIX")
    exts = extract("DENY_EXTENSIONS")
    return ({p.lower() for p in exact},
            [p.lower() for p in prefix],
            [e.lower() for e in exts])


def is_denied(path, exact, prefix, exts):
    """Mirror of isDeniedPath() in functions/_lib/deny-paths.js."""
    lower = path.lower()
    if lower in exact:
        return True
    for p in prefix:
        if lower == p or lower.startswith(p + "/"):
            return True
    for e in exts:
        if lower.endswith(e):
            return True
    return False


def tracked_files():
    """The files the Cloudflare Pages GIT integration publishes.

    That integration deploys every TRACKED file in the repo and does not
    consult .assetsignore, so `git ls-files` is exactly the published set.
    """
    try:
        out = subprocess.run(["git", "-C", ROOT, "ls-files", "-z"],
                             capture_output=True, text=True, check=False)
        if out.returncode == 0:
            return [f for f in out.stdout.split("\0") if f]
    except Exception:
        pass
    files = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            files.append(os.path.relpath(os.path.join(dirpath, fn), ROOT).replace("\\", "/"))
    return files


def check_internal_exposure():
    section = "exposure"
    exact, prefix, exts = parse_deny_list()
    files = tracked_files()

    exposed = []
    for rel in files:
        public_path = "/" + rel
        if is_denied(public_path, exact, prefix, exts):
            continue
        top = rel.split("/")[0]
        if top in PUBLIC_DIRS:
            continue
        if "/" not in rel:
            if rel in PUBLIC_ROOT_EXACT:
                continue
            if any(p.match(rel) for p in PUBLIC_ROOT_PATTERNS):
                continue
        exposed.append(rel)

    for rel in sorted(exposed):
        fail(section, "tracked file is published but not denied -> /%s" % rel)

    # the paths that leaked to the public edge before must stay denied
    for path in MUST_BE_DENIED:
        if not is_denied(path, exact, prefix, exts):
            fail(section, "must be denied but is not -> %s" % path)

    # the paths that must stay reachable must not be denied
    for path in MUST_BE_PUBLIC:
        if is_denied(path, exact, prefix, exts):
            fail(section, "must be PUBLIC but the deny list covers it -> %s" % path)

    return len(files), len(exposed)


# ------------------------------------------------------ 5. redirect status codes
def check_redirect_status():
    """Cloudflare Pages supports 200/301/302/303/307/308 in _redirects only.

    Any other status is reported as "Found N invalid redirect rules" and the
    rule is DROPPED at build time -- it looks right in the file and does
    nothing in production. 35 rules used `404` and were all dead.
    """
    section = "redirects"
    path = os.path.join(ROOT, "_redirects")
    if not os.path.exists(path):
        fail(section, "_redirects is missing")
        return 0
    rules = 0
    for i, raw in enumerate(open(path, encoding="utf-8").read().splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            fail(section, "L%d: malformed rule -> %s" % (i, line[:70]))
            continue
        status = None
        for tok in parts[2:]:
            if tok == "!":
                continue
            if tok.isdigit():
                status = tok
            else:
                fail(section, "L%d: unparsable token %r -> %s" % (i, tok, line[:70]))
        status = status or "301"
        rules += 1
        if status not in CF_REDIRECT_STATUS:
            fail(section, "L%d: status %s is not supported by Cloudflare Pages -> %s"
                 % (i, status, line[:70]))
    return rules


def redirect_capacity():
    """How many rules Cloudflare Pages actually applies.

    Mirrors miniflare's parser exactly: the first rule whose source contains a
    splat or a placeholder flips the parser into "everything from here on is
    dynamic" mode, and only 100 such rules survive. Everything after that is
    dropped by the edge - silently, with a warning in the build log only.

    The invariant is "no rule may be dropped", not "the count must stay above
    a baseline": a new dynamic rule in the middle of the file would drop
    everything after it, and a baseline would only notice the damage.
    """
    section = "redirects"
    path = os.path.join(ROOT, "_redirects")
    if not os.path.exists(path):
        return 0, 0, 0
    total = 0
    applied = 0
    dropped = 0
    can_create_static = True
    dynamic = 0
    for raw in open(path, encoding="utf-8").read().splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        total += 1
        src = parts[0]
        if ("*" in src or ":" in src) or not can_create_static:
            dynamic += 1
            can_create_static = False
            if dynamic > 100:
                dropped += 1
                continue
        applied += 1
    if dropped:
        fail(section, "%d of %d rules are DROPPED by Cloudflare Pages - a dynamic "
                      "rule (source with a splat or a placeholder) is not the LAST rule "
                      "in _redirects, so everything after it is discarded. Move the "
                      "dynamic rule to the end of the file."
             % (dropped, total))
    return total, applied, dropped


def main():
    quiet = "--quiet" in sys.argv
    sitemap_urls = check_sitemaps()
    html_files, dead_html, dead_dict = check_internal_links()
    social_cards = check_social_cards()
    schema_blocks = check_review_schema()
    tracked, exposed = check_internal_exposure()
    redirect_rules = check_redirect_status()
    redirect_total, redirect_applied, redirect_dropped = redirect_capacity()

    if not quiet:
        print("sitemap URLs checked : %d" % sitemap_urls)
        print("HTML files checked   : %d" % html_files)
        print("social-card images   : %d" % social_cards)
        print("JSON-LD blocks       : %d" % schema_blocks)
        print("tracked files        : %d (%d exposed)" % (tracked, exposed))
        print("_redirects rules     : %d valid, %d applied by CF Pages, %d dropped"
              % (redirect_rules, redirect_applied, redirect_dropped))
        print("")

    if problems:
        by_section = {}
        for section, message in problems:
            by_section.setdefault(section, []).append(message)
        for section, messages in by_section.items():
            print("[%s] %d problem(s)" % (section.upper(), len(messages)))
            for message in messages[:40]:
                print("   %s" % message)
            if len(messages) > 40:
                print("   ... and %d more" % (len(messages) - 40))
            print("")
        print("FAILED - %d problem(s) in %d section(s)." % (len(problems), len(by_section)))
        return 1

    print("sitemap URLs checked : %d" % sitemap_urls)
    print("HTML files checked   : %d" % html_files)
    print("JSON-LD blocks       : %d" % schema_blocks)
    print("tracked files        : %d (0 exposed)" % tracked)
    print("_redirects rules     : %d valid, %d applied by CF Pages, %d dropped"
          % (redirect_rules, redirect_applied, redirect_dropped))
    print("PASS - sitemap shape, internal links, review schema, internal-file "
          "exposure and redirect status codes are clean.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
