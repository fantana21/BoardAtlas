"""The board in 3D: KiCad's glTF export made into the viewer's compact form, read back the way
the viewer reads it."""
import json
import math
import struct

from boardatlas import viewer
from boardatlas.viewer import compact_3d


def glb(doc: dict, data: bytes) -> bytes:
    text = json.dumps(doc).encode()
    text += b" " * (-len(text) % 4)
    data += b"\0" * (-len(data) % 4)
    body = struct.pack("<II", len(text), 0x4E4F534A) + text + struct.pack("<II", len(data), 0x004E4942) + data
    return struct.pack("<4sII", b"glTF", 2, 12 + len(body)) + body


def read_back(b: bytes):
    """As the viewer reads it (Board3D.tsx): the pieces and where each is placed."""
    magic, version, nc, npc, nm, npl = struct.unpack_from("<4s5I", b, 0)
    assert (magic, version) == (b"BA3D", 4)
    at = 24 + 4 * nc
    pieces = []
    for _ in range(npc):
        nv, ni, colour, small = struct.unpack_from("<4I", b, at)
        lo, step = struct.unpack_from("<3f", b, at + 16), struct.unpack_from("<3f", b, at + 28)
        at += 40
        steps = struct.unpack_from(f"<{nv * 3}H", b, at)
        at += 6 * nv
        at += -at % 4
        coded = struct.unpack_from(f"<{ni}{'H' if small else 'I'}", b, at)
        at += ni * (2 if small else 4)
        at += -at % 4
        q, pos = [0, 0, 0], []
        for i, s in enumerate(steps):
            q[i % 3] = (q[i % 3] + s) & 0xFFFF
            pos.append(lo[i % 3] + q[i % 3] * step[i % 3])
        idx, top = [], -1
        for z in coded:
            v = (-(z + 1) // 2 if z % 2 else z // 2) + top + 1
            idx.append(v)
            top = max(top, v)
        pieces.append((pos, idx, colour))
    matrices = [struct.unpack_from("<12f", b, at + 48 * i) for i in range(nm)]
    at += 48 * nm
    placements = [struct.unpack_from("<4I", b, at + 16 * i) for i in range(npl)]
    assert at + 16 * npl == len(b)
    return pieces, matrices, placements


def test_compact_3d():
    # a 1 x 1 mm square (two triangles) used by two resistors, and a board 30 x 20 mm, in metres
    square = [0, 0, 0, 0.001, 0, 0, 0.001, 0, 0.001, 0, 0, 0.001]
    board = [0, 0, 0, 0.03, 0, 0, 0.03, 0, 0.02, 0, 0, 0.02]
    idx = [0, 1, 2, 0, 2, 3]
    data = struct.pack("<12f", *square) + struct.pack("<12f", *board) + struct.pack("<6H", *idx)
    doc = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [
            {"children": [1, 2, 3, 4, 5]},
            {"name": "R1", "mesh": 0, "translation": [0.01, 0.0016, 0.005]},
            {"name": "R2", "mesh": 0, "translation": [0.02, 0.0016, 0.005]},
            {"name": "=>[0:1:1:9]", "mesh": 1},  # the board: no reference, as big as the board
            {"name": "=>[0:1:1:10]", "mesh": 0, "translation": [0.015, 0.0016, 0.012]},  # unnamed, where C1 is
            {"name": "=>[0:1:1:11]", "mesh": 0, "translation": [0.026, 0.0016, 0.015]},  # over the loose pads of J3
        ],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 2, "material": 0}]},
                   {"primitives": [{"attributes": {"POSITION": 1}, "indices": 2, "material": 1}]}],
        "materials": [{"pbrMetallicRoughness": {"baseColorFactor": [0.1, 0.1, 0.1, 1]}},
                      {"pbrMetallicRoughness": {"baseColorFactor": [0.2, 0.5, 0.2, 1]}}],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": 4, "type": "VEC3", "min": [0, 0, 0], "max": [0.001, 0, 0.001]},
            {"bufferView": 1, "componentType": 5126, "count": 4, "type": "VEC3", "min": [0, 0, 0], "max": [0.03, 0, 0.02]},
            {"bufferView": 2, "componentType": 5123, "count": 6, "type": "SCALAR"},
        ],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 48}, {"buffer": 0, "byteOffset": 48, "byteLength": 48},
                        {"buffer": 0, "byteOffset": 96, "byteLength": 12}],
        "buffers": [{"byteLength": 108}],
    }
    footprints = [{"ref": "R1", "x": 10, "y": 5}, {"ref": "R2", "x": 20, "y": 5}, {"ref": "C1", "x": 15, "y": 12},
                  {"ref": "J3", "x": 25, "y": 14, "box": [24, 13, 29, 17], "loose": [[25, 14, 0], [26, 14, 0]]}]
    out = compact_3d(glb(doc, data), footprints, [0, 0, 30, 20])
    pieces, matrices, placements = read_back(out)
    assert len(pieces) == 2  # the square once, though placed four times; the board
    by_part = {part: (piece, where, flags) for piece, where, part, flags in placements}
    assert set(by_part) == {1, 2, 3, 4, 0}  # R1, R2, C1 (found where it sits), J3 and the board
    assert by_part[0][2] == 1 and all(by_part[p][2] == 0 for p in (1, 2, 3, 4))
    # in mm: R2's square from (20, 5) to (21, 6) in x and z, at the board's top (1.6 mm)
    pos, faces, _ = pieces[by_part[2][0]]
    m = matrices[by_part[2][1]]
    world = [(m[0] * x + m[3] * y + m[6] * z + m[9], m[1] * x + m[4] * y + m[7] * z + m[10], m[2] * x + m[5] * y + m[8] * z + m[11])
             for x, y, z in zip(pos[0::3], pos[1::3], pos[2::3])]
    assert all(abs(a - b) < 1e-3 for p, q in zip(world, [(20, 1.6, 5), (21, 1.6, 5), (21, 1.6, 6), (20, 1.6, 6)]) for a, b in zip(p, q))
    assert faces == idx
    assert len(out) < 1000


