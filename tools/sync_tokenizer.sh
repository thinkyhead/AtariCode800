#!/usr/bin/env bash
#
# Vendored tokenizer: pin, verify and update python/.
#
# The tokenizer's home is the 6502-Tools repo (Sublime/AtariTools/basic). This
# repo carries a COPY in python/ (a .vsix cannot hold a symlink out of its
# root) and PINS it: python/UPSTREAM.json records the 6502-Tools tag/commit it
# came from and a SHA-256 for every file. Nothing here depends on whatever
# branch or uncommitted edits happen to be in a local 6502-Tools checkout.
#
# Normal flow: tag a release in 6502-Tools, then here run
#     tools/sync_tokenizer.sh --from <tag>
# and commit python/ together with python/UPSTREAM.json.
#
# Usage:
#   tools/sync_tokenizer.sh --check            verify python/ against UPSTREAM.json
#                                              (offline; this is what npm test runs)
#   tools/sync_tokenizer.sh --from REF         copy the files at REF (tag preferred) from
#                                              the 6502-Tools git history, rewrite UPSTREAM.json
#   tools/sync_tokenizer.sh --diff [REF]       diff python/ against REF (default: the pinned commit)
#   tools/sync_tokenizer.sh --push             DEVELOPER ONLY: copy python/ over the 6502-Tools
#                                              WORKING TREE (asks first). Prefer fixing in 6502-Tools.
#
# Environment: TOOLS_REPO=/path/to/6502-Tools   (default ~/Projects/Retro/6502-Tools)
#
# Longer term the tokenizer is meant to live in its own repository (see the
# llm-wiki page projects/atari-tokenizer-repo-split) or be ported to JS.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(dirname "$HERE")"
DST="$ROOT/python"
MANIFEST="$DST/UPSTREAM.json"
TOOLS_REPO="${TOOLS_REPO:-$HOME/Projects/Retro/6502-Tools}"
SUBPATH="Sublime/AtariTools/basic"

# The runtime dependency set, verified by importing basic.py standalone.
# Anything not listed here (test_*.py, tkbasic.py, basic-may/, archive/) is
# development cruft and must NOT ship.
FILES=(
  __init__.py
  basic.py
  ataribasic_syntax.py
  ataribasic.py
  ataridefs.py
  atascii.py
  statement_table.py
  import_ulst.py
)

die() { echo "error: $*" >&2; exit 2; }

need_repo() {
  git -C "$TOOLS_REPO" rev-parse --git-dir >/dev/null 2>&1 \
    || die "no 6502-Tools git repo at $TOOLS_REPO (set TOOLS_REPO=...)"
}

pinned_commit() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "$MANIFEST"
}

verify_manifest() {
  python3 - "$DST" "$MANIFEST" <<'EOF'
import hashlib, json, os, sys
dst, mf = sys.argv[1:3]
if not os.path.exists(mf):
    print("error: python/UPSTREAM.json is missing -- run: tools/sync_tokenizer.sh --from <tag>"); sys.exit(1)
m = json.load(open(mf))
bad = 0
for name, want in sorted(m["files"].items()):
    p = os.path.join(dst, name)
    got = hashlib.sha256(open(p, "rb").read()).hexdigest() if os.path.exists(p) else None
    if got != want:
        print("  DRIFT  %-24s %s" % (name, "missing" if got is None else "differs from the pinned copy"))
        bad += 1
extra = sorted(f for f in os.listdir(dst) if f.endswith(".py") and f not in m["files"])
for f in extra:
    print("  EXTRA  %-24s not in UPSTREAM.json" % f); bad += 1
if bad:
    print("python/ does not match its pin (%s). Re-sync with --from, or never edit python/ by hand." % (m.get("tag") or m["commit"][:10]))
    sys.exit(1)
print("python/ matches its pin: %s (%s)" % (m.get("tag") or "no tag", m["commit"][:10]))
EOF
}

