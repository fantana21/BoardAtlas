"""Parts without a 3D model get KiCad's model of the same package, found by size, pins and pitch."""
import pytest

from boardatlas import packages, viewer


def rows(n: int, pitch: float, reach: float, w: float = 1.5, h: float = 0.4) -> list:
    """The pads of a package with two rows, as KiCad has them: pin 1 at the top left, then around."""
    half, top = n // 2, -(n // 2 - 1) * pitch / 2
    return [(str(i + 1), -reach, top + i * pitch, w, h) for i in range(half)] \
        + [(str(half + i + 1), reach, -top - i * pitch, w, h) for i in range(half)]


def turned(pads: list, angle: int) -> list:
    """The same pads, the part turned counter-clockwise as seen."""
    return [(p[0], *packages._turn(p[1], p[2], angle), *((p[4], p[3]) if angle % 180 else p[3:])) for p in pads]


def picked(*args, **kw):
    fit = packages.fit(*args, **kw)
    return fit and (fit.path.split("/")[1].removesuffix(".step"), fit.angle)


def two(apart: float, w: float, h: float, names: str = "12") -> list:
    return [(names[0], -apart / 2, 0, w, h), (names[1], apart / 2, 0, w, h)]


def test_chips():
    small, large = two(1.0, 0.6, 0.6), two(3.0, 1.2, 2.6)
    assert picked("CAPC1005X06N", "IC", small, None) == ("C_0402_1005Metric", 0)  # IPC's name says what it is
    assert picked("RESC1005X40N", "R", small, None) == ("R_0402_1005Metric", 0)
    assert picked("RES_SM0402_N", "R", small, None) == ("R_0402_1005Metric", 0)
    assert picked("X", "L", small, (1.0, 0.5)) == ("L_0402_1005Metric", 0)  # by its outline
    assert picked("X", "L", small, None) is None  # nothing says how large it is
    assert picked("CAPC3225X25N", "C", large, None) == ("C_1210_3225Metric", 0)
    assert picked("CAPC3225X25N", "C", small, None) is None  # its pads say otherwise
    assert picked("CAPMP3528X200N", "C", two(3.0, 1.6, 2.4), None) == ("CP_EIA-3528-21_Kemet-B", 0)
    assert picked("X", "C", two(3.0, 1.6, 2.4), (3.5, 2.8)) == ("CP_EIA-3528-21_Kemet-B", 0)
    # upright, and with the cathode on the right: KiCad has it on the left
    for angle in (90, 180, 270):
        assert picked("X", "LED", turned(two(1.5, 0.8, 0.9), angle), (1.6, 0.8) if angle == 180 else (0.8, 1.6)) == ("LED_0603_1608Metric", angle)
    assert picked("X", "D", two(4.0, 2.0, 2.0, "AK"), (4.3, 2.6)) == ("D_SMA", 180)
    assert picked("TR", "D", two(4.6, 2.2, 2.4), (5.0, 2.52)) == ("D_SMA", 0) and picked("DIOC5025X10N", "D", two(4.6, 1.2, 2.4), None)[0].startswith("D_2010")
    assert picked("D_MiniMELF", "D", two(3.4, 1.2, 1.6), (3.3, 1.6)) is None  # round