BOARD = """(kicad_pcb
\t(general (thickness 1.6))
\t(layers (0 "F.Cu" signal) (4 "In1.Cu" signal "GND PLANE") (6 "In2.Cu" signal) (2 "B.Cu" signal))
\t(setup {stackup})
\t(gr_rect (start 0 0) (end 20 10) (layer "Edge.Cuts"))
\t(segment (start 1 1) (end 5 1) (width 0.2) (layer "F.Cu") (net "A"))
\t(segment (start 5 1) (end 9 1) (width 0.1) (layer "In2.Cu") (net "A"))
\t(arc (start 9 1) (mid 10 2) (end 9 3) (width 0.1) (layer "In2.Cu") (net "A"))
\t(via (at 5 1) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "A"))
\t(via buried (at 9 3) (size 0.4) (drill 0.2) (layers "In1.Cu" "In2.Cu") (net "A"))
)
"""


def test_inner_copper(tmp_path):
    """The inner layers' tracks and which layers a via joins, for the see-through board."""
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text(BOARD.format(stackup=""), encoding="utf-8")
    inner = viewer.load_board(pcb)["inner"]
    assert inner["tracks"] == [[0, 2, 5, 1, 9, 1, 0.1], [0, 2, 9, 1, 10, 2, 0.1], [0, 2, 10, 2, 9, 3, 0.1]]
    assert inner["spans"] == [[1, 1, 2]]  # the buried one; the other goes all the way through
    assert inner["depths"] == [0, 0.3333, 0.6667, 1]  # no stackup: evenly spaced
    layers = [("F.Cu", 0.04), ("dielectric 1", 0.16), ("In1.Cu", 0.04), ("dielectric 2", 1.12), ("In2.Cu", 0.04), ("dielectric 3", 0.16), ("B.Cu", 0.04)]
    pcb.write_text(BOARD.format(stackup="(stackup " + " ".join(f'(layer "{n}" (thickness {t}))' for n, t in layers) + ")"), encoding="utf-8")
    assert viewer.load_board(pcb)["inner"]["depths"] == [0, 0.1282, 0.8718, 1]
    pcb.write_text("\n".join(x for x in BOARD.format(stackup="").splitlines() if "In2" not in x or "layers (0" in x), encoding="utf-8")
    assert viewer.load_board(pcb)["inner"] is None


def test_bare_board(tmp_path):
    pcb = tmp_path / "b.kicad_pcb"
    pcb.write_text('(kicad_pcb (footprint "A" (model "${KICAD9_3DMODEL_DIR}/x.step" (offset (xyz 0 0 0)))) (footprint "B" (model "C:/a \\"b\\".wrl")))', encoding="utf-8")
    text = viewer.bare_board(pcb, tmp_path).read_text(encoding="utf-8")
    assert text.count('(model "no-model"') == 2 and "x.step" not in text and ".wrl" not in text
    pcb.write_text("(kicad_pcb)", encoding="utf-8")
    assert viewer.bare_board(pcb, tmp_path) is None


def test_the_balls_of_a_bga_are_drawn_coarser():
    def ball(x: float, z: float, n: int = 12) -> tuple[list, list]:  # n x n faces, each with corners of its own
        point = lambda i, j: (x + 0.3 * math.sin(math.pi * i / n) * math.cos(2 * math.pi * (j % n) / n), 0.3 * math.cos(math.pi * i / n),
                              z + 0.3 * math.sin(math.pi * i / n) * math.sin(2 * math.pi * (j % n) / n))
        pos = [v for i in range(n) for j in range(n) for p in ((i, j), (i, j + 1), (i + 1, j), (i + 1, j + 1)) for v in point(*p)]
        return pos, [4 * k + v for k in range(n * n) for v in (0, 1, 2, 1, 3, 2)]
    pos, idx = [-9, 1, -9, 9, 1, -9, 9, 1, 9], [0, 1, 2]  # the package over them, here one face
    for k in range(100):
        p, i = ball(k % 10, k // 10)
        idx += [v + len(pos) // 3 for v in i]
        pos += p
    assert len(idx) == 3 + 100 * 144 * 6
    small, faces = viewer.coarser_balls(pos, idx)
    assert len(faces) == 3 + 100 * 32 * 3 and small[:9] == pos[:9]
    assert max(faces) < len(small) // 3
    for k in range(3):  # where they were
        assert abs(min(small[9 + k::3]) - min(pos[9 + k::3])) < 0.05 and abs(max(small[9 + k::3]) - max(pos[9 + k::3])) < 0.05
    a, b, c = (small[9 + v * 3:12 + v * 3] for v in (0, *(f - 3 for f in faces[4:6])))  # the first face looks up, outwards
    u, w = [b[k] - a[k] for k in range(3)], [c[k] - a[k] for k in range(3)]
    assert u[2] * w[0] - u[0] * w[2] > 0
    assert viewer.coarser_balls(pos[:9 + 12 * 144 * 50], idx[:3 + 50 * 144 * 6])[1] == idx[:3 + 50 * 144 * 6]  # too few
