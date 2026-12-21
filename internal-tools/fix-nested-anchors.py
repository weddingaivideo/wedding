"""Fix nested <a> elements in the weddingai.video HTML pages.

WHY THIS EXISTS
---------------
`<a>` inside `<a>` is invalid HTML. The browser's parser runs the adoption
agency algorithm: it closes the OUTER anchor before the inner one and
re-parents the content, so the outer anchor ends up EMPTY.

Measured on production (2026-12-21) the homepage Featured Stories grid
rendered 18 grid items instead of 6:

    <div class="cases-grid">        grid-template-columns: repeat(auto-fit, minmax(300px,1fr))
      <a class="case-card">          <- EMPTY, background #FFFFFF  (the "white block")
      <div class="case-img">         <- the poster
      <div class="case-body">        <- the text
      ... x6
    </div>

The empty anchor is a full grid cell with a white background, sitting in
column 1 — exactly the white block that was reported.

THE FIX
-------
Keep BOTH destinations (the outer card link and the inner poster link),
but stop nesting them:

  <a class="case-card" href="/gallery/" aria-label="...">   ->  <div class="case-card" ...>
      <a class="wa-video-link" href="/gallery/<slug>/">     ->  unchanged
      <div class="case-body">...</div>
  </a>                                                        ->  </div>
                                                               <a class="case-card-overlay"
                                                                  href="/gallery/"
                                                                  aria-label="..."><span class="sr-only">View the full case study</span></a>

The overlay is the classic "stretched link": absolutely positioned over the
whole card, carrying the original href, sitting UNDER the poster link
(z-index) so the poster still opens the case watch page.

Run standalone:   python internal-tools/fix-nested-anchors.py [--check]
`--check` reports the offending files and exits 1 without writing.
"""
import argparse
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

SKIP_DIRS = {".git", ".wrangler", "__pycache__", "i18n", "docs", ".github",
             ".workbuddy", ".tmp", "tmp", "private", "tests", "qa", "research",
             "node_modules"}

A_OPEN_RE = re.compile(r"<a\b[^>]*>", re.I)
A_CLOSE_RE = re.compile(r"</a\s*>", re.I)
ATTR_RE = re.compile(r'([\w:-]+)\s*=\s*"([^"]*)"|([\w:-]+)\s*=\s*\'([^\']*)\'', re.S)


def attrs_of(tag: str) -> dict:
    out = {}
    for m in ATTR_RE.finditer(tag):
        if m.group(1) is not None:
            out[m.group(1).lower()] = m.group(2)
        else:
            out[m.group(3).lower()] = m.group(4)
    return out


def rebuild_open_tag(tag: str, attrs: dict, tag_name: str, drop: tuple) -> str:
    """Rebuild an opening tag with a new tag name and a subset of attributes."""
    kept = []
    for name, value in attrs.items():
        if name in drop:
            continue
        if value is None:
            kept.append(name)
        else:
            kept.append('%s="%s"' % (name, value.replace('"', "&quot;")))
    return "<%s %s>" % (tag_name, " ".join(kept))


def find_nested_anchors(text: str):
    """Yield (open_start, open_end, close_start, close_end, inner_open_start).

    An outer anchor is "offending" when another `<a ...>` opening tag appears
    before its matching `</a>`.
    """
    results = []
    for m in A_OPEN_RE.finditer(text):
        depth = 1
        inner_open = None
        pos = m.end()
        while pos < len(text) and depth > 0:
            nxt_open = A_OPEN_RE.search(text, pos)
            nxt_close = A_CLOSE_RE.search(text, pos)
            if nxt_close is None:
                break
            if nxt_open is not None and nxt_open.start() < nxt_close.start():
                if depth == 1 and inner_open is None:
                    inner_open = nxt_open.start()
                depth += 1
                pos = nxt_open.end()
            else:
                depth -= 1
                if depth == 0:
                    if inner_open is not None:
                        results.append((m.start(), m.end(), nxt_close.start(),
                                        nxt_close.end(), inner_open))
                    break
                pos = nxt_close.end()
    return results


