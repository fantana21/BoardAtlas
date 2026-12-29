// The 3D data of a page (the compact form the boardatlas command writes; KiCad's glTF in pages of
// 0.3.0), read into meshes and where each is placed. Shared by the 3D view and by what is printed on
// the parts (marking.ts); see parts3d.ts for where it comes from.
import type { Model } from "./data";

// ---------------------------------------------------------------------------- small matrix maths
export type M4 = Float32Array;
export const ident = (): M4 => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
export function mul(a: M4, b: M4): M4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
export function trs(t?: number[], q?: number[], s?: number[]): M4 {
  const [x, y, z, w] = q ?? [0, 0, 0, 1], [sx, sy, sz] = s ?? [1, 1, 1];
  const m = new Float32Array([
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t?.[0] ?? 0, t?.[1] ?? 0, t?.[2] ?? 0, 1,
  ]);
  return m;
}
export function perspective(fovy: number, aspect: number, near: number, far: number): M4 {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
export type V3 = [number, number, number];
export const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// ---------------------------------------------------------------------------- glTF
interface Gltf {
  nodes: { name?: string; mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] }[];
  meshes: { primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[] }[];
  accessors: { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string; min?: number[]; max?: number[] }[];
  bufferViews: { byteOffset?: number; byteLength: number; byteStride?: number }[];
  materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicFactor?: number } }[];
  scenes: { nodes: number[] }[];
  scene?: number;
}
export function parseGlb(buf: ArrayBuffer): { json: Gltf; bin: Uint8Array } {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("not a glTF file");
  let off = 12, json: Gltf | null = null, bin: Uint8Array | null = null;
  while (off + 8 <= buf.byteLength) {
    const len = dv.getUint32(off, true), type = dv.getUint32(off + 4, true);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, off + 8, len)));
    else if (type === 0x004e4942) bin = new Uint8Array(buf, off + 8, len);
    off += 8 + len;
  }
  if (!json || !bin) throw new Error("incomplete glTF file");
  return { json, bin };
}

const SIZES: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** Normals of a mesh from its faces: smooth where faces share vertices, sharp where they don't. */
export function faceNormals(P: ArrayLike<number>, I: ArrayLike<number>): Float32Array {
  const N = new Float32Array(P.length);
  for (let t = 0; t + 2 < I.length; t += 3) {
    const i0 = I[t] * 3, i1 = I[t + 1] * 3, i2 = I[t + 2] * 3;
    const f = cross([P[i1] - P[i0], P[i1 + 1] - P[i0 + 1], P[i1 + 2] - P[i0 + 2]], [P[i2] - P[i0], P[i2 + 1] - P[i0 + 1], P[i2 + 2] - P[i0 + 2]]);
    for (const v of [i0, i1, i2]) for (let k = 0; k < 3; k++) N[v + k] += f[k];
  }
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= l;
    N[i + 1] /= l;
    N[i + 2] /= l;
  }
  return N;
}

export type Source = { compact: ArrayBuffer } | { glb: { json: Gltf; bin: Uint8Array } };

/** A mesh and where it stands (matrix, to mm: y up, x and z as the board's x and y). Parts of the
 * same kind share their mesh. */
export interface Placed {
  pos: ArrayLike<number>;
  nrm: ArrayLike<number> | null;
  idx: ArrayLike<number> | null; // null: every three points are a triangle
  m: M4;
  rgb: number[]; // sRGB bytes
  part: number; // footprint index + 1, 0: none
  board: boolean;
  standin: boolean;
}

/** All meshes of the 3D data, plus the stand-in boxes, and the board's top and bottom height. */
export interface Scene {
  placed: Placed[];
  boardTop: number;
  boardBottom: number;
}

