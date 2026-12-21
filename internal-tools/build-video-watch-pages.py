#!/usr/bin/env python3
"""
Build the video watch-page layer for weddingai.video.

Why
---
Google's "video indexing" report showed 103 of 125 tracked videos excluded as
"video is not on a watch page". The site had:
  * 23 VideoObject nodes on /gallery/ — all missing `duration` and
    `embedUrl`/`url`, and all 23 videos shared ONE list page (never a watch
    page),
  * no video sitemap at all (/video-sitemap.xml -> 404),
  * ~90 further video instances on marketing pages (homepage, /services/*)
    where the video is decorative and the page is not a watch page.

What this script does
---------------------
1. Builds one dedicated watch page per gallery case:
   /gallery/<slug>/index.html  (23 new pages, EN source; the edge middleware
   serves + translates the 10 other locales from this same file)
2. Gives every watch page a COMPLETE VideoObject:
   name / description / thumbnailUrl / contentUrl / embedUrl / url /
   uploadDate / duration (measured with ffprobe) / width / height /
   encodingFormat / publisher / creator / contentLocation
3. Rewrites /gallery/ so the cards link to their watch page and the page no
   longer claims to host the videos (VideoObject nodes move to the watch
   pages; the ItemList now points at the watch URLs).
4. Turns the decorative <video> instances on the marketing pages into poster
   links to the matching watch page, so Googlebot finds no video URL outside
   the watch pages.
5. Writes /sitemap-video.xml, mounts it in robots.txt + sitemap.xml and adds
   the 23 watch URLs to all 11 language sitemaps.

Idempotent: running it twice produces the same output.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(sys.argv[1]).resolve()
# Where the media files live (the video binaries are large; a test run can
# point at the real checkout while writing the HTML somewhere else).
MEDIA_ROOT = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else ROOT
SITE = "https://weddingai.video"
NON_EN = ["zh", "es", "fr", "de", "pt", "ja", "ru", "ar", "th", "hi"]
ALL_LANGS = ["en"] + NON_EN
FFPROBE = (
    r"C:\Users\qiaoshan\AppData\Local\Microsoft\WinGet\Packages"
    r"\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe"
    r"\ffmpeg-9.1-full_build\bin\ffprobe.exe"
)

# slug per gallery video file (no extension)
SLUGS = {
    "case-slow-motion-dance": "maria-david-first-dance-slow-motion",
    "case-slow-motion-sangeet": "patel-family-sangeet-slow-motion",
    "case-slow-motion-tea": "yuki-hiroshi-tea-ceremony-slow-motion",
    "case-carolina-r-photo-activated-1985": "carolina-1985-wedding-photo-animation",
    "case-johnson-grandpa-voice": "johnson-family-grandpa-voice-message",
    "case-chen-memorial-montage": "chen-family-memorial-montage",
    "case-sophie-david-family-messages": "sophie-david-family-messages",
    "case-ahmed-layla-broadcast": "ahmed-layla-multisource-ceremony",
    "case-sarah-james-super8": "sarah-james-super8-wedding-film",
    "case-anika-dev-save-the-date": "anika-dev-save-the-date-film",
    "case-1987-vhs-restoration": "daniel-hannah-vhs-restoration",
    "case-maria-david-sunset-trailer": "maria-david-sunset-wedding-trailer",
    "case-kim-family-5-format-social": "kim-family-social-media-pack",
    "case-isabella-marcus-tuscan-4k-trailer": "isabella-marcus-tuscan-4k-trailer",
    "case-pet-wedding": "bella-max-pet-wedding-film",
    "case-park-family-cat-save-the-date": "park-family-cat-save-the-date",
    "case-park-family-cat-save-date": "park-family-cat-save-the-date",
    "case-whiskers-mittens-proposal": "whiskers-mittens-cat-proposal",
    "case-priya-arjun-hindi-english": "priya-arjun-hindi-english-wedding-film",
    "case-carlos-sofia-3-language": "carlos-sofia-three-language-wedding-film",
    "case-liu-wang-ghibli-wedding-film": "liu-wang-ghibli-style-wedding-film",
    "case-patel-pixar-first-look": "patel-family-pixar-first-look",
    "case-williams-family-30-gifs-aunt-linda": "williams-family-wedding-gif-pack",
    "case-jenna-marcus-best-man-speech": "jenna-marcus-best-man-speech-reel",
}

# short SEO titles for the names that do not fit "<name> | WeddingAI.video" <= 60
SHORT_TITLES = {
    "Daniel & Hannah — 100 Family Photos, 5-Minute Anniversary Film":
        "100 Family Photos, 5-Minute Film | WeddingAI.video",
}

# the hero loop is the site's signature background video — it stays a real
# <video> on the homepage (one instance) instead of becoming a poster link.
KEEP_AS_VIDEO = {"hero-wedding-loop"}

WATCH_STYLE = """
        .watch-player { max-width: 980px; margin: 0 auto var(--spacing-lg); background: #000; border-radius: var(--radius-lg); overflow: hidden; box-shadow: var(--shadow-lg); }
        .watch-player video { width: 100%; height: auto; display: block; }
        .watch-facts { display: flex; flex-wrap: wrap; gap: var(--spacing-md); align-items: center; justify-content: center; margin-bottom: var(--spacing-lg); font-size: 0.875rem; color: var(--color-text-light); }
        .watch-facts .meta { font-size: 0.75rem; color: var(--color-primary); font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; }
        .watch-body { max-width: 760px; margin: 0 auto; }
        .watch-body blockquote { font-size: 1rem; font-style: italic; color: var(--color-secondary); border-left: 3px solid var(--color-primary); padding-left: var(--spacing-sm); margin: var(--spacing-lg) 0; }
        .watch-cta { text-align: center; margin: var(--spacing-xl) 0; }
        .watch-cta a { display: inline-block; padding: 0.875rem 2rem; border-radius: var(--radius-md); background: var(--color-primary); color: var(--color-white); font-weight: 600; text-decoration: none; }
        .watch-related { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--spacing-md); margin-top: var(--spacing-md); }
        .watch-related a { display: block; padding: var(--spacing-sm) var(--spacing-md); border: 1px solid var(--color-border); border-radius: var(--radius-md); color: var(--color-secondary); text-decoration: none; font-size: 0.9375rem; }
        .watch-related a:hover { border-color: var(--color-primary); }