@pytest.mark.parametrize("angle", [0, 90, 180, 270])
def test_packages_with_pins(angle):
    def turn(pads, w, l, name="X", **kw):
        return picked(name, "IC", turned(pads, angle), (l, w) if angle % 180 else (w, l), **kw)
    assert turn(rows(8, 0.65, 2.85), 4.4, 3) == ("TSSOP-8_4.4x3mm_P0.65mm", angle)
    assert turn(rows(16, 1.27, 4.7, 2, 0.6), 7.5, 10.3) == ("SOIC-16W_7.5x10.3mm_P1.27mm", angle)
    # a pad under it, also as a mere dot
    for under in (("11", 0, 0, 1.65, 2.4), ("11", 0, 0, 0.03, 0.03)):
        name, at = turn([*rows(10, 0.5, 1.4, 0.6, 0.24), under], 3, 3)
        assert "-10-1EP_3x3mm_P0.5mm" in name and at == angle
    assert turn([("1", -1.1, -0.95, 1, 0.6), ("2", -1.1, 0.95, 1, 0.6), ("3", 1.1, 0, 1, 0.6)], 1.3, 2.9) == ("SOT-23", angle)
    side = [[(str(8 * s + i + 1), *packages._turn(-2.45, -1.75 + 0.5 * i, 90 * s), *((0.25, 0.8) if s % 2 else (0.8, 0.25)))
             for i in range(8)] for s in range(4)]
    name, at = turn(sum(side, []), 5, 5)
    assert "QFN-32_" in name and "5x5mm_P0.5mm" in name and at == angle
    balls = [(f"{'ABCDEFGHJKLMNPRT'[r]}{c + 1}", c - 7.5, r - 7.5, 0.4, 0.4) for r in range(16) for c in range(16)]
    assert turn(balls, 17, 17) == ("BGA-256_17.0x17.0mm_Layout16x16_P1.0mm_Ball0.5mm_Pad0.4mm_NSMD", angle)


@pytest.mark.parametrize("angle", [0, 90, 180, 270])
def test_transistors(angle):
    """SOT and TO packages: known by their pads, with the outline around the body or the leads too."""
    def turn(pads, w, l, family="IC"):
        return picked("X", family, turned(pads, angle), (l, w) if angle % 180 else (w, l))
    three = [("1", -1.1, -0.95, 1, 0.6), ("2", -1.1, 0.95, 1, 0.6), ("3", 1.1, 0, 1, 0.6)]
    five = [p for p in rows(6, 0.95, 1.2, 1.2, 0.6) if p[0] != "5"]
    five = [*five[:3], ("4", *five[3][1:]), ("5", *five[4][1:])]
    assert turn(three, 1.3, 2.9)[0] == "SOT-23" and turn(three, 2.6, 2.9)[0].startswith("SOT-23")
    assert turn(five, 1.6, 2.9) == ("SOT-23-5", angle)
    assert turn(rows(6, 0.95, 1.25, 1.2, 0.6), 1.6, 2.9) == ("SOT-23-6", angle)
    assert turn(rows(6, 0.65, 1.1, 0.9, 0.4), 2.1, 2.0) == ("SOT-363_SC-70-6", angle)  # not a WSON of 2 x 2 mm
    assert turn([("1", -3.2, -2.3, 1.5, 1), ("2", -3.2, 0, 1.5, 1), ("3", -3.2, 2.3, 1.5, 1), ("4", 3.2, 0, 1.5, 3.3)], 8.1, 6.9) == ("SOT-223", angle)
    # its tab is much larger than its pins, and is one of them
    dpak = [("1", -4.2, -2.28, 2.2, 1.2), ("3", -4.2, 2.28, 2.2, 1.2), ("4", 2.1, 0, 5.8, 6.4)]
    assert turn(dpak, 9.98, 6.5) == ("TO-252-2", angle)
    # the pads of an array, a filter or a connector can look the same
    assert turn(rows(8, 0.5, 0.74, 0.5, 0.3), 1.2, 2.1, "R") is None
    assert turn(three, 1.3, 2.9, "J") is None


def test_outlines_around_the_leads():
    assert picked("X", "IC", rows(16, 0.65, 2.85), (6.4, 5)) == ("TSSOP-16_4.4x5mm_P0.65mm", 0)
    assert picked("X", "IC", rows(16, 0.65, 2.85), (9, 5)) is None  # past the pads: something else


def test_only_what_fits():
    pads = rows(8, 0.65, 2.85)
    assert picked("X", "IC", pads, (4.4, 6)) is None  # another length
    assert picked("X", "IC", rows(8, 0.8, 2.85), (4.4, 3)) is None  # another pitch
    assert picked("X", "IC", pads, None) is None and picked("*TSSOP8", "IC", pads, None) == ("TSSOP-8_4.4x3mm_P0.65mm", 0)
    zigzag = [(str(i + 1), *p[1:]) for i, p in enumerate(sorted(pads, key=lambda p: (p[2], p[1])))]
    assert picked("X", "IC", zigzag, (4.4, 3)) is None  # numbered like a connector