export function readScene(model: Model, source: Source): Scene {
  const b = model.data.board;
  const placed: Placed[] = [];
  let boardTop = -Infinity, boardBottom = Infinity;
  const place = (pos: ArrayLike<number>, nrm: ArrayLike<number> | null, idx: ArrayLike<number> | null, m: M4, rgb: number[], part: number, board: boolean, standin = false) => {
    placed.push({ pos, nrm, idx, m, rgb, part, board, standin });
    if (board)
      for (let i = 0; i < pos.length; i += 3) {
        const y = m[1] * pos[i] + m[5] * pos[i + 1] + m[9] * pos[i + 2] + m[13];
        boardTop = Math.max(boardTop, y);
        boardBottom = Math.min(boardBottom, y);
      }
  };

  if ("compact" in source) {
    // the compact form (compact_3d in viewer.py): pieces once, then where each is placed
    const dv = new DataView(source.compact);
    let at = 0;
    const u32 = () => ((at += 4), dv.getUint32(at - 4, true));
    const f32 = () => ((at += 4), dv.getFloat32(at - 4, true));
    const pad = () => (at += (4 - (at % 4)) % 4);
    if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== "BA3D") throw new Error("not BoardAtlas 3D data");
    at = 4;
    const version = u32();
    if (version !== 4) throw new Error(`its 3D data (form ${version}) is newer than this viewer`);
    const nc = u32(), np = u32(), nm = u32(), npl = u32();
    const colours: number[][] = [];
    for (let i = 0; i < nc; i++, at += 4) colours.push([dv.getUint8(at), dv.getUint8(at + 1), dv.getUint8(at + 2)]);
    const kept: { pos: Float32Array; nrm: Float32Array; idx: Uint32Array; colour: number }[] = [];
    for (let k = 0; k < np; k++) {
      const nv = u32(), ni = u32(), colour = u32(), small = u32();
      const lo = [f32(), f32(), f32()], step = [f32(), f32(), f32()];
      const pos = new Float32Array(nv * 3), q = [0, 0, 0];
      for (let i = 0; i < nv * 3; i++, at += 2) {
        const a = i % 3;
        q[a] = (q[a] + dv.getUint16(at, true)) & 0xffff;
        pos[i] = lo[a] + q[a] * step[a];
      }
      pad();
      const idx = new Uint32Array(ni);
      let top = -1;
      for (let i = 0; i < ni; i++) {
        const z = small ? dv.getUint16(at, true) : dv.getUint32(at, true);
        at += small ? 2 : 4;
        const v = (z & 1 ? -((z + 1) / 2) : z / 2) + top + 1;
        idx[i] = v;
        if (v > top) top = v;
      }
      pad();
      kept.push({ pos, nrm: faceNormals(pos, idx), idx, colour });
    }
    const where: M4[] = [];
    for (let i = 0; i < nm; i++) {
      const m = ident();
      for (let c = 0; c < 4; c++) for (let r = 0; r < 3; r++) m[c * 4 + r] = f32();
      where.push(m);
    }
    for (let i = 0; i < npl; i++) {
      const k = u32(), w = u32(), part = u32(), flags = u32();
      const p = kept[k];
      place(p.pos, p.nrm, p.idx, where[w], colours[p.colour], part, (flags & 1) === 1);
    }
  } else {
    const { json, bin } = source.glb;
    const refIndex = new Map(b.footprints.map((f, i) => [f.ref, i]));
    const bboxArea = Math.max((b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]), 1);
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const read = new Map<number, Float32Array | Uint32Array>();
    const accessor = (ai: number): Float32Array | Uint32Array => {
      let out = read.get(ai);
      if (out) return out;
      const a = json.accessors[ai], bv = json.bufferViews[a.bufferView!], size = SIZES[a.type], bytes = BYTES[a.componentType];
      const stride = bv.byteStride || size * bytes, start = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0), float = a.componentType === 5126;
      out = float ? new Float32Array(a.count * size) : new Uint32Array(a.count * size);
      for (let i = 0; i < a.count; i++)
        for (let k = 0; k < size; k++) {
          const o = start + i * stride + k * bytes;
          out[i * size + k] = float ? dv.getFloat32(o, true) : bytes === 4 ? dv.getUint32(o, true) : bytes === 2 ? dv.getUint16(o, true) : dv.getUint8(o);
        }
      read.set(ai, out);
      return out;
    };

    const srgb = (c: number) => Math.round(255 * Math.pow(Math.min(1, Math.max(0, c)), 1 / 2.2));

    const toMm = trs(undefined, undefined, [1000, 1000, 1000]);
    const walk = (ni: number, parent: M4, part: number, board: boolean) => {
      const n = json.nodes[ni];
      const world = mul(parent, n.matrix ? new Float32Array(n.matrix) : trs(n.translation, n.rotation, n.scale));
      if (n.mesh !== undefined)
        for (const p of json.meshes[n.mesh].primitives) {
          if ((p.mode ?? 4) !== 4 || p.attributes.POSITION === undefined) continue;
          const f = json.materials?.[p.material ?? -1]?.pbrMetallicRoughness?.baseColorFactor ?? [0.6, 0.6, 0.6, 1];
          place(accessor(p.attributes.POSITION), p.attributes.NORMAL !== undefined ? accessor(p.attributes.NORMAL) : null,
                p.indices !== undefined ? accessor(p.indices) : null, world, [srgb(f[0]), srgb(f[1]), srgb(f[2])], part, board);
        }
      for (const c of n.children ?? []) walk(c, world, part, board);
    };
    // the scene's top nodes are the parts (named by reference) and the board; a node without a
    // reference is a part if it sits where a footprint is, else the board when it is board-sized
    const fpAt = new Map(b.footprints.map((f, i) => [`${f.x.toFixed(2)},${f.y.toFixed(2)}`, i]));
    const extent = (ni: number): number => {
      let area = 0;
      const visit = (k: number) => {
        const n = json.nodes[k];
        if (n.mesh !== undefined)
          for (const p of json.meshes[n.mesh].primitives) {
            const a = json.accessors[p.attributes.POSITION];
            if (a.min && a.max) area = Math.max(area, (a.max[0] - a.min[0]) * (a.max[2] - a.min[2]) * 1e6);
          }
        (n.children ?? []).forEach(visit);
      };
      visit(ni);
      return area;
    };
    const roots = json.scenes[json.scene ?? 0].nodes;
    const tops = roots.flatMap((r) => (json.nodes[r].mesh === undefined && !refIndex.has(json.nodes[r].name ?? "") ? json.nodes[r].children ?? [] : [r]));
    const r0 = json.nodes[roots[0]];
    const rootMatrix = r0.mesh === undefined && !refIndex.has(r0.name ?? "") ? (r0.matrix ? new Float32Array(r0.matrix) : trs(r0.translation, r0.rotation, r0.scale)) : ident();
    const base = mul(toMm, rootMatrix);
    for (const ni of tops) {
      const n = json.nodes[ni];
      let fp = refIndex.get(n.name ?? "");
      if (fp === undefined && n.translation) fp = fpAt.get(`${(n.translation[0] * 1000).toFixed(2)},${(n.translation[2] * 1000).toFixed(2)}`);
      walk(ni, base, fp === undefined ? 0 : fp + 1, fp === undefined && extent(ni) > bboxArea * 0.4);
    }
  }
  const refIndex = new Map(b.footprints.map((f, i) => [f.ref, i]));
  if (!isFinite(boardTop)) {
    boardTop = b.look?.thickness ?? 1.6;
    boardBottom = 0;
  }
  // stand-ins: a unit box, placed and sized per part (not where KiCad's export brings one already,
  // as KiCad 10's does: two in the same place flicker)
  if (b.standins?.length) {
    const there = new Set(placed.map((p) => p.part));
    const P: number[] = [], N: number[] = [], I: number[] = [];
    const faces: [V3, V3, V3][] = [[[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, 1, 0], [0, 0, -1]], [[0, 1, 0], [0, 0, 1], [1, 0, 0]],
      [[0, -1, 0], [0, 0, -1], [1, 0, 0]], [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]]];
    for (const [n, u, v] of faces) {
      const k = P.length / 3;
      for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        P.push(...[0, 1, 2].map((i) => 0.5 * (n[i] + su * u[i] + sv * v[i])));
        N.push(...n);
      }
      I.push(k, k + 1, k + 2, k, k + 2, k + 3);
    }
    for (const [ref, x, y, lx, ly, h, angle, side, colour] of b.standins) {
      const part = (refIndex.get(ref) ?? -1) + 1;
      if (there.has(part)) continue;
      const a = (angle * Math.PI) / 180, yc = side === "B" ? boardBottom - h / 2 : boardTop + h / 2;
      place(P, N, I, trs([x, yc, y], [0, Math.sin(a / 2), 0, Math.cos(a / 2)], [lx, h, ly]),
            [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16)), part, false, true);
    }
  }
  return { placed, boardTop, boardBottom };
}
