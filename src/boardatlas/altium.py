"""Which parts an Altium project leaves unfitted: its variants (assembly options), read from the
.PrjPcb. A design converted from Altium to KiCad loses them, so its atlas shows every part as
fitted; fit() puts them back into an atlas's data, as KiCad's own "dnp" (do not populate).

    [ProjectVariant1]
    Description=Default
    Variation1=Designator=R24|UniqueId=\\ABC\\DEF|Kind=1|AlternatePart=      # 1: not fitted
    Variation2=Designator=R56|UniqueId=\\ABC\\GHI|Kind=0|AlternatePart=      # 0: other parameters
    ParamVariation1=ParameterName=Value|VariantValue=DNI
    ParamDesignator1=R56
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

NOT_FITTED, ALTERNATE = "1", "2"  # Kind
# values people write on a part they do not want fitted, instead of leaving it out
_LEFT_OUT = re.compile(r"(DNI|DNP|DNF|DNM|NF|NP|N/?A|not (fitted|populated|placed|mounted))", re.I)


@dataclass
class Variant:
    name: str
    not_fitted: list[str] = field(default_factory=list)
    notes: dict[str, str] = field(default_factory=dict)  # parts it changes in another way: what
    doubtful: list[str] = field(default_factory=list)  # fitted, but with a value like DNI


def _fields(text: str) -> dict[str, str]:
    return {k: v.strip() for k, _, v in (part.partition("=") for part in text.split("|"))}


def read_variants(text: str) -> list[Variant]:
    """The variants in the text of a .PrjPcb, in the order of the file."""
    out: list[Variant] = []
    for section in re.split(r"^(?=\[)", text.replace("\r", ""), flags=re.M):
        if not re.match(r"\[ProjectVariant\d+\]", section):
            continue
        lines = dict(line.partition("=")[::2] for line in section.split("\n")[1:] if "=" in line)
        v = Variant(lines.get("Description", "").strip() or f"Variant {len(out) + 1}")
        for key, value in lines.items():
            if re.fullmatch(r"Variation\d+", key):
                f = _fields(value)
                ref = f.get("Designator", "")
                if f.get("Kind") == NOT_FITTED:
                    v.not_fitted.append(ref)
                elif f.get("Kind") == ALTERNATE:
                    v.notes[ref] = f"another part: {f.get('AlternatePart') or 'not named'}"
        for key, value in lines.items():
            n = re.fullmatch(r"ParamVariation(\d+)", key)
            ref = lines.get(f"ParamDesignator{n.group(1)}", "").strip() if n else ""
            if not ref or ref in v.not_fitted:
                continue
            f = _fields(value)
            said = f"{f.get('ParameterName', '')}={f.get('VariantValue', '')}"
            v.notes[ref] = "; ".join(filter(None, (v.notes.get(ref), said)))
            if _LEFT_OUT.fullmatch(f.get("VariantValue", "")) and ref not in v.doubtful:
                v.doubtful.append(ref)
        out.append(v)
    return out


def fit(data: dict, variants: list[Variant], name: str = "", source: str = "") -> dict:
    """Mark the parts a variant leaves out in an atlas's data (part["dnp"] = "yes"), and say so in
    data["fitting"]. Without a name the project's only variant is meant; a project without variants
    fits every part."""
    if name:
        chosen = next((v for v in variants if v.name.lower() == name.lower()), None)
        if chosen is None:
            raise ValueError(f"no variant {name!r} (variants: {', '.join(v.name for v in variants) or 'none'})")
    elif len(variants) > 1:
        raise ValueError(f"several variants, name one: {', '.join(v.name for v in variants)}")
    else:
        chosen = variants[0] if variants else Variant("")
    parts = data["parts"]
    for ref in chosen.not_fitted:
        if ref in parts:
            parts[ref]["dnp"] = "yes"
    data["fitting"] = {
        "variant": chosen.name, "source": source,
        "not_fitted": sum(1 for r in set(chosen.not_fitted) if r in parts),
        "doubtful": [r for r in chosen.doubtful if r in parts],
        "notes": {r: n for r, n in chosen.notes.items() if r in parts},
        "unknown": [r for r in chosen.not_fitted if r not in parts],  # the variant's list is older than the design
    }
    return data["fitting"]
