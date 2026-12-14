"""What changed between two atlases (two versions of a design), for the page and for release notes.

    python -m boardatlas.compare OLD.html NEW.html     # the changes as Markdown

Parts are compared by reference; connections by the pads each net joins, not by net names, so
renamed nets and sheets do not show up as rewiring (they are listed as renamed).
"""
from __future__ import annotations

import base64
import gzip
import json
import re
import sys
from collections import Counter
from pathlib import Path

MOVED_MM, ROUTED_MM = 0.01, 0.5  # smaller differences are noise


_DATA = re.compile(r'window\.KV_DATA="([A-Za-z0-9+/=]+)"')


def page_data(page: str) -> dict | None:
    """The design data inside the text of an atlas page, or None if it is not one."""
    m = _DATA.search(page)
    return json.loads(gzip.decompress(base64.b64decode(m.group(1)))) if m else None


def with_data(page: str, data: dict) -> str:
    """The atlas page with its design data replaced (the drawings and pictures stay)."""
    m = _DATA.search(page)
    if not m:
        raise ValueError("not a BoardAtlas page")
    packed = base64.b64encode(gzip.compress(json.dumps(data, separators=(",", ":")).encode("utf-8"), 9, mtime=0))
    return page[:m.start(1)] + packed.decode("ascii") + page[m.end(1):]


TEMPLATE = Path(__file__).resolve().parent / "template" / "index.html"
PLACEHOLDER = "<!--KV_DATA-->"


def _payload(page: str) -> str:
    """The script of an atlas page that carries its data, drawings and pictures."""
    start = page.find("<script>window.KV_DATA=")
    end = page.find("</script>", start)
    if start < 0 or end < 0:
        raise ValueError("not a BoardAtlas page")
    return page[start:end + len("</script>")]


def diff_page(new_page: str, old_page: str, data: dict, old_label: str, new_label: str = "") -> str:
    """A comparison as one page, on this package's viewer (whatever viewer the atlases carry): the
    newer atlas with `data` (its design data, with "changes"), plus the older atlas's drawings, so
    the viewer can overlay the two versions' schematic sheets and board sides (window.KV_OLD)."""
    old = page_data(old_page) or {}
    m = re.search(r"window\.KV_SVGS=(\[.*?\]);window\.KV_IMGS=", old_page, re.S)
    sheets = [{k: s.get(k) for k in ("name", "file", "path", "page", "w", "h", "svg", "symbols")}
              for s in old.get("schematic", {}).get("sheets", [])]
    board = old.get("board", {})
    old_part = {"label": old_label, "newer": new_label or data.get("version", ""), "sheets": sheets, "board": {"bbox": board.get("bbox"), "sides": board.get("sides")},
                "footprints": [[f["ref"], f["side"], f["box"]] for f in board.get("footprints", [])]}
    script = ("<script>window.KV_OLD=" + json.dumps(old_part, separators=(",", ":")).replace("</", "<\\/")[:-1]
              + ',"svgs":' + (m.group(1) if m else "[]") + "};</script>")
    page = TEMPLATE.read_text(encoding="utf-8").replace(PLACEHOLDER, _payload(new_page) + script, 1)
    return with_data(page, data)


def read_atlas(path: Path) -> dict:
    """The design data inside an atlas page written by boardatlas."""
    data = page_data(path.read_text(encoding="utf-8"))
    if data is None:
        sys.exit(f"{path} is not a BoardAtlas page (no design data in it)")
    return data


def _auto_name(name: str) -> bool:
    """Net names a tool made up (KiCad's Net-(...), unconnected-(...); Altium's NetC10_1)."""
    leaf = name.rsplit("/", 1)[-1]
    return leaf.startswith(("Net-(", "unconnected-(")) or re.fullmatch(r"Net[A-Za-z]+\d+_\w+", leaf) is not None


def _pads(data: dict, refs: set[str]) -> dict[str, str]:
    """Pad ("REF.number") -> board net name, for the connected pads of these parts."""
    nets = data["board"]["nets"]
    return {f"{fp['ref']}.{p[1]}": nets[p[0]] for fp in data["board"]["footprints"] if fp["ref"] in refs
            for p in fp["pads"] if p[0] >= 0}