def test_through_hole_packages_have_pin_1_at_the_origin():
    pads = rows(8, 2.54, 3.81, 1.6, 1.6)
    fit = packages.fit("X", "IC", turned(pads, 90), (9.3, 6.35), True)
    assert fit == ("Package_DIP.3dshapes/DIP-8_W7.62mm.step", 90, -3.81, 3.81)
    assert packages.fit("X", "IC", pads, (15, 10), True) is None  # a relay


def test_on_the_board(tmp_path, monkeypatch):
    """Turned, on both sides, and the simple body where KiCad's model is not there."""
    lib = tmp_path / "lib"
    for path in ("Package_SO.3dshapes/TSSOP-8_4.4x3mm_P0.65mm.step", "Diode_SMD.3dshapes/D_0603_1608Metric.step"):
        (lib / path).parent.mkdir(parents=True)
        (lib / path).write_text("ISO-10303-21;")
    monkeypatch.setattr(viewer, "model_dirs", lambda: [lib])

    def part(ref, layer, pads, body, at="10 20 30", functions=()):
        # as in the file: a bottom part's pads are mirrored, and a pad's angle has the part's in it
        m = -1 if layer == "B" else 1
        w, l = body[0] / 2, body[1] / 2
        return (f'\t(footprint "Lib:X" (layer "{layer}.Cu") (at {at}) (attr smd)\n\t\t(property "Reference" "{ref}")\n'
                f'\t\t(fp_rect (start {1 - w} {-l}) (end {1 + w} {l}) (layer "{layer}.Fab"))\n' + "".join(
                    f'\t\t(pad "{p[0]}" smd rect (at {p[1] + 1} {p[2] * m} {at.split()[2]}) (size {p[3]} {p[4]}) (layers "{layer}.Cu")'
                    + (f' (pinfunction "{functions[i]}")' if functions else "") + ")\n" for i, p in enumerate(pads)) + "\t)\n")
    pcb = tmp_path / "b.kicad_pcb"
    chip = turned(rows(8, 0.65, 2.85), 90)
    pcb.write_text("(kicad_pcb\n" + part("U1", "F", chip, (3, 4.4)) + part("U2", "B", chip, (3, 4.4))
                   + part("D1", "F", two(1.5, 0.8, 0.9), (1.6, 0.8), functions=("A", "K")) + part("R1", "F", two(1.5, 0.8, 0.9), (1.6, 0.8))
                   + ")\n", encoding="utf-8")
    standins: list = []
    out, added, standard = viewer.populated_board(pcb, tmp_path, standins)
    assert (added, standard) == (4, 3) and [s[0] for s in standins] == ["U1", "U2", "D1", "R1"]
    models = [m for fp in viewer.children(viewer.parse_sexpr(out.read_text(encoding="utf-8")), "footprint") for m in viewer.children(fp, "model")]
    got = [(m[1].split("/")[-1], [float(v) for v in viewer.child(viewer.child(m, "offset"), "xyz")[1:]],
            float(viewer.child(viewer.child(m, "rotate"), "xyz")[3])) for m in models]
    assert got[0] == ("TSSOP-8_4.4x3mm_P0.65mm.step", [1, 0, 0], -90) == got[1]
    assert got[2] == ("D_0603_1608Metric.step", [1, 0, 0], -180)  # its cathode is on the right
    assert got[3][0].endswith(".wrl") and got[3][2] == 0


def test_the_list_is_whole():
    known, paths, shapes = packages.library()
    assert len(known) > 400 and len(paths) > 600
    assert {"SOT-23", "SOT-23-5", "SOT-23-6", "SOT-223", "SOT-323_SC-70", "SOT-89-3", "SOT-143", "TO-252-2", "TO-263-2"} \
        <= {s.path.split("/")[1].removesuffix(".step") for s in shapes}
    for kind, (folder, letter) in packages.CHIP_KINDS.items():
        assert f"{folder}.3dshapes/{letter}_0603_1608Metric.step" in paths, kind