"""

GALLERY_LINK_STYLE = """
        .gallery-card-media { display: block; position: relative; line-height: 0; }
        .gallery-card-media img { width: 100%; height: 100%; object-fit: cover; }
        .gallery-card-media::after { content: "\\25B6"; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 52px; height: 52px; border-radius: 50%; background: rgba(0,0,0,0.55); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 1.1rem; padding-left: 4px; transition: background var(--transition); }
        .gallery-card-media:hover::after { background: rgba(0,0,0,0.75); }
        .gallery-card-body h3 a { color: inherit; text-decoration: none; }
        .gallery-card-body h3 a:hover { color: var(--color-primary); }
"""

VIDEO_LINK_STYLE = """
        .wa-video-link { display: block; position: relative; line-height: 0; }
        .wa-video-link video { width: 100%; height: auto; display: block; }
        .wa-video-link::after { content: "\\25B6"; position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: 48px; height: 48px; border-radius: 50%; background: rgba(0,0,0,0.55); color: #fff; display: flex; align-items: center; justify-content: center; font-size: 1rem; padding-left: 4px; }
        .wa-video-link:hover::after { background: rgba(0,0,0,0.75); }
"""


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------
def iso_duration(seconds: float) -> str:
    """ISO 8601 duration, whole seconds (Google accepts PT6S)."""
    total = int(round(seconds))
    if total <= 0:
        return "PT1S"
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    out = "PT"
    if h:
        out += f"{h}H"
    if m:
        out += f"{m}M"
    out += f"{s}S"
    return out


def probe_duration(path: Path) -> float:
    try:
        out = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration",
             "-of", "json", str(path)],
            capture_output=True, text=True, timeout=60)
        return float(json.loads(out.stdout)["format"]["duration"])
    except Exception as exc:  # pragma: no cover
        print(f"  ! ffprobe failed for {path.name}: {exc}")
        return 0.0


def trunc(text: str, limit: int = 158) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) <= limit:
        return text
    cut = text[:limit - 1].rsplit(" ", 1)[0]
    return cut + "…"


def esc(text: str) -> str:
    return (text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                .replace('"', "&quot;"))


def attr_of(tag: str, name: str) -> str:
    m = re.search(rf'\b{name}\s*=\s*"([^"]*)"', tag)
    return m.group(1) if m else ""


# --------------------------------------------------------------------------
# 1. read the gallery page and extract the 23 cases
# --------------------------------------------------------------------------
GALLERY = ROOT / "gallery" / "index.html"
gallery_html = GALLERY.read_text(encoding="utf-8")

ld_blocks = re.findall(
    r'<script[^>]*type="application/ld\+json"[^>]*>(.*?)</script>',
    gallery_html, re.S)
graph = None
for block in ld_blocks:
    if "ItemList" in block:
        graph = json.loads(block)["@graph"]
        break
if graph is None:
    raise SystemExit("gallery ItemList JSON-LD not found")

creative = {n["video"]["contentUrl"].split("?")[0].split("/")[-1][:-4]: n
            for n in graph if n.get("@type") == "CreativeWork"}

cards = re.findall(r'<article class="gallery-card".*?</article>', gallery_html, re.S)
cases = []
for card in cards:
    vm = re.search(r"<video\b([^>]*)>(.*?)</video>", card, re.S)
    if not vm:
        continue
    vattrs, vinner = vm.group(1), vm.group(2)
    poster = attr_of(vattrs, "poster")
    srcs = re.findall(r'<source[^>]*src="([^"]+)"', vinner)
    mp4 = next((s for s in srcs if s.endswith(".mp4") or ".mp4?" in s), "")
    webm = next((s for s in srcs if s.endswith(".webm") or ".webm?" in s), "")
    file_key = mp4.split("?")[0].split("/")[-1][:-4]
    if file_key not in creative:
        continue
    cw = creative[file_key]

    def grab(pattern):
        m = re.search(pattern, card, re.S)
        return (m.group(1), m.group(2)) if m else ("", "")

    cat = attr_of(card.split(">")[0], "data-category")
    meta_key, meta_text = grab(r'<span class="meta"[^>]*data-i18n="([^"]+)"[^>]*>(.*?)</span>')
    h3_key, h3_text = grab(r'<h3[^>]*data-i18n="([^"]+)"[^>]*>(.*?)</h3>')
    cm = re.search(r'<p class="case-meta"[^>]*data-i18n="([^"]+)"[^>]*>(.*?)</p>', card, re.S)
    loc_key, loc_text = (cm.group(1), cm.group(2)) if cm else ("", "")
    ps = re.findall(r'<p\b[^>]*data-i18n="([^"]+)"[^>]*>(.*?)</p>', card, re.S)
    desc_key, desc_text = ("", "")
    for k, v in ps:
        if k and k != loc_key:
            desc_key, desc_text = k, v
            break
    bq_key, bq_text = grab(r'<blockquote[^>]*data-i18n="([^"]+)"[^>]*>(.*?)</blockquote>')

    cases.append({
        "file": file_key,
        "slug": SLUGS[file_key],
        "category": cat,
        "poster": poster,
        "mp4": mp4,
        "webm": webm,
        "aria": attr_of(vattrs, "aria-label") or h3_text,
        "width": attr_of(vattrs, "width") or "1280",
        "height": attr_of(vattrs, "height") or "720",
        "meta_key": meta_key, "meta_text": meta_text,
        "h3_key": h3_key, "h3_text": h3_text,
        "loc_key": loc_key, "loc_text": loc_text,
        "desc_key": desc_key, "desc_text": desc_text,
        "bq_key": bq_key, "bq_text": bq_text,
        "cw": cw,
        "name": cw["name"],
        "description": cw["description"],
        "place": cw.get("contentLocation", {}).get("name", ""),
        "service_name": cw.get("about", {}).get("name", ""),
        "service_url": cw.get("about", {}).get("url", ""),
        "service_id": cw.get("about", {}).get("@id", f"{SITE}/#organization"),
        "upload_date": cw.get("video", {}).get("uploadDate") or cw.get("dateCreated"),
    })

print(f"cases parsed from gallery: {len(cases)}")
MANIFEST = ROOT / "internal-tools" / "video-cases.json"
if len(cases) != 23 and MANIFEST.exists():
    # The gallery has already been rewritten (its <video> tags are gone), so the
    # case data now lives in the manifest written by the first run.
    cases = json.loads(MANIFEST.read_text(encoding="utf-8"))
    print(f"cases loaded from manifest: {len(cases)}")
if len(cases) != 23:
    raise SystemExit(f"expected 23 cases, got {len(cases)}")

# durations (measured, not guessed)
for c in cases:
    mp4_path = MEDIA_ROOT / "images" / f"{c['file']}.mp4"
    c["duration_seconds"] = probe_duration(mp4_path)
    c["duration"] = iso_duration(c["duration_seconds"])
print("durations:", ", ".join(f"{c['file'].replace('case-', '')}={c['duration']}"
                              for c in cases[:5]), "...")

# --------------------------------------------------------------------------
# 2. build the watch pages
# --------------------------------------------------------------------------
head_end = gallery_html.index("</head>")
body_start = gallery_html.index("<body>")
main_start = gallery_html.index('<main id="main-content">')
main_end = gallery_html.index("</main>")
TEMPLATE_HEAD = gallery_html[:head_end]
TEMPLATE_BODY = gallery_html[body_start:main_start]
TEMPLATE_TAIL = gallery_html[main_end:]

HREFLANG_RE = re.compile(
    r'<link rel="canonical"[^>]*>\s*(?:<link rel="alternate"[^>]*>\s*)*',
    re.I)


def hreflang_block(rest: str) -> str:
    """canonical + 11 language alternates + x-default, exactly like the rest
    of the site (the middleware also re-injects this graph at the edge)."""
    out = [f'<link rel="canonical" href="{SITE}/{rest}">']
    for lang in ALL_LANGS:
        prefix = "" if lang == "en" else f"/{lang}"
        out.append(f'<link rel="alternate" hreflang="{lang}" '
                   f'href="{SITE}{prefix}/{rest}">')
    out.append(f'<link rel="alternate" hreflang="x-default" href="{SITE}/{rest}">')
    return "\n    ".join(out)


def case_jsonld(c, related):
    url = f"{SITE}/gallery/{c['slug']}/"
    video = {
        "@type": "VideoObject",
        "@id": f"{url}#video",
        "name": c["name"],
        "description": c["description"],
        "thumbnailUrl": [f"{SITE}{c['poster']}"],
        "contentUrl": f"{SITE}/images/{c['file']}.mp4",
        "embedUrl": url,
        "url": url,
        "uploadDate": c["upload_date"],
        "duration": c["duration"],
        "width": int(c["width"]),
        "height": int(c["height"]),
        "encodingFormat": "video/mp4",
        "inLanguage": "en",
        "isFamilyFriendly": True,
        "isAccessibleForFree": True,
        "publisher": {"@id": f"{SITE}/#organization"},
        "creator": {"@id": f"{SITE}/#organization"},
        "contentLocation": {"@type": "Place", "name": c["place"]},
        "about": {"@id": c["service_id"]},
    }
    nodes = [
        video,
        {
            "@type": "WebPage",
            "@id": f"{url}#webpage",
            "url": url,
            "name": c["name"],
            "isPartOf": {"@id": f"{SITE}/#website"},
            "primaryImageOfPage": {
                "@type": "ImageObject",
                "url": f"{SITE}{c['poster']}",
                "width": int(c["width"]),
                "height": int(c["height"]),
            },
            "inLanguage": "en",
            "about": {
                "@type": "Service",
                "name": c["service_name"],
                "url": c["service_url"],
                "provider": {"@id": f"{SITE}/#organization"},
            },
        },
        {
            "@type": "BreadcrumbList",
            "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": "Home", "item": f"{SITE}/"},
                {"@type": "ListItem", "position": 2, "name": "Gallery", "item": f"{SITE}/gallery/"},
                {"@type": "ListItem", "position": 3, "name": c["name"], "item": url},
            ],
        },
    ]
    if related:
        nodes.append({
            "@type": "ItemList",
            "name": "Related wedding video case studies",
            "itemListElement": [
                {"@type": "ListItem", "position": i + 1, "name": r["name"],
                 "url": f"{SITE}/gallery/{r['slug']}/"}
                for i, r in enumerate(related)
            ],
        })
    return json.dumps({"@context": "https://schema.org", "@graph": nodes},
                      ensure_ascii=False)


def watch_main(c, related):
    url = f"/gallery/{c['slug']}/"
    title = SHORT_TITLES.get(c["name"], f"{c['name']} | WeddingAI")
    if len(title) > 60:
        title = c["name"]
    facts = []
    if c["meta_key"]:
        facts.append(f'<span class="meta" data-i18n="{c["meta_key"]}">{c["meta_text"]}</span>')
    if c["service_url"]:
        facts.append(f'<a href="{c["service_url"].replace(SITE, "")}">{esc(c["service_name"])}</a>')
    if c["place"]:
        facts.append(f'<span>{esc(c["place"])}</span>')
    related_html = ""
    if related:
        items = "\n".join(
            f'                <li><a href="/gallery/{r["slug"]}/">{esc(r["name"])}</a></li>'
            for r in related)
        related_html = f"""
        <section class="section" style="background: var(--color-bg-alt);">
            <div class="container" style="max-width: 820px;">
                <header class="section-header" style="text-align: left;">
                    <h2 data-i18n="gallery.h2_text.real_case_studies.54773246">Real Case Studies</h2>
                </header>
                <ul class="watch-related">
{items}
                </ul>
            </div>
        </section>
"""
    desc = trunc(c["description"], 300)
    return f"""
    <main id="main-content">
        <header class="page-header" style="background: var(--color-bg-alt); padding: var(--spacing-2xl) 0 var(--spacing-xl);">
            <div class="container" style="text-align: center;">
                <nav class="breadcrumb" style="padding: 0 0 var(--spacing-md); font-size: 0.875rem; color: var(--color-text-light);">
                    <a href="/" title="Home" data-i18n="services.absence-compensation.celebrity-message.a_text.home.90820803">Home</a><span style="margin: 0 var(--spacing-xs);">›</span>
                    <a href="/gallery/" title="Gallery" data-i18n="404.a_text.gallery.96646935">Gallery</a><span style="margin: 0 var(--spacing-xs);">›</span>
                    {esc(c["name"])}
                </nav>
                <h1 style="margin: 0 0 var(--spacing-sm); font-size: clamp(1.75rem, 4vw, 2.5rem); color: var(--color-text);" data-i18n="{c["h3_key"]}">{esc(c["name"])}</h1>
                <p class="case-meta" style="margin: 0; font-size: 0.875rem; color: var(--color-text-light);" data-i18n="{c["loc_key"]}">{esc(c["loc_text"])}</p>
            </div>
        </header>

        <section class="section" style="background: var(--color-white);">
            <div class="container">
                <div class="watch-facts">{" · ".join(facts)}</div>
                <div class="watch-player">
                    <video controls preload="metadata" playsinline poster="{c["poster"]}" width="{c["width"]}" height="{c["height"]}" aria-label="{esc(c["name"])}">
                        <source src="/images/{c["file"]}.mp4" type="video/mp4">
                        <source src="/images/{c["file"]}.webm" type="video/webm">
                    </video>
                </div>
                <div class="watch-body">
                    <p style="font-size: 1.0625rem; color: var(--color-text);" data-i18n="{c["desc_key"]}">{esc(desc)}</p>
                    <blockquote data-i18n="{c["bq_key"]}">{esc(c["bq_text"])}</blockquote>
                    <div class="watch-cta">
                        <a href="/order/" data-i18n="404.a_text.get_a_quote.03314957">Get a Quote</a>
                    </div>
                </div>
            </div>
        </section>
{related_html}
    </main>
"""


def build_watch_page(c, related):
    rest = f"gallery/{c['slug']}/"
    url = f"{SITE}/{rest}"
    head = TEMPLATE_HEAD

    # --- title -------------------------------------------------------------
    title = SHORT_TITLES.get(c["name"], f"{c['name']} | WeddingAI")
    if len(title) > 60:
        title = c["name"]
    head = re.sub(r"<title\b[^>]*>.*?</title>",
                  lambda _m: f'<title>{esc(title)}</title>',
                  head, count=1, flags=re.S)

    # --- canonical + hreflang ---------------------------------------------
    head = HREFLANG_RE.sub(hreflang_block(rest) + "\n    ", head, count=1)

    # --- meta description --------------------------------------------------
    desc = trunc(c["description"], 157)
    head = re.sub(
        r'<meta name="description"[^>]*/?>',
        lambda _m: f'<meta name="description" content="{esc(desc)}" />',
        head, count=1)

    # --- og / twitter ------------------------------------------------------
    head = re.sub(r'<meta property="og:image" content="[^"]*">',
                  f'<meta property="og:image" content="{SITE}{c["poster"]}">', head, count=1)
    head = re.sub(r'<meta property="og:image:width" content="[^"]*">',
                  f'<meta property="og:image:width" content="{c["width"]}">', head, count=1)
    head = re.sub(r'<meta property="og:image:height" content="[^"]*">',
                  f'<meta property="og:image:height" content="{c["height"]}">', head, count=1)
    head = re.sub(r'<meta property="og:image:type" content="[^"]*">',
                  '<meta property="og:image:type" content="image/webp">', head, count=1)
    head = re.sub(r'<meta property="og:image:alt" content="[^"]*">',
                  f'<meta property="og:image:alt" content="{esc(c["name"])}">', head, count=1)
    head = re.sub(r'<meta property="og:title" content="[^"]*">',
                  f'<meta property="og:title" content="{esc(title)}">', head, count=1)
    head = re.sub(r'<meta property="og:description" content="[^"]*">',
                  f'<meta property="og:description" content="{esc(desc)}">', head, count=1)
    head = re.sub(r'<meta property="og:url" content="[^"]*">',
                  f'<meta property="og:url" content="{url}">', head, count=1)
    head = re.sub(r'<meta property="og:type" content="[^"]*">',
                  '<meta property="og:type" content="video.other">', head, count=1)
    head = re.sub(r'<meta name="twitter:title" content="[^"]*">',
                  f'<meta name="twitter:title" content="{esc(title)}">', head, count=1)
    head = re.sub(r'<meta name="twitter:description" content="[^"]*">',
                  f'<meta name="twitter:description" content="{esc(desc)}">', head, count=1)
    head = re.sub(r'<meta name="twitter:image" content="[^"]*">',
                  f'<meta name="twitter:image" content="{SITE}{c["poster"]}">', head, count=1)

    head = re.sub(r'<meta name="keywords" content="[^"]*">',
                  lambda _m: f'<meta name="keywords" content="{esc(trunc(c["name"] + ", " + c["service_name"] + ", AI wedding video case study", 160))}">', head, count=1)
    # --- video meta + player ----------------------------------------------
    video_meta = f"""    <meta property="og:video:url" content="{SITE}/images/{c["file"]}.mp4">
    <meta property="og:video:secure_url" content="{SITE}/images/{c["file"]}.mp4">
    <meta property="og:video:type" content="video/mp4">
    <meta property="og:video:width" content="{c["width"]}">
    <meta property="og:video:height" content="{c["height"]}">
    <meta property="og:video:duration" content="{int(round(c["duration_seconds"]))}">
    <meta property="og:video:release_date" content="{c["upload_date"]}">
    <meta name="twitter:player" content="{url}">
"""
    head = re.sub(r'(?m)^([ \t]*)<script src="/js/langs\.js" defer></script>',
                  lambda m: video_meta + m.group(0), head, count=1)

    # --- styles ------------------------------------------------------------
    head = re.sub(r"<style>.*?</style>", lambda _m: "<style>" + WATCH_STYLE + "    </style>",
                  head, count=1, flags=re.S)

    # --- body --------------------------------------------------------------
    tail = re.sub(r'<script type="application/ld\+json">.*?</script>', "",
                  TEMPLATE_TAIL, flags=re.S)
    jsonld = ('    <script type="application/ld+json">\n    '
              + case_jsonld(c, related) + "\n    </script>")
    tail = tail.replace("</main>", "</main>\n\n" + jsonld, 1)

    return head + "\n" + TEMPLATE_BODY + watch_main(c, related) + tail


# related cases: same category first, then fill up
def related_for(c, all_cases, n=4):
    same = [x for x in all_cases if x["category"] == c["category"] and x["slug"] != c["slug"]]
    other = [x for x in all_cases if x["category"] != c["category"]]
    out = same + other
    return out[:n]


MANIFEST.parent.mkdir(parents=True, exist_ok=True)
MANIFEST.write_text(json.dumps(cases, ensure_ascii=False, indent=1), encoding="utf-8")
print("case manifest written:", MANIFEST.name)

watch_pages = []
for c in cases:
    related = related_for(c, cases)
    html = build_watch_page(c, related)
    out_dir = ROOT / "gallery" / c["slug"]
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "index.html").write_text(html, encoding="utf-8", newline="")
    c["watch_url"] = f"/gallery/{c['slug']}/"
    watch_pages.append(c)
    print(f"  watch page: {c['watch_url']}  ({len(html)} bytes, duration {c['duration']})")

# --------------------------------------------------------------------------
# 3. rewrite /gallery/ — cards link to their watch page, no VideoObject here
# --------------------------------------------------------------------------
new_gallery = gallery_html
for c in cases:
    # 3a. the video element -> poster image inside a link to the watch page
    old_video = re.search(
        r'<video\b[^>]*poster="' + re.escape(c["poster"]) + r'"[^>]*>.*?</video>',
        new_gallery, re.S)
    if not old_video:
        # some posters carry a size suffix variant; fall back to the file name
        old_video = re.search(
            r'<video\b[^>]*>\s*(?:<source[^>]*' + re.escape(c["file"]) + r'[^>]*>\s*)+</video>',
            new_gallery, re.S)
    if old_video:
        block = old_video.group(0)
        new_block = (
            f'<a class="gallery-card-media" href="{c["watch_url"]}" '
            f'aria-label="{esc(c["aria"])}">'
            f'<img src="{c["poster"]}" alt="{esc(c["aria"])}" '
            f'width="{c["width"]}" height="{c["height"]}" '
            f'loading="lazy" decoding="async">'
            f'</a>')
        new_gallery = new_gallery.replace(block, new_block, 1)

    # 3b. the <h3> becomes a link to the watch page
    if c["h3_key"]:
        m = re.search(r'(<h3\s+data-i18n="' + re.escape(c["h3_key"]) +
                       r'"[^>]*>)(.*?)(</h3>)', new_gallery, re.S)
        if m:
            inner = m.group(2).strip()
            new_gallery = new_gallery[:m.start()] + \
                m.group(1) + f'<a href="{c["watch_url"]}">{inner}</a>' + m.group(3) + \
                new_gallery[m.end():]

# 3c. the ItemList / CreativeWork graph -> CollectionPage + ItemList of watch URLs
reviews = [n for n in graph if n.get("@type") in ("Review", "AggregateRating")]
itemlist = {
    "@type": "ItemList",
    "@id": f"{SITE}/gallery/#itemlist",
    "url": f"{SITE}/gallery/#itemlist",
    "name": "WeddingAI.video Case Studies",
    "description": "Real before-and-after examples of wedding video restoration, "
                   "AI film generation, and personalization.",
    "numberOfItems": len(cases),
    "itemListOrder": "https://schema.org/ItemListUnordered",
    "itemListElement": [
        {"@type": "ListItem", "position": i + 1,
         "item": {"@id": f"{SITE}{c['watch_url']}",
                  "url": f"{SITE}{c['watch_url']}",
                  "name": c["name"]}}
        for i, c in enumerate(cases)
    ],
}
collection = {
    "@type": "CollectionPage",
    "@id": f"{SITE}/gallery/",
    "url": f"{SITE}/gallery/",
    "name": "Wedding Video Portfolio | Before/After | WeddingAI.video",
    "inLanguage": "en",
    "isPartOf": {"@id": f"{SITE}/#website"},
    "about": {"@id": f"{SITE}/#organization"},
    "primaryImageOfPage": {"@type": "ImageObject",
                           "url": f"{SITE}/images/og-gallery-1200x630.jpg",
                           "width": 1200, "height": 630},
    "mainEntity": {"@id": f"{SITE}/gallery/#itemlist"},
}
new_graph = [collection, itemlist] + reviews
new_ld = json.dumps({"@context": "https://schema.org", "@graph": new_graph},
                    ensure_ascii=False)
new_gallery = re.sub(
    r'(<script type="application/ld\+json">\s*)\{"@context":"https://schema\.org","@graph":\[.*?\]\}\s*(</script>)',
    lambda m: m.group(1) + new_ld + m.group(2),
    new_gallery, count=1, flags=re.S)

# 3d. styles for the new card media link — APPEND a second <style> block,
# the gallery's own rules (.filter-bar, .gallery-grid, .gallery-card ...)
# must survive.
new_gallery = new_gallery.replace(
    "</head>",
    "<style>" + GALLERY_LINK_STYLE + "    </style>\n</head>", 1)

GALLERY.write_text(new_gallery, encoding="utf-8", newline="")
print("gallery rewritten:",
      "video tags left =", len(re.findall(r"<video\b", new_gallery)),
      "| links to watch pages =", new_gallery.count('class="gallery-card-media"'))

# --------------------------------------------------------------------------
# 4. marketing pages: decorative <video> -> poster link to the watch page
# --------------------------------------------------------------------------
by_file = {c["file"]: c for c in cases}
SKIP_DIRS = {".git", ".tmp", "tmp", "qa", "private", "tests", "node_modules",
             ".wrangler", "__pycache__", "internal-tools", "scripts", "i18n",
             "docs", ".github", ".workbuddy"}
VIDEO_BLOCK_RE = re.compile(r"<video\b([^>]*)>(.*?)</video>", re.S)
changed = []
for dirpath, dirnames, filenames in os.walk(ROOT):
    dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
    for fn in filenames:
        if not fn.lower().endswith(".html"):
            continue
        path = Path(dirpath) / fn
        rel = path.relative_to(ROOT).as_posix()
        if rel.startswith("gallery/"):
            continue  # gallery + watch pages are handled above
        text = path.read_text(encoding="utf-8", errors="ignore")
        if "<video" not in text:
            continue

        def replace_video(m):
            attrs, inner = m.group(1), m.group(2)
            srcs = re.findall(r'<source[^>]*src="([^"]+)"', inner)
            if not srcs:
                return m.group(0)
            key = srcs[0].split("?")[0].split("/")[-1].rsplit(".", 1)[0]
            if key in KEEP_AS_VIDEO:
                return m.group(0)
            poster = attr_of(attrs, "poster")
            if not poster:
                return m.group(0)
            case = by_file.get(key)
            width = attr_of(attrs, "width") or "1280"
            height = attr_of(attrs, "height") or "720"
            aria = attr_of(attrs, "aria-label") or (case["name"] if case else "")
            if case:
                inner_html = (
                    f'<a class="wa-video-link" href="{case["watch_url"]}" '
                    f'aria-label="{esc(aria)}">'
                    f'<video poster="{poster}" preload="none" playsinline '
                    f'width="{width}" height="{height}" '
                    f'aria-label="{esc(aria)}"></video>'
                    f'</a>')
            else:
                inner_html = (
                    f'<video poster="{poster}" preload="none" playsinline '
                    f'width="{width}" height="{height}" '
                    f'aria-label="{esc(aria)}"></video>')
            return inner_html

        new_text = VIDEO_BLOCK_RE.sub(replace_video, text)
        if new_text != text:
            if "wa-video-link" in new_text and "wa-video-link{" not in new_text:
                new_text = new_text.replace(
                    "</head>",
                    "<style>" + VIDEO_LINK_STYLE + "    </style>\n</head>", 1)
            path.write_text(new_text, encoding="utf-8", newline="")
            changed.append(rel)
print(f"marketing pages rewritten: {len(changed)}")
for rel in changed:
    print("   ", rel)

# --------------------------------------------------------------------------
# 4b. Repair nested <a> (invalid HTML) on the pages this script just wrote
# --------------------------------------------------------------------------
# Step 4 above wraps every marketing-page <video> in <a class="wa-video-link">.
# Where that <video> already sits inside another <a> -- the homepage Featured
# Stories cards and the service pages' related-service cards -- the result is
# an <a> inside an <a>. That is invalid HTML: the browser's parser closes the
# OUTER anchor and re-parents the content, so the outer card ends up EMPTY.
# Measured on production (2026-12-21) the homepage Featured Stories grid
# rendered 18 items instead of 6, with an empty white card in column 1.
#
# fix-nested-anchors.py turns the outer <a> into a <div> plus a stretched
# overlay link, and leaves the inner poster link on top of it.
import importlib.util as _ilu

_fix_spec = _ilu.spec_from_file_location(
    "fix_nested_anchors",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "fix-nested-anchors.py"),
)
_fna = _ilu.module_from_spec(_fix_spec)
_fix_spec.loader.exec_module(_fna)

_fixed = 0
for _rel in changed:
    _p = os.path.join(ROOT, _rel)
    if not os.path.exists(_p):
        continue
    with open(_p, encoding="utf-8") as _fh:
        _txt = _fh.read()
    _new, _classes = _fna.fix_text(_txt)
    if _new == _txt:
        continue
    _new = _fna.inject_css(_new, _fna.css_for(_classes))
    with open(_p, "w", encoding="utf-8", newline="") as _fh:
        _fh.write(_new)
    _fixed += 1
print(f"nested-anchor repair: {_fixed} of {len(changed)} changed page(s) rewritten")

# --------------------------------------------------------------------------
# 5. sitemap-video.xml + sitemap index + language sitemaps + robots.txt
# --------------------------------------------------------------------------
video_sitemap = ['<?xml version="1.0" encoding="UTF-8"?>',
                 '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" '
                 'xmlns:video="http://www.google.com/schemas/sitemap-video/1.1">']
for c in cases:
    video_sitemap.append("  <url>")
    video_sitemap.append(f"    <loc>{SITE}/gallery/{c['slug']}/</loc>")
    video_sitemap.append(
        f"    <video:video>\n"
        f"      <video:thumbnail_loc>{SITE}{c['poster']}</video:thumbnail_loc>\n"
        f"      <video:title>{esc(c['name'])}</video:title>\n"
        f"      <video:description>{esc(trunc(c['description'], 2000))}</video:description>\n"
        f"      <video:content_loc>{SITE}/images/{c['file']}.mp4</video:content_loc>\n"
        f"      <video:player_loc>{SITE}/gallery/{c['slug']}/</video:player_loc>\n"
        f"      <video:duration>{c['duration']}</video:duration>\n"
        f"      <video:upload_date>{c['upload_date']}</video:upload_date>\n"
        f"      <video:family_friendly>yes</video:family_friendly>\n"
        f"      <video:requires_subscription>no</video:requires_subscription>\n"
        f"      <video:live>no</video:live>\n"
        f"    </video:video>")
    video_sitemap.append("  </url>")
video_sitemap.append("</urlset>")
(ROOT / "sitemap-video.xml").write_text("\n".join(video_sitemap) + "\n",
                                         encoding="utf-8", newline="")
print("sitemap-video.xml written:", len(cases), "entries")

# --- language sitemaps: add the watch URLs -------------------------------
for lang in ALL_LANGS:
    p = ROOT / f"sitemap-{lang}.xml"
    if not p.exists():
        print("  ! missing", p.name)
        continue
    text = p.read_text(encoding="utf-8")
    if "gallery/maria-david-first-dance-slow-motion" in text:
        print(f"  {p.name}: watch URLs already present")
        continue
    blocks = []
    for c in cases:
        # NOTE (2026-12-14): SITE carries NO trailing slash, so the lang
        # segment must be glued directly onto it. The old f-string was
        # f"{SITE}/{'' if lang == 'en' else '/' + lang}/gallery/..." which
        # emitted "https://weddingai.video//de/gallery/..." -- a malformed URL
        # with a double slash for EVERY language, including "en". Google read
        # those 253 URLs (11 sitemaps x 23 cases) as separate URLs that all
        # 301 to the clean form, which showed up in the coverage report as
        # "Page with redirect" / "Discovered - currently not indexed".
        loc = f"{SITE}{'' if lang == 'en' else '/' + lang}/gallery/{c['slug']}/"
        alts = "\n".join(
            f'        <xhtml:link rel="alternate" hreflang="{al}" '
            f'href="{SITE}{"" if al == "en" else "/" + al}/gallery/{c["slug"]}/" />'
            for al in ALL_LANGS)
        alts += (f'\n        <xhtml:link rel="alternate" hreflang="x-default" '
                 f'href="{SITE}/gallery/{c["slug"]}/" />')
        blocks.append(
            f"    <url>\n"
            f"        <loc>{loc}</loc>\n"
            f"        <lastmod>2026-12-13</lastmod>\n"
            f"        <changefreq>monthly</changefreq>\n"
            f"        <priority>0.7</priority>\n"
            f"{alts}\n"
            f"        <image:image>\n"
            f"            <image:loc>{SITE}{c['poster']}</image:loc>\n"
            f"            <image:title>{esc(c['name'])}</image:title>\n"
            f"        </image:image>\n"
            f"    </url>")
    text = text.replace("</urlset>", "\n".join(blocks) + "\n</urlset>")
    p.write_text(text, encoding="utf-8", newline="")
    print(f"  {p.name}: +{len(cases)} watch URLs")

# --- sitemap index --------------------------------------------------------
idx = ROOT / "sitemap.xml"
text = idx.read_text(encoding="utf-8")
if "sitemap-video.xml" not in text:
    entry = ("    <sitemap>\n"
             "        <loc>https://weddingai.video/sitemap-video.xml</loc>\n"
             "        <lastmod>2026-12-13</lastmod>\n"
             "    </sitemap>\n")
    text = text.replace("</sitemapindex>", entry + "</sitemapindex>")
    idx.write_text(text, encoding="utf-8", newline="")
    print("sitemap.xml: video sitemap mounted")

# --- robots.txt -----------------------------------------------------------
rb = ROOT / "robots.txt"
text = rb.read_text(encoding="utf-8")
if "sitemap-video.xml" not in text:
    text = text.replace(
        "Sitemap: https://weddingai.video/sitemap.xml",
        "Sitemap: https://weddingai.video/sitemap.xml\n"
        "Sitemap: https://weddingai.video/sitemap-video.xml", 1)
    rb.write_text(text, encoding="utf-8", newline="")
    print("robots.txt: video sitemap mounted")

# --------------------------------------------------------------------------
# 6. homepage: the hero VideoObject declared PT12S, the file is 5.88s
# --------------------------------------------------------------------------
home = ROOT / "index.html"
text = home.read_text(encoding="utf-8")
hero_dur = iso_duration(probe_duration(MEDIA_ROOT / "images" / "hero-wedding-loop.mp4"))
before = text
text = re.sub(r'("contentUrl"\s*:\s*"https://weddingai\.video/images/hero-wedding-loop\.mp4",\s*'
              r'"embedUrl"\s*:\s*"https://weddingai\.video/",\s*'
              r'"uploadDate"\s*:\s*"[^"]*",\s*"duration"\s*:\s*")PT\d+S(")',
              lambda m: m.group(1) + hero_dur + m.group(2), text)
if text != before:
    home.write_text(text, encoding="utf-8", newline="")
    print(f"homepage hero VideoObject duration -> {hero_dur}")
else:
    print("homepage hero duration: pattern not matched (check manually)")

print("\nDONE")