def _unnamed(footprints: list) -> set[str]:
    """References that do not name one footprint: empty or "?" (logos, test pads), or used twice."""
    seen = Counter(f["ref"] for f in footprints)
    return {r for r, n in seen.items() if n > 1 or r in ("", "?")}


def _length(data: dict, name: str, index: dict[str, int]) -> float | None:
    c = data["board"].get("copper", {}).get(str(index.get(name, -1)))
    return sum(c["len"].values()) if c else None


def compare(old: dict, new: dict) -> dict:
    """The changes from `old` to `new` (both as read_atlas gives them)."""
    unnamed = _unnamed(old["board"]["footprints"]) | _unnamed(new["board"]["footprints"])
    po = {r: p for r, p in old["parts"].items() if r not in unnamed}
    pn = {r: p for r, p in new["parts"].items() if r not in unnamed}
    changed = {}
    for ref in sorted(po.keys() & pn.keys()):
        diff = [[k, po[ref].get(k, ""), pn[ref].get(k, "")] for k in sorted((po[ref].keys() | pn[ref].keys()) - {"side"})
                if po[ref].get(k, "") != pn[ref].get(k, "")]
        if diff:
            changed[ref] = diff

    fo = {f["ref"]: f for f in old["board"]["footprints"] if f["ref"] not in unnamed}
    moved = []
    for f in new["board"]["footprints"]:
        o = fo.get(f["ref"]) if f["ref"] not in unnamed else None
        if not o:
            continue
        what = []
        if o["side"] != f["side"]:
            what.append("to the back" if f["side"] == "B" else "to the front")
        d = ((f["x"] - o["x"]) ** 2 + (f["y"] - o["y"]) ** 2) ** 0.5
        if d > MOVED_MM:
            what.append(f"moved {d:.2f} mm")
        turn = (f["rot"] - o["rot"]) % 360
        if min(turn, 360 - turn) > 0.05:
            what.append(f"turned {turn:g}°")
        if what:
            moved.append([f["ref"], ", ".join(what)])

    # footprints without a reference of their own: the same places, in any order, or not
    def spots(data: dict) -> Counter:
        return Counter((f["side"], round(f["x"], 2), round(f["y"], 2), round(f["rot"] % 360, 1))
                       for f in data["board"]["footprints"] if f["ref"] in unnamed)
    so, sn = spots(old), spots(new)
    if so != sn:
        moved.append(["(no reference)", f"{max(sum((sn - so).values()), sum((so - sn).values()))} placed differently"])

    # connections: each new net against the old net most of its pads were on; the pads of parts
    # added or removed, or without a reference of their own, are left out (the parts are listed)
    kept = po.keys() & pn.keys()
    old_pad, new_pad = _pads(old, kept), _pads(new, kept)
    old_sets: dict[str, set] = {}
    for p, n in old_pad.items():
        old_sets.setdefault(n, set()).add(p)
    new_sets: dict[str, set] = {}
    for p, n in new_pad.items():
        new_sets.setdefault(n, set()).add(p)
    rewired, renamed, added_nets, matched = [], [], [], {}
    for name, pads in sorted(new_sets.items()):
        votes = Counter(old_pad[p] for p in pads if p in old_pad)
        if not votes:
            added_nets.append(name)
            continue
        was = votes.most_common(1)[0][0]
        matched.setdefault(was, name)
        joined, left = sorted(pads - old_sets[was]), sorted(old_sets[was] - pads)
        if joined or left:
            rewired.append([name, joined, left] + ([was] if was != name else []))
        elif was != name and not (_auto_name(was) and _auto_name(name)):
            renamed.append([was, name])
    removed_nets = sorted(n for n in old_sets if n not in matched)

    routing = []
    if old["board"].get("copper") and new["board"].get("copper"):
        oi = {n: i for i, n in enumerate(old["board"]["nets"])}
        ni = {n: i for i, n in enumerate(new["board"]["nets"])}
        for was, name in sorted(matched.items(), key=lambda kv: kv[1]):
            a, b = _length(old, was, oi), _length(new, name, ni)
            if (a or 0) and (b or 0) and abs(a - b) > ROUTED_MM:
                routing.append([name, round(a, 2), round(b, 2)])
            elif bool(a) != bool(b):
                routing.append([name, round(a or 0, 2), round(b or 0, 2)])

    return {
        "since": old.get("version") or old.get("generated", ""),
        "parts": {"added": sorted(pn.keys() - po.keys(), key=_natural), "removed": sorted(po.keys() - pn.keys(), key=_natural),
                  "changed": changed, "moved": sorted(moved, key=lambda m: _natural(m[0]))},
        "nets": {"rewired": rewired, "renamed": renamed, "added": added_nets, "removed": removed_nets},
        "routing": routing,
    }


