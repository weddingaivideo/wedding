"""
generate-llms-full.py — DEPRECATED shim.

The real generator is scripts/gen_llms.py (it walks every public HTML page
and writes BOTH llms.txt and llms-full.txt). This file used to be a second,
older generator with a hard-coded page list built for the pre-2026 flat
".html" URLs (/terms.html, /order.html, …). Those files no longer exist —
the site moved to directory-style URLs (/terms/, /order/, …) — so running it
produced a llms-full.txt with empty legal/service sections.

Kept as a shim so that anyone who runs it gets the correct output.

Usage:
    python generate-llms-full.py      # same as: python scripts/gen_llms.py
"""
import runpy
import sys
from pathlib import Path

TARGET = Path(__file__).resolve().parent / "scripts" / "gen_llms.py"

if not TARGET.exists():
    sys.exit(f"[error] generator not found: {TARGET}")

print(f"[shim] delegating to {TARGET}")
runpy.run_path(str(TARGET), run_name="__main__")