mode=check
ref=""
case "${1:-}" in
  ''|--check) mode=check ;;
  --from) mode=from; ref="${2:-}"; [[ -n "$ref" ]] || die "--from needs a tag or commit" ;;
  --diff) mode=diff; ref="${2:-}" ;;
  --push) mode=push ;;
  *) die "unknown option: $1" ;;
esac

case "$mode" in
  check)
    verify_manifest
    ;;

  from)
    need_repo
    commit="$(git -C "$TOOLS_REPO" rev-parse --verify "$ref^{commit}")" || die "unknown ref: $ref"
    tag="$(git -C "$TOOLS_REPO" describe --tags --exact-match "$commit" 2>/dev/null || true)"
    if [[ -z "$tag" ]]; then
      echo "warning: $ref is not a release tag; recording commit ${commit:0:10} only." >&2
      echo "         Tag it in 6502-Tools and re-run --from <tag> to pin a release." >&2
    fi
    mkdir -p "$DST"
    for f in "${FILES[@]}"; do
      git -C "$TOOLS_REPO" cat-file -e "$commit:$SUBPATH/$f" 2>/dev/null \
        || die "$f does not exist at $ref in $SUBPATH"
      git -C "$TOOLS_REPO" show "$commit:$SUBPATH/$f" > "$DST/$f"
      echo "  copied $f"
    done
    python3 - "$DST" "$MANIFEST" "$commit" "$tag" "$SUBPATH" "${FILES[@]}" <<'EOF'
import hashlib, json, sys
dst, mf, commit, tag, sub = sys.argv[1:6]
files = sys.argv[6:]
json.dump({
    "repo": "https://github.com/thinkyhead/6502-Tools",
    "path": sub,
    "tag": tag or None,
    "commit": commit,
    "files": {f: hashlib.sha256(open(dst + "/" + f, "rb").read()).hexdigest() for f in sorted(files)},
}, open(mf, "w"), indent=2)
open(mf, "a").write("\n")
EOF
    echo "pinned: ${tag:-no tag} (${commit:0:10})"
    # Prove the vendored copy actually works on its own. A missing dependency is
    # invisible until something imports it, so exercise a real tokenize.
    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
    printf '10 A$="HI"\n20 PRINT A$(1,2)\n' > "$tmp/t.LST"
    if ( cd "$DST" && python3 -B basic.py --json "$tmp/t.LST" >/dev/null ); then
      echo "verified: vendored tokenizer runs standalone"
    else
      echo "error: vendored tokenizer FAILED to run -- a dependency is missing" >&2; exit 1
    fi
    ;;

  diff)
    need_repo
    [[ -n "$ref" ]] || ref="$(pinned_commit)"
    commit="$(git -C "$TOOLS_REPO" rev-parse --verify "$ref^{commit}")" || die "unknown ref: $ref"
    any=0
    for f in "${FILES[@]}"; do
      if ! git -C "$TOOLS_REPO" show "$commit:$SUBPATH/$f" 2>/dev/null | diff -u --label "$ref:$f" --label "python/$f" - "$DST/$f"; then any=1; fi
    done
    (( any )) || echo "no differences from $ref"
    ;;

  push)
    SRC="$TOOLS_REPO/$SUBPATH"
    [[ -d "$SRC" ]] || die "no working tree at $SRC"
    changed=()
    for f in "${FILES[@]}"; do cmp -s "$SRC/$f" "$DST/$f" || changed+=("$f"); done
    (( ${#changed[@]} )) || { echo "nothing to push"; exit 0; }
    echo "About to overwrite the 6502-Tools WORKING TREE at: $SRC"
    printf '  %s\n' "${changed[@]}"
    echo "Afterwards: commit and tag there, re-run its gates, and re-pin here with --from <tag>."
    read -r -p "Proceed? [y/N] " reply
    [[ "$reply" == [yY]* ]] || { echo "aborted"; exit 1; }
    for f in "${changed[@]}"; do cp "$DST/$f" "$SRC/$f"; echo "  pushed $f"; done
    ;;
esac