def sr_only_label(cls: str, aria: str) -> str:
    if "case-card" in cls:
        return "View the full case study"
    return "Learn more"


def fix_text(text: str):
    """Return (new_text, transformed_class_names)."""
    hits = find_nested_anchors(text)
    if not hits:
        return text, []

    classes = []
    out = text
    # Patch from the end so earlier offsets stay valid.
    for open_s, open_e, close_s, close_e, _inner in reversed(hits):
        open_tag = out[open_s:open_e]
        attrs = attrs_of(open_tag)
        cls = attrs.get("class", "")
        href = attrs.get("href", "")
        aria = attrs.get("aria-label", "")

        line_start = out.rfind("\n", 0, open_s) + 1
        indent = out[line_start:open_s]
        if indent.strip():
            indent = ""

        div_tag = rebuild_open_tag(open_tag, attrs, "div", ("href", "aria-label"))
        overlay_cls = (cls.split()[0] + "-overlay") if cls.strip() else "card-overlay"
        label = sr_only_label(cls, aria)
        overlay = (
            '\n%s<a class="%s" href="%s"%s><span class="sr-only">%s</span></a>'
            % (indent,
               overlay_cls,
               href.replace('"', "&quot;"),
               (' aria-label="%s"' % aria.replace('"', "&quot;")) if aria else "",
               label)
        )
        # The overlay goes INSIDE the card, as its last child: it is
        # position:absolute;inset:0, so it needs the card to be its
        # containing block. Emitted after the card it would become a
        # separate grid item and re-break the grid.
        out = out[:open_s] + div_tag + out[open_e:close_s] + overlay + "</div>" + out[close_e:]
        if cls.strip():
            classes.append(cls.strip())

    return out, classes


CSS_BLOCK = """
    /* 2026-12-21 — nested <a> repair (see internal-tools/fix-nested-anchors.py).
       The outer card link became a <div> plus a stretched overlay link; the
       inner poster link stays on top of it. Without this the browser parser
       split every card in two and the grid lost a column to an empty white
       card. */
    %(selectors)s { position: relative; }
    %(selectors)s .wa-video-link { position: relative; z-index: 2; }
    %(overlay)s { position: absolute; inset: 0; z-index: 1; border-radius: inherit; text-decoration: none; }
"""


def css_for(classes):
    selectors = []
    overlay_classes = []
    for cls in sorted(set(classes)):
        for part in cls.split():
            selectors.append("." + part)
            overlay_classes.append(part + "-overlay")
    sel = ",\n    ".join(selectors)
    ov = ", ".join("." + c for c in overlay_classes)
    return CSS_BLOCK % {"selectors": sel, "overlay": ov}

def inject_css(text: str, css: str) -> str:
    if "fix-nested-anchors" in text:
        return text
    marker = "</head>"
    idx = text.lower().rfind(marker)
    if idx == -1:
        return text
    return text[:idx] + "<style>\n" + css + "    </style>\n" + text[idx:]


def walk_html(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fn in filenames:
            if fn.lower().endswith(".html"):
                yield os.path.join(dirpath, fn)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true",
                    help="report only, do not write")
    ap.add_argument("--root", default=ROOT)
    args = ap.parse_args()

    offenders = []
    changed = []
    for path in walk_html(args.root):
        try:
            text = open(path, encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        new_text, classes = fix_text(text)
        if new_text == text:
            continue
        rel = os.path.relpath(path, args.root)
        offenders.append(rel)
        if args.check:
            continue
        new_text = inject_css(new_text, css_for(classes))
        with open(path, "w", encoding="utf-8", newline="") as fh:
            fh.write(new_text)
        changed.append(rel)

    if args.check:
        if offenders:
            print("NESTED ANCHORS FOUND in %d file(s):" % len(offenders))
            for rel in offenders:
                print("   ", rel)
            return 1
        print("OK - no nested anchors")
        return 0

    print("fixed %d file(s):" % len(changed))
    for rel in changed:
        print("   ", rel)
    return 0


if __name__ == "__main__":
    sys.exit(main())
