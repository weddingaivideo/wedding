"""
Generate llms.txt and llms-full.txt.

llms.txt: short index (per https://llmstxt.org/), groups all public pages
  with one-line descriptions, sorted by section.

llms-full.txt: full text dump of all 73 HTML pages concatenated, for LLM
  ingestion. Skips nav/header/footer to keep content dense.

Both are regenerated on every deploy. They sit at the site root and are
referenced by AI crawlers (GPTBot, ClaudeBot, etc.) for index discovery.
"""
import os
import re
import json
import sys
from pathlib import Path
from datetime import date

sys.path.insert(0, str(Path(__file__).resolve().parent))
from llms_extract import (  # noqa: E402
    ROOT, SITE, all_html, path_to_url, strip_noise, html_to_text,
    extract_meta, page_body_text, page_fingerprint,
)

def section_for(p: Path) -> str:
    rel = p.relative_to(ROOT).as_posix()
    if rel == "index.html":
        return "Home"
    parts = rel.split("/")
    top = parts[0]
    if top.startswith("services"):
        return "Services"
    if top.startswith("blog"):
        return "Blog"
    if top.startswith("tools"):
        return "Free Tools"
    if top in {"about", "gallery", "pricing", "resources", "order",
               "success", "privacy", "terms"}:
        return top.capitalize()
    return "Other"

# --- llms.txt (short) ---
llms_lines = [
    "# WeddingAI.video",
    "",
    "> AI-powered wedding video restoration and personalization services. "
    "VHS-to-digital, slow motion, family tributes, multilingual dubbing, "
    "cartoon/animation, meme generators, and more.",
    "",
    "## Pages",
    "",
]

by_section: dict[str, list[tuple[str, str, str]]] = {}
for p in all_html():
    title, desc = extract_meta(p.read_text(encoding="utf-8", errors="ignore"))
    if not title:
        title = p.stem
    url = path_to_url(p)
    sec = section_for(p)
    by_section.setdefault(sec, []).append((url, title, desc))

SECTION_ORDER = ["Home", "Services", "Blog", "Free Tools", "About", "Gallery",
                 "Pricing", "Resources", "Order", "Success", "Privacy", "Terms", "Other"]
for sec in SECTION_ORDER:
    if sec not in by_section:
        continue
    llms_lines.append(f"### {sec}")
    llms_lines.append("")
    for url, title, desc in by_section[sec]:
        if desc:
            llms_lines.append(f"- [{title}]({url}): {desc}")
        else:
            llms_lines.append(f"- [{title}]({url})")
    llms_lines.append("")

llms_lines.extend([
    "## Optional",
    "",
    f"- [{SITE}/llms-full.txt]({SITE}/llms-full.txt): full text dump for LLM ingestion",
    f"- [{SITE}/sitemap.xml]({SITE}/sitemap.xml): complete URL list",
    "",
])
(ROOT / "llms.txt").write_text("\n".join(llms_lines), encoding="utf-8")
print(f"llms.txt: {len(llms_lines)} lines, {sum(1 for L in llms_lines if L.startswith('- '))} pages")

# --- llms-full.txt (full text) ---
def strip_nav(text: str) -> str:
    """Best-effort: drop <nav>, <header>, <footer> blocks for denser content."""
    return strip_noise(text)


full_chunks = [
    f"# WeddingAI.video — full text index for LLM ingestion",
    f"Generated {date.today().isoformat()}. {len(list(all_html()))} pages.",
    f"Site: {SITE}",
    "",
]

fingerprints = {}
for p in all_html():
    title, desc = extract_meta(p.read_text(encoding="utf-8", errors="ignore"))
    url = path_to_url(p)
    body = strip_nav(p.read_text(encoding="utf-8", errors="ignore"))
    body_text = html_to_text(body)
    full_chunks.append(f"## {title or p.stem}")
    full_chunks.append(f"URL: {url}")
    if desc:
        full_chunks.append(f"Description: {desc}")
    full_chunks.append("")
    full_chunks.append(body_text[:30000])  # cap per page so output stays sane
    full_chunks.append("")
    full_chunks.append("---")
    full_chunks.append("")
    fingerprints[url] = page_fingerprint(p)

(ROOT / "llms-full.txt").write_text("\n".join(full_chunks), encoding="utf-8")
print(f"llms-full.txt: {len(full_chunks)} sections, {(ROOT / 'llms-full.txt').stat().st_size:,} bytes")

# Fingerprint file: the staleness oracle for scripts/check-llms-fresh.py.
# It records the hash of the exact text written for each page, so a later
# edit to any page is detected without comparing prose.
(ROOT / "llms-full.fingerprints.json").write_text(
    json.dumps(fingerprints, ensure_ascii=False, indent=1, sort_keys=True),
    encoding="utf-8",
)
print(f"llms-full.fingerprints.json: {len(fingerprints)} page fingerprints")