def _natural(s: str) -> list:
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]


def is_empty(ch: dict) -> bool:
    p, n = ch["parts"], ch["nets"]
    return not (p["added"] or p["removed"] or p["changed"] or p["moved"] or n["rewired"] or n["renamed"]
                or n["added"] or n["removed"] or ch["routing"])


def markdown(ch: dict, limit: int = 25) -> str:
    """The changes as Markdown for release notes (long lists cut at `limit`)."""
    def cut(items: list) -> str:
        more = f", and {len(items) - limit} more" if len(items) > limit else ""
        return ", ".join(items[:limit]) + more

    def show(v: str) -> str:
        return f"`{v}`" if v else "(empty)"

    def count(n: int, one: str, many: str) -> str:
        return f"{n} {one if n == 1 else many}"

    p, n = ch["parts"], ch["nets"]
    out = [f"### Changes since {ch['since']}" if ch["since"] else "### Changes", ""]
    if is_empty(ch):
        return "\n".join(out + ["No changes in parts, connections or routing.", ""])
    if p["added"]:
        out.append(f"- **{count(len(p['added']), 'part', 'parts')} added:** {cut(p['added'])}")
    if p["removed"]:
        out.append(f"- **{count(len(p['removed']), 'part', 'parts')} removed:** {cut(p['removed'])}")
    if p["changed"]:
        out.append(f"- **{count(len(p['changed']), 'part', 'parts')} changed:**")
        for ref, diff in list(p["changed"].items())[:limit]:
            out.append(f"  - {ref}: " + "; ".join(f"{k} {show(a)} → {show(b)}" for k, a, b in diff))
        if len(p["changed"]) > limit:
            out.append(f"  - and {len(p['changed']) - limit} more")
    if n["rewired"]:
        out.append(f"- **{count(len(n['rewired']), 'net connects', 'nets connect')} differently:**")
        for name, joined, left, *was in n["rewired"][:limit]:
            parts = ([f"now also {cut(joined)}"] if joined else []) + ([f"no longer {cut(left)}"] if left else [])
            out.append(f"  - `{name}`" + (f" (was `{was[0]}`)" if was else "") + ": " + "; ".join(parts))
        if len(n["rewired"]) > limit:
            out.append(f"  - and {len(n['rewired']) - limit} more")
    if n["added"]:
        out.append(f"- **{count(len(n['added']), 'new net', 'new nets')}:** {cut([f'`{x}`' for x in n['added']])}")
    if n["removed"]:
        out.append(f"- **{count(len(n['removed']), 'net', 'nets')} gone:** {cut([f'`{x}`' for x in n['removed']])}")
    if n["renamed"]:
        out.append(f"- **{count(len(n['renamed']), 'net', 'nets')} renamed** (same connections): "
                   + cut([f"`{a}` → `{b}`" for a, b in n["renamed"]]))
    if p["moved"]:
        out.append(f"- **{count(len(p['moved']), 'part', 'parts')} moved on the board:** {cut([f'{r} ({w})' for r, w in p['moved']])}")
    if ch["routing"]:
        out.append(f"- **{count(len(ch['routing']), 'net', 'nets')} routed differently:** "
                   + cut([f"`{x}` {a:.1f} → {b:.1f} mm" for x, a, b in ch["routing"]]))
    return "\n".join(out + [""])


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    sys.stdout.reconfigure(encoding="utf-8")
    print(markdown(compare(read_atlas(Path(sys.argv[1])), read_atlas(Path(sys.argv[2])))))


if __name__ == "__main__":
    main()
