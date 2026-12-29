// The board in 3D: KiCad's 3D export of the board body and the parts' models (window.KV_3D, the
// compact form the boardatlas command writes; window.KV_GLB in pages of 0.3.0, KiCad's glTF;
// gzipped), the board's surface painted from the CAD layers in the board's own colours, and boxes
// for parts without a model. Plain WebGL2, drawn only when something changes; a click picks from an
// ID picture drawn just for that click. Selected nets are painted into a picture per side (once per
// selection), which lights up the board's surface and the leads standing on the net's pads.
import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { hitBoard, hitPad, netHighlight, sideIndex } from "./boardIndex";
import { boxUnion, gunzipBytes, selectBoardNet, selectParts, svgUrl, type Box, type Model, type Selection, type Side } from "./data";
import { padsPath } from "./geom";

export interface Board3DHandle {
  view: (v: "above" | "below" | "fit") => void;
}

declare global {
  interface Window {
    KV_3D?: string; // gzipped, the compact form (see compact_3d in viewer.py)
    KV_GLB?: string; // gzipped glTF (pages made by 0.3.0)
  }
}

export const has3D = () => !!window.KV_3D || !!window.KV_GLB;

// ---------------------------------------------------------------------------- small matrix maths
type M4 = Float32Array;
const ident = (): M4 => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function mul(a: M4, b: M4): M4 {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
function trs(t?: number[], q?: number[], s?: number[]): M4 {
  const [x, y, z, w] = q ?? [0, 0, 0, 1], [sx, sy, sz] = s ?? [1, 1, 1];
  const m = new Float32Array([
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    t?.[0] ?? 0, t?.[1] ?? 0, t?.[2] ?? 0, 1,
  ]);
  return m;
}
function perspective(fovy: number, aspect: number, near: number, far: number): M4 {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
}
type V3 = [number, number, number];
const sub3 = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(...a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// ---------------------------------------------------------------------------- the board's colours
// KiCad's stackup colour names (sRGB) and the copper finishes
const MASK: Record<string, string> = {
  Green: "#14532d", "Light Green": "#5ba80c", "Saturated Green": "#0d680b", Red: "#b51315", "Light Red": "#d2280e",
  "Red/Orange": "#ef3529", Blue: "#023ba2", "Light Blue 1": "#364f74", "Light Blue 2": "#3d5582", "Green/Blue": "#154650",
  Black: "#161616", White: "#ececec", Purple: "#3b0f6b", "Light Purple": "#771f5b", Yellow: "#c2c300",
};
const SILK: Record<string, string> = { White: "#f2f2f2", Black: "#151515", Yellow: "#d8d200", Red: "#c8201e", Blue: "#1d4fd0", Green: "#1f8a3a" };
function stackColour(name: string | undefined, table: Record<string, string>, fallback: string): string {
  if (!name) return fallback;
  if (/^#[0-9a-f]{6}/i.test(name)) return name.slice(0, 7);
  return table[name] ?? fallback;
}
function finishColour(finish: string): string {
  const f = finish.toLowerCase();
  if (/hal|hasl|tin|silver|lead/.test(f)) return "#c9cbcf";
  if (/osp|bare|copper/.test(f)) return "#c27a4a";
  return "#d4ad4f"; // ENIG, gold, or not given
}
function mix(a: string, b: string, t: number): string {
  const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

/** One side's surface: solder mask over the substrate, lighter over copper, silkscreen, and the
 * pads (the mask's openings) in the finish's colour; in board mm over the given box. */
async function surface(model: Model, side: Side, box: number[], px: number): Promise<HTMLCanvasElement> {
  const b = model.data.board, look = b.look;
  const mask = stackColour(look?.mask?.[side], MASK, MASK.Green);
  const silk = stackColour(look?.silk?.[side], SILK, SILK.White);
  const W = Math.round((box[2] - box[0]) * px), H = Math.round((box[3] - box[1]) * px);
  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const ctx = out.getContext("2d")!;
  ctx.fillStyle = mix(mask, "#000000", 0.18);
  ctx.fillRect(0, 0, W, H);
  const tmp = document.createElement("canvas");
  tmp.width = W;
  tmp.height = H;
  const t = tmp.getContext("2d")!;
  const layers = new Map(b.sides[side].layers);
  const { w, h } = b.sides[side];
  const paint = async (key: string, colour: string) => {
    const i = layers.get(key);
    if (i === undefined) return;
    const img = new Image();
    img.src = await svgUrl(i);
    await img.decode();
    t.globalCompositeOperation = "source-over";
    t.clearRect(0, 0, W, H);
    t.drawImage(img, -box[0] * px, -box[1] * px, w * px, h * px);
    t.globalCompositeOperation = "source-in";
    t.fillStyle = colour;
    t.fillRect(0, 0, W, H);
    ctx.drawImage(tmp, 0, 0);
  };
  await paint("cu", mix(mask, "#ffffff", 0.16));
  await paint("silk", silk);
  await paint("mask", finishColour(look?.finish ?? ""));
  return out;
}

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
function parseGlb(buf: ArrayBuffer): { json: Gltf; bin: Uint8Array } {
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

// ---------------------------------------------------------------------------- shaders
// one draw for everything: each vertex carries its colour (sRGB; alpha 1 on the board, 0.5 on
// stand-ins, 0 on models) and its part (footprint index + 1, 0: none); which parts are selected
// comes from a small texture, what is lit on the board's surfaces from a picture per side (see
// `light`): red the nets' copper, green their pads (for the leads on them), blue pours and the
// selected parts' pads
const VS = `#version 300 es
in vec3 aPos; in vec3 aNormal; in vec4 aColour; in float aPart;
uniform mat4 uView, uProj; uniform sampler2D uSel; uniform int uSelW;
out vec3 vN; out vec3 vWN; out vec3 vWorld; out vec3 vView; out vec3 vColour;
flat out float vBoard; flat out float vOn; flat out float vPart;
void main() {
  vWorld = aPos;
  vec4 v = uView * vec4(aPos, 1.0);
  vView = v.xyz;
  vWN = aNormal;
  vN = mat3(uView) * aNormal;
  vColour = pow(aColour.rgb, vec3(2.2));
  vBoard = aColour.a;
  vPart = aPart;
  int id = int(aPart + 0.5);
  vOn = id > 0 ? texelFetch(uSel, ivec2(id % uSelW, id / uSelW), 0).r : 0.0;
  gl_Position = uProj * v;
}`;
// a lead: light metal close to the board, or gold (header pins) at any height
const LEAD = `
bool metal(vec3 c) { return max(c.r, max(c.g, c.b)) > 0.45 && abs(c.r - c.b) < 0.35; }
bool lead(vec3 c, float away) { return vBoard < 0.25 && (c.r > 0.4 && c.r - c.b > 0.35 || metal(c) && away < 1.5); }`;
const FS = `#version 300 es
precision highp float;
in vec3 vN; in vec3 vWN; in vec3 vWorld; in vec3 vView; in vec3 vColour;
flat in float vBoard; flat in float vOn; flat in float vPart;
uniform sampler2D uTexF, uTexB, uHiF, uHiB; uniform vec4 uTexBox, uHiBox; uniform vec2 uFaces;
uniform vec3 uSky; uniform vec3 uTint; uniform float uDim, uOpacity;
out vec4 o;
${LEAD}
void main() {
  vec3 n = normalize(vN), wn = normalize(vWN);
  if (!gl_FrontFacing) { n = -n; wn = -wn; }
  vec3 base = vColour;
  float spec = 0.18, shine = 40.0, lit = vOn;
  vec2 at = (vWorld.xz - uHiBox.xy) / (uHiBox.zw - uHiBox.xy);
  vec3 front = texture(uHiF, at).rgb, back = texture(uHiB, at).rgb;
  bool board = vBoard > 0.75;
  if (board && abs(wn.y) > 0.9) {
    vec2 uv = (vWorld.xz - uTexBox.xy) / (uTexBox.zw - uTexBox.xy);
    base = wn.y > 0.0 ? texture(uTexF, uv).rgb : texture(uTexB, uv).rgb;
    spec = 0.12; shine = 24.0;
    vec3 h = wn.y > 0.0 ? front : back;
    lit = max(h.r, h.b);
  } else if (!board) {
    if (metal(base)) { spec = 0.45; shine = 64.0; } // pins, leads, shields
    float over = vWorld.y - uFaces.x, under = uFaces.y - vWorld.y;
    if (lead(base, max(over, under))) lit = max(lit, smoothstep(0.3, 0.7, over > under ? front.g : back.g));
  }
  base = mix(base, uTint, lit * 0.9);
  vec3 v = normalize(-vView);
  vec3 key = normalize(vec3(-0.35, 0.75, 0.55)), fill = normalize(vec3(0.55, -0.15, 0.6));
  float hemi = dot(n, uSky) * 0.5 + 0.5;
  vec3 c = base * (0.28 + 0.32 * hemi)
         + base * (0.72 * max(dot(n, key), 0.0) + 0.22 * max(dot(n, fill), 0.0))
         + vec3(spec) * pow(max(dot(n, normalize(key + v)), 0.0), shine);
  // dimmed as the flat views are: by how it looks on the screen, not in linear light
  o = vec4(mix(pow(c, vec3(1.0 / 2.2)), vec3(0.02, 0.022, 0.03), uDim * (1.0 - lit) * 0.72), 1.0) * (board ? mix(uOpacity, 1.0, lit) : uOpacity); // lit copper stays when the board fades
}`;
// for picking: each part in its own colour (the board, part 0, in black: it hides what is behind
// it), alpha less than 1 on its leads
const PICK_FS = `#version 300 es
precision highp float;
flat in float vPart; flat in float vBoard; in vec3 vColour; in vec3 vWorld;
uniform vec2 uFaces;
out vec4 o;
${LEAD}
void main() {
  int id = int(vPart + 0.5);
  float alpha = lead(vColour, max(vWorld.y - uFaces.x, uFaces.y - vWorld.y)) ? 128.0 : 255.0;
  o = vec4(float(id & 255), float((id >> 8) & 255), float((id >> 16) & 255), alpha) / 255.0;
}`;
// and where on the board that is: x and y within uTexBox, 16 bits each
const PLACE_FS = `#version 300 es
precision highp float;
in vec3 vWorld;
uniform vec4 uTexBox;
out vec4 o;
void main() {
  vec2 p = floor(clamp((vWorld.xz - uTexBox.xy) / (uTexBox.zw - uTexBox.xy), 0.0, 1.0) * 65535.0 + 0.5);
  o = vec4(floor(p.x / 256.0), mod(p.x, 256.0), floor(p.y / 256.0), mod(p.y, 256.0)) / 255.0;
}`;
// the nets' copper where something hides it (parts, or the board itself): faint, over the picture
const THROUGH_VS = `#version 300 es
uniform mat4 uView, uProj; uniform vec4 uHiBox; uniform float uHeight;
out vec2 vAt;
void main() {
  vAt = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = mix(uHiBox.xy, uHiBox.zw, vAt);
  gl_Position = uProj * uView * vec4(p.x, uHeight, p.y, 1.0);
}`;
const THROUGH_FS = `#version 300 es
precision highp float;
in vec2 vAt;
uniform sampler2D uHi; uniform float uAlpha;
out vec4 o;
void main() {
  float a = texture(uHi, vAt).r;
  if (a < 0.02) discard;
  o = vec4(vec3(0.98, 0.65, 0.1), 1.0) * a * uAlpha;
}`;
// the same of the inner layers, as shapes in the board: tracks flat, vias as posts (a bit darker).
// Each corner is a point of the middle line and how far it is from it (direction, half the width),
// so that a thin track is still a few pixels wide from afar
const INNER_VS = `#version 300 es
in vec4 aAt; in vec3 aOff;
uniform mat4 uView, uProj; uniform float uPixel;
out float vShade;
void main() {
  vShade = aAt.w;
  vec4 v = uView * vec4(aAt.xyz, 1.0);
  vec2 off = aOff.xy * max(aOff.z, 1.1 * uPixel * -v.z);
  gl_Position = uProj * uView * vec4(aAt.x + off.x, aAt.y, aAt.z + off.y, 1.0);
}`;
const INNER_FS = `#version 300 es
precision highp float;
in float vShade;
uniform float uAlpha;
out vec4 o;
void main() { o = vec4(vec3(0.98, 0.65, 0.1) * vShade, 1.0) * uAlpha; }`;

function program(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!;
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
    gl.attachShader(p, s);
  }
  gl.bindAttribLocation(p, 0, "aPos");
  gl.bindAttribLocation(p, 1, "aNormal");
  gl.bindAttribLocation(p, 2, "aColour");
  gl.bindAttribLocation(p, 3, "aPart");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "program");
  return p;
}

const SIZES: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

/** Normals of a mesh from its faces: smooth where faces share vertices, sharp where they don't. */
function faceNormals(P: ArrayLike<number>, I: ArrayLike<number>): Float32Array {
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

type Source = { compact: ArrayBuffer } | { glb: { json: Gltf; bin: Uint8Array } };

/** The scene as one piece for the GPU, drawn in one go: the model's pieces placed in mm (y up, x
 * and z as the board's x and y), plus the stand-in boxes. Returns it and the board's top and
 * bottom height. */
function buildScene(gl: WebGL2RenderingContext, model: Model, source: Source) {
  const b = model.data.board;
  interface Piece { pos: Float32Array; nrm: Float32Array; idx: Uint32Array; rgba: number[]; part: number }
  const pieces: Piece[] = [];
  const extents = new Map<number, number[]>(); // part -> min x, y, z, max x, y, z (mm)
  let boardTop = -Infinity, boardBottom = Infinity;
  // a mesh placed by matrix m; rgb as sRGB bytes
  const place = (pos: ArrayLike<number>, nrm: ArrayLike<number> | null, idx: ArrayLike<number> | null, m: M4, rgb: number[], part: number, board: boolean, standin = false) => {
    const n = pos.length / 3, P = new Float32Array(n * 3), N = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      P[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
      P[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      P[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
      if (board) {
        boardTop = Math.max(boardTop, P[i * 3 + 1]);
        boardBottom = Math.min(boardBottom, P[i * 3 + 1]);
      }
    }
    const I = idx ? Uint32Array.from(idx) : Uint32Array.from({ length: n }, (_, i) => i);
    const local = nrm ?? faceNormals(pos, I);
    for (let i = 0; i < n; i++) {
      const x = local[i * 3], y = local[i * 3 + 1], z = local[i * 3 + 2];
      const a = m[0] * x + m[4] * y + m[8] * z, c = m[1] * x + m[5] * y + m[9] * z, d = m[2] * x + m[6] * y + m[10] * z;
      const l = Math.hypot(a, c, d) || 1;
      N[i * 3] = a / l;
      N[i * 3 + 1] = c / l;
      N[i * 3 + 2] = d / l;
    }
    pieces.push({ pos: P, nrm: N, idx: I, rgba: [...rgb, board ? 255 : standin ? 128 : 0], part });
    if (part > 0) {
      const box = extents.get(part) ?? [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = 0; i < P.length; i += 3)
        for (let k = 0; k < 3; k++) {
          box[k] = Math.min(box[k], P[i + k]);
          box[k + 3] = Math.max(box[k + 3], P[i + k]);
        }
      extents.set(part, box);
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
    const there = new Set(extents.keys());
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

  // all of it in one set of buffers, in groups that can be drawn or left out on their own: the
  // board, the parts on the front and on the back, the stand-ins (KiCad's export brings them as
  // bodies like any other) on the front and on the back
  const generated = new Set((b.standins ?? []).map(([ref]) => (refIndex.get(ref) ?? -1) + 1));
  generated.delete(0);
  const middle = (boardTop + boardBottom) / 2;
  const below = (p: Piece) => (p.part ? b.footprints[p.part - 1].side === "B" : p.pos[1] < middle);
  const group = (p: Piece) => (p.rgba[3] === 255 ? 0 : (generated.has(p.part) ? 3 : 1) + +below(p));
  pieces.sort((p, q) => group(p) - group(q));
  const groups: [number, number][] = []; // where each begins in the indices, and how many it has
  for (let g = 0, from = 0; g < 5; g++) {
    const n = pieces.reduce((s, p) => s + (group(p) === g ? p.idx.length : 0), 0);
    groups.push([from, n]);
    from += n;
  }
  const nv = pieces.reduce((s, p) => s + p.pos.length / 3, 0), ni = pieces.reduce((s, p) => s + p.idx.length, 0);
  const pos = new Float32Array(nv * 3), nrm = new Float32Array(nv * 3), col = new Uint8Array(nv * 4), part = new Float32Array(nv), idx = new Uint32Array(ni);
  let v0 = 0, i0 = 0;
  for (const p of pieces) {
    const n = p.pos.length / 3;
    pos.set(p.pos, v0 * 3);
    nrm.set(p.nrm, v0 * 3);
    for (let i = 0; i < n; i++) {
      col.set(p.rgba, (v0 + i) * 4);
      part[v0 + i] = p.part;
    }
    for (let i = 0; i < p.idx.length; i++) idx[i0 + i] = p.idx[i] + v0;
    v0 += n;
    i0 += p.idx.length;
  }
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);
  const attribute = (loc: number, data: ArrayBufferView, size: number, type: number, normalized: boolean) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, type, normalized, 0, 0);
  };
  attribute(0, pos, 3, gl.FLOAT, false);
  attribute(1, nrm, 3, gl.FLOAT, false);
  attribute(2, col, 4, gl.UNSIGNED_BYTE, true);
  attribute(3, part, 1, gl.FLOAT, false);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, groups, generated, boardTop, boardBottom, extents };
}

// ---------------------------------------------------------------------------- the view
interface Camera {
  target: V3;
  dist: number;
  theta: number; // around the vertical; 0: looking from the board's lower edge
  phi: number; // above the board (positive) or below
}
const FOV = (32 * Math.PI) / 180;

export function Board3D({ model, selection, onSelect, handle, dim, labels, generated, opacity, boardOpacity, pick, autoZoom }: {
  model: Model;
  selection: Selection | null;
  onSelect: (s: Selection) => void;
  handle: RefObject<Board3DHandle | null>;
  dim: boolean; // fade what is not selected
  labels: boolean; // the parts' references over them
  generated: boolean; // show the stand-in bodies of parts without a 3D model
  opacity: number; // of the parts: 1 solid, 0 hidden
  boardOpacity: number; // of the board itself; what is selected stays, on the inner layers too
  pick: string; // what a click selects (see PICKS in BoardPane)
  autoZoom: boolean; // turn to what is selected elsewhere
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const labelsRef = useRef(labels);
  labelsRef.current = labels;
  const generatedRef = useRef(generated);
  generatedRef.current = generated;
  const opacityRef = useRef(opacity);
  opacityRef.current = opacity;
  const boardOpacityRef = useRef(boardOpacity);
  boardOpacityRef.current = boardOpacity;
  const [status, setStatus] = useState<string>("Loading the 3D model…");
  const api = useRef<{ draw: () => void; setView: (v: "above" | "below" | "fit") => void; setSelected: (s: Selection | null, jump: boolean) => void } | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const dimRef = useRef(dim);
  dimRef.current = dim;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useImperativeHandle(handle, () => ({ view: (v) => api.current?.setView(v) }), []);

  useEffect(() => {
    const el = canvas.current!;
    const gl = el.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true, stencil: true });
    if (!gl) {
      setStatus("This browser cannot show 3D (no WebGL 2).");
      return;
    }
    let alive = true, frame = 0;
    const cleanups: (() => void)[] = [];
    (async () => {
      const source: Source = window.KV_3D ? { compact: await gunzipBytes(window.KV_3D) } : { glb: parseGlb(await gunzipBytes(window.KV_GLB!)) };
      if (!alive) return;
      const prog = program(gl, VS, FS), pick = program(gl, VS, PICK_FS), place = program(gl, VS, PLACE_FS), through = program(gl, THROUGH_VS, THROUGH_FS), innerProg = program(gl, INNER_VS, INNER_FS);
      const U = (p: WebGLProgram, n: string) => gl.getUniformLocation(p, n);
      const scene = buildScene(gl, model, source), { boardTop, boardBottom } = scene;
      const b = model.data.board;
      const box = [b.bbox[0] - 1, b.bbox[1] - 1, b.bbox[2] + 1, b.bbox[3] + 1];
      const span = Math.max(box[2] - box[0], box[3] - box[1]);
      // the board's surfaces, as sharp as the GPU allows within reason
      const px = Math.min(40, Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), 3072) / span);
      const textures: WebGLTexture[] = [];
      for (const side of ["F", "B"] as Side[]) {
        const c = await surface(model, side, box, px);
        if (!alive) return;
        const tex = gl.createTexture()!;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, c);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
        if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(8, gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT)));
        textures.push(tex);
      }
      setStatus("");

      // what Fit shows: the board and the parts over its edge (connectors)
      const all = b.footprints.reduce((u, f) => [Math.min(u[0], f.box[0]), Math.min(u[1], f.box[1]), Math.max(u[2], f.box[2]), Math.max(u[3], f.box[3])],
        [b.bbox[0], b.bbox[1], b.bbox[2], b.bbox[3]]);
      const centre: V3 = [(all[0] + all[2]) / 2, (boardTop + boardBottom) / 2, (all[1] + all[3]) / 2];
      // far enough to see the whole board (and its parts) in this pane, looked at from this height
      const fitDist = (phi: number) => {
        const t = Math.tan(FOV / 2), aspect = Math.max(el.clientWidth, 1) / Math.max(el.clientHeight, 1);
        const bw = all[2] - all[0], bh = all[3] - all[1];
        const tall = bh * Math.abs(Math.sin(phi)) + 12 * Math.abs(Math.cos(phi));
        return Math.max(bw / (2 * t * aspect), tall / (2 * t)) * 1.3 + 8; // the near edge looms larger
      };
      const home = (phi = (50 * Math.PI) / 180): Camera => ({ target: [...centre], dist: fitDist(phi), theta: 0, phi });
      let cam = home();
      let selected = new Set<number>(), nets = new Set<number>();
      let anim: { from: Camera; to: Camera; t0: number } | null = null;
      // the wheel's zoom, reached over a few frames: how far, and the board point that stays put
      let zoomTo: { dist: number; at: V3 | null } | null = null;

      const eyeOf = (c: Camera): V3 => [
        c.target[0] + c.dist * Math.sin(c.theta) * Math.cos(c.phi),
        c.target[1] + c.dist * Math.sin(c.phi),
        c.target[2] + c.dist * Math.cos(c.theta) * Math.cos(c.phi),
      ];
      const basis = (c: Camera) => {
        const f = norm(sub3(c.target, eyeOf(c)));
        const r = norm(cross(f, [0, 1, 0]));
        return { f, r, u: cross(r, f) };
      };
      const viewMatrix = (c: Camera): M4 => {
        const e = eyeOf(c), { f, r, u } = basis(c);
        return new Float32Array([r[0], u[0], -f[0], 0, r[1], u[1], -f[1], 0, r[2], u[2], -f[2], 0, -dot(r, e), -dot(u, e), dot(f, e), 1]);
      };

      const size = () => {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.round(el.clientWidth * dpr)), h = Math.max(1, Math.round(el.clientHeight * dpr));
        if (el.width !== w || el.height !== h) {
          el.width = w;
          el.height = h;
        }
        return { w, h };
      };
      const matrices = () => {
        const { w, h } = size();
        const near = Math.max(cam.dist * 0.02, 0.05), far = cam.dist + span * 4;
        return { w, h, view: viewMatrix(cam), proj: perspective(FOV, w / h, near, far) };
      };
      // which parts are selected, for the shaders: one texel per part (index + 1)
      const selW = Math.min(2048, b.footprints.length + 1), selH = Math.ceil((b.footprints.length + 1) / selW);
      const selTex = gl.createTexture()!;
      const upload = () => {
        const on = new Uint8Array(selW * selH);
        for (const i of selected) on[i + 1] = 255;
        gl.bindTexture(gl.TEXTURE_2D, selTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, selW, selH, 0, gl.RED, gl.UNSIGNED_BYTE, on);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      };
      upload();
      // what is lit on each side, for the shaders (see VS): painted once per selection over the
      // selected copper's box, black when nothing is selected
      const index = { F: sideIndex(model, "F"), B: sideIndex(model, "B") };
      const litTex = { F: gl.createTexture()!, B: gl.createTexture()! };
      const paper = document.createElement("canvas");
      let litBox: Box = [0, 0, 1, 1];
      const light = (): Record<Side, Box[]> => {
        const parts = [...selected].map((i) => b.footprints[i]);
        const paths = { F: netHighlight(index.F, "F", nets, b.footprints, true), B: netHighlight(index.B, "B", nets, b.footprints, true) };
        const pads = { F: parts.flatMap((f) => f.pads.filter((p) => p[8].includes("F"))), B: parts.flatMap((f) => f.pads.filter((p) => p[8].includes("B"))) };
        const pours = (["F", "B"] as Side[]).flatMap((s) => index[s].zones.filter((z) => nets.has(z.net)).map((z) => z.box));
        const vias = index.F.vias.filter((v) => nets.has(v[0])).map((v): Box => [v[1], v[2], v[1], v[2]]);
        const all = boxUnion([...paths.F.boxes, ...paths.B.boxes, ...pours, ...vias, ...parts.map((f) => f.box)]);
        litBox = all ? [all[0] - 1, all[1] - 1, all[2] + 1, all[3] + 1] : [0, 0, 1, 1]; // black at the edges
        const [w, h] = [litBox[2] - litBox[0], litBox[3] - litBox[1]];
        const scale = all ? Math.min(60, 2048 / Math.max(w, h)) : 1;
        paper.width = Math.max(1, Math.round(w * scale));
        paper.height = Math.max(1, Math.round(h * scale));
        const ctx = paper.getContext("2d")!;
        for (const s of ["F", "B"] as Side[]) {
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalCompositeOperation = "source-over";
          ctx.fillStyle = "#000";
          ctx.fillRect(0, 0, paper.width, paper.height);
          if (all) {
            ctx.setTransform(paper.width / w, 0, 0, paper.height / h, (-litBox[0] * paper.width) / w, (-litBox[1] * paper.height) / h);
            ctx.globalCompositeOperation = "lighten"; // the channels apart, nothing brighter for overlapping
            ctx.lineCap = ctx.lineJoin = "round";
            const fill = (d: string, colour: string) => {
              ctx.fillStyle = colour;
              if (d) ctx.fill(new Path2D(d));
            };
            fill(paths[s].zones, "#00004d");
            fill(padsPath(pads[s]), "#0000ff");
            ctx.strokeStyle = "#ff0000";
            for (const [width, d] of paths[s].tracks) {
              ctx.lineWidth = Math.max(width, 0.12);
              ctx.stroke(new Path2D(d));
            }
            fill(paths[s].vias, "#ff0000");
            fill(paths[s].pads, "#ffff00");
          }
          gl.bindTexture(gl.TEXTURE_2D, litTex[s]);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, paper);
          gl.generateMipmap(gl.TEXTURE_2D);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        }
        return { F: [...paths.F.boxes, ...vias], B: [...paths.B.boxes, ...vias] };
      };
      light();
      const nothing = gl.createVertexArray()!; // the see-through pass takes no attributes
      // the selected nets inside the board: a strip per track with round ends, a post per via from
      // its first to its last layer; made once per selection, the layers in order, the posts last
      const inside = { vao: gl.createVertexArray()!, buffer: gl.createBuffer()!, ranges: [] as [number, number][] };
      gl.bindVertexArray(inside.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, inside.buffer);
      for (const [name, size, at] of [["aAt", 4, 0], ["aOff", 3, 16]] as const) {
        const loc = gl.getAttribLocation(innerProg, name);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 28, at);
      }
      gl.bindVertexArray(null);
      const spans = new Map((b.inner?.spans ?? []).map(([i, from, to]) => [i, [from, to]]));
      const layInside = () => {
        inside.ranges = [];
        if (!nets.size || !b.inner) return;
        const { depths, tracks } = b.inner, v: number[] = [];
        const height = (layer: number) => boardTop + (boardBottom - boardTop) * depths[layer];
        const on = tracks.filter((t) => nets.has(t[0])).sort((p, q) => p[1] - q[1]);
        for (let i = 0, from = 0; i < on.length; i++) {
          const [, layer, x1, y1, x2, y2, width] = on[i], y = height(layer), a = Math.atan2(y2 - y1, x2 - x1) - Math.PI / 2;
          // its outline as a fan: half a circle around each end
          const rim = [0, 1].flatMap((end) => [0, 1, 2, 3, 4, 5].map((k) => {
            const q = a + end * Math.PI + (k * Math.PI) / 5;
            return end ? [x1, y, y1, 1, Math.cos(q), Math.sin(q), width / 2] : [x2, y, y2, 1, Math.cos(q), Math.sin(q), width / 2];
          }));
          for (let k = 1; k + 1 < rim.length; k++) v.push(...rim[0], ...rim[k], ...rim[k + 1]);
          if (i + 1 === on.length || on[i + 1][1] !== layer) {
            inside.ranges.push([from, v.length / 7 - from]);
            from = v.length / 7;
          }
        }
        const posts = v.length / 7;
        b.vias.forEach(([net, x, z, d], i) => {
          if (!nets.has(net)) return;
          const [from, to] = spans.get(i) ?? [0, depths.length - 1], y1 = height(from), y2 = height(to);
          for (let k = 0; k < 8; k++) {
            const a = (k * Math.PI) / 4, c = ((k + 1) * Math.PI) / 4;
            for (const [y, q] of [[y1, a], [y1, c], [y2, a], [y1, c], [y2, c], [y2, a]]) v.push(x, y, z, 0.72, Math.cos(q), Math.sin(q), d / 4); // about its hole
          }
        });
        inside.ranges.push([posts, v.length / 7 - posts]);
        gl.bindBuffer(gl.ARRAY_BUFFER, inside.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
      };
      // the selected nets where something is in front of them, each spot once (the stencil), what
      // is nearest first: `near` is how strong on the side in view, `far` inside and on the other side
      const drawThrough = (near: number, far: number) => {
        if (!nets.size) return;
        const { h, view, proj } = matrices(), above = eyeOf(cam)[1] > (boardTop + boardBottom) / 2;
        gl.clear(gl.STENCIL_BUFFER_BIT);
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(gl.EQUAL, 0, 255);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
        gl.depthFunc(gl.GREATER);
        gl.depthMask(false);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        const face = (s: Side, alpha: number) => {
          if (alpha <= 0) return;
          gl.useProgram(through);
          gl.uniformMatrix4fv(U(through, "uView"), false, view);
          gl.uniformMatrix4fv(U(through, "uProj"), false, proj);
          gl.uniform4fv(U(through, "uHiBox"), litBox);
          gl.uniform1i(U(through, "uHi"), 0);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, litTex[s]);
          gl.uniform1f(U(through, "uHeight"), s === "F" ? boardTop + 0.03 : boardBottom - 0.03);
          gl.uniform1f(U(through, "uAlpha"), alpha);
          gl.bindVertexArray(nothing);
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        };
        face(above ? "F" : "B", near);
        if (inside.ranges.length) {
          gl.useProgram(innerProg);
          gl.uniformMatrix4fv(U(innerProg, "uView"), false, view);
          gl.uniformMatrix4fv(U(innerProg, "uProj"), false, proj);
          gl.uniform1f(U(innerProg, "uAlpha"), far);
          gl.uniform1f(U(innerProg, "uPixel"), (2 * Math.tan(FOV / 2)) / h); // a pixel's size at distance 1
          gl.bindVertexArray(inside.vao);
          const layers = inside.ranges.slice(0, -1);
          for (const [from, n] of [...(above ? layers : layers.reverse()), inside.ranges[inside.ranges.length - 1]]) if (n) gl.drawArrays(gl.TRIANGLES, from, n);
        }
        face(above ? "B" : "F", far);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
        gl.disable(gl.STENCIL_TEST);
        gl.depthMask(true);
        gl.depthFunc(gl.LESS);
      };
      // the picture, or (picking) each part in its own colour
      const drawScene = (p: WebGLProgram, picking: boolean) => {
        const { w, h, view, proj } = matrices();
        gl.viewport(0, 0, w, h);
        gl.enable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(p);
        gl.uniformMatrix4fv(U(p, "uView"), false, view);
        gl.uniformMatrix4fv(U(p, "uProj"), false, proj);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, selTex);
        gl.uniform1i(U(p, "uSel"), 2);
        gl.uniform1i(U(p, "uSelW"), selW);
        gl.uniform4fv(U(p, "uTexBox"), box);
        gl.uniform2f(U(p, "uFaces"), boardTop, boardBottom);
        if (!picking) {
          gl.uniform3fv(U(p, "uSky"), [view[4], view[5], view[6]]); // world up, in view space
          gl.uniform1i(U(p, "uTexF"), 0);
          gl.uniform1i(U(p, "uTexB"), 1);
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, textures[0]);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, textures[1]);
          (["F", "B"] as Side[]).forEach((s, i) => {
            gl.activeTexture(gl.TEXTURE3 + i);
            gl.bindTexture(gl.TEXTURE_2D, litTex[s]);
            gl.uniform1i(U(p, s === "F" ? "uHiF" : "uHiB"), 3 + i);
          });
          gl.uniform4fv(U(p, "uHiBox"), litBox);
          gl.uniform3fv(U(p, "uTint"), [0.96, 0.36, 0.01]); // amber, in linear light
          gl.uniform1f(U(p, "uDim"), dimRef.current && selected.size + nets.size > 0 ? 1 : 0);
        }
        const [board, front, back, madeFront, madeBack] = scene.groups;
        const parts = opacityRef.current, base = boardOpacityRef.current;
        const shown = parts <= 0 ? [] : generatedRef.current ? [front, back, madeFront, madeBack] : [front, back];
        const put = (list: [number, number][]) => {
          gl.bindVertexArray(scene.vao);
          for (let i = 0; i < list.length; i++) {
            const from = list[i][0];
            let n = list[i][1];
            while (i + 1 < list.length && list[i + 1][0] === from + n) n += list[++i][1]; // neighbours in one go
            if (n) gl.drawElements(gl.TRIANGLES, n, gl.UNSIGNED_INT, from * 4);
          }
        };
        if (picking) put(base > 0 ? [board, ...shown] : shown); // a click goes through what is hidden
        else if ((parts >= 1 || !shown.length) && base >= 1) {
          gl.uniform1f(U(p, "uOpacity"), 1);
          put([board, ...shown]);
        } else {
          // see-through, from the far side to the near one: first how far away the group is, then
          // the nearest of it over what is behind, so that its own inside does not show
          const fade = (list: [number, number][], opacity: number) => {
            gl.useProgram(p);
            gl.uniform1f(U(p, "uOpacity"), opacity);
            if (opacity >= 1) return put(list);
            gl.colorMask(false, false, false, false);
            put(list);
            gl.colorMask(true, true, true, true);
            gl.depthFunc(gl.LEQUAL);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            put(list);
            gl.disable(gl.BLEND);
            gl.depthFunc(gl.LESS);
          };
          const above = eyeOf(cam)[1] > (boardTop + boardBottom) / 2;
          const onFront = shown.filter((g) => g === front || g === madeFront), onBack = shown.filter((g) => g === back || g === madeBack);
          if (shown.length) fade(above ? onBack : onFront, parts);
          fade([board], base);
          if (base < 1) drawThrough(0, 1 - base); // what the board lets through
          if (shown.length) {
            // drawThrough bound a picture of its own
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, textures[0]);
            fade(above ? onFront : onBack, parts);
          }
        }
        gl.bindVertexArray(null);
      };
      // each part's label: over its middle, at its top (bottom for parts on the back); the bigger
      // parts first, and none over another
      // (only parts with a body: not stitching vias, holes, logos)
      const anchors = b.footprints.flatMap((f, i) => {
        const e = scene.extents.get(i + 1);
        if (!e) return [];
        const back = f.side === "B";
        return [{ ref: f.ref, i, back, at: [(e[0] + e[3]) / 2, back ? e[1] : e[4], (e[2] + e[5]) / 2] as V3, size: (e[3] - e[0]) * (e[5] - e[2]) }];
      }).sort((p, q) => q.size - p.size);
      const widths = new Map<string, number>();
      const drawLabels = () => {
        const ov = overlay.current;
        if (!ov) return;
        const { w, h, view, proj } = matrices();
        if (ov.width !== w || ov.height !== h) {
          ov.width = w;
          ov.height = h;
        }
        const ctx = ov.getContext("2d")!;
        ctx.clearRect(0, 0, w, h);
        if (!labelsRef.current) return;
        const vp = mul(proj, view), dpr = w / Math.max(el.clientWidth, 1);
        const above = eyeOf(cam)[1] > (boardTop + boardBottom) / 2;
        ctx.font = `500 ${Math.round(11 * dpr)}px ui-sans-serif, system-ui, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const taken: number[][] = [], th = 16 * dpr, pad = 3 * dpr;
        const order = [...anchors.filter((a) => selected.has(a.i)), ...anchors.filter((a) => !selected.has(a.i))];
        for (const a of order) {
          if (a.back === above) continue; // the side turned away
          const [x, , z] = a.at, bare = opacityRef.current <= 0 || (!generatedRef.current && scene.generated.has(a.i + 1)); // on its pads then
          const y = bare ? (a.back ? boardBottom : boardTop) : a.at[1];
          const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
          if (cw <= 1e-3) continue;
          const sx = (vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / cw, sy = (vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / cw;
          if (Math.abs(sx) > 1.05 || Math.abs(sy) > 1.05) continue;
          let tw = widths.get(a.ref);
          if (tw === undefined) widths.set(a.ref, (tw = ctx.measureText(a.ref).width / dpr));
          const bw = tw * dpr + 2 * pad * 2, px = (sx * 0.5 + 0.5) * w, py = (0.5 - sy * 0.5) * h - th / 2 - 2 * dpr;
          const r = [px - bw / 2, py - th / 2, px + bw / 2, py + th / 2];
          if (taken.some((o) => r[0] < o[2] + pad && r[2] > o[0] - pad && r[1] < o[3] + pad && r[3] > o[1] - pad)) continue;
          taken.push(r);
          const on = selected.has(a.i);
          ctx.fillStyle = on ? "rgba(245, 158, 11, 0.95)" : "rgba(12, 14, 18, 0.72)";
          ctx.beginPath();
          ctx.roundRect(r[0], r[1], bw, th, 4 * dpr);
          ctx.fill();
          ctx.fillStyle = on ? "#18181b" : "#f4f4f5";
          ctx.fillText(a.ref, px, py + 0.5 * dpr);
        }
      };
      const draw = () => {
        if (frame) return;
        frame = requestAnimationFrame((now) => {
          frame = 0;
          if (anim) {
            const k = Math.min(1, (now - anim.t0) / 350), e = k * k * (3 - 2 * k);
            const L = (a: number, z: number) => a + (z - a) * e;
            cam = {
              target: [0, 1, 2].map((i) => L(anim!.from.target[i], anim!.to.target[i])) as V3,
              dist: L(anim.from.dist, anim.to.dist), theta: L(anim.from.theta, anim.to.theta), phi: L(anim.from.phi, anim.to.phi),
            };
            if (k < 1) draw();
            else anim = null;
          }
          if (zoomTo) {
            const step = Math.pow(zoomTo.dist / cam.dist, 0.35), next = Math.abs(step - 1) < 0.003 ? zoomTo.dist : cam.dist * step;
            const at = zoomTo.at, keep = next / cam.dist;
            if (at) cam.target = [0, 1, 2].map((i) => at[i] + (cam.target[i] - at[i]) * keep) as V3;
            cam.dist = next;
            if (next === zoomTo.dist) zoomTo = null;
            else draw();
          }
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          drawScene(prog, false);
          drawThrough(0.45 * opacityRef.current, 0.25);
          drawLabels();
        });
      };
      const fly = (to: Camera) => {
        // the shorter way round
        while (to.theta - cam.theta > Math.PI) to.theta -= 2 * Math.PI;
        while (cam.theta - to.theta > Math.PI) to.theta += 2 * Math.PI;
        zoomTo = null;
        anim = { from: { ...cam, target: [...cam.target] }, to, t0: performance.now() };
        draw();
      };

      // what is under a point, from pictures drawn for this one click: the part (0: the board),
      // whether it is one of its leads, and where on the board that is; null beside the board
      const fbo = gl.createFramebuffer()!, rbColour = gl.createRenderbuffer()!, rbDepth = gl.createRenderbuffer()!;
      const under = (x: number, y: number): { part: number; lead: boolean; at: [number, number] } | null => {
        const { w, h } = size(), dpr = w / el.clientWidth, px = Math.round(x * dpr), py = Math.round(h - y * dpr);
        gl.bindRenderbuffer(gl.RENDERBUFFER, rbColour);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, w, h);
        gl.bindRenderbuffer(gl.RENDERBUFFER, rbDepth);
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rbColour);
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rbDepth);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(px, py, 1, 1);
        gl.clearColor(0, 0, 0, 0);
        const read = (p: WebGLProgram) => {
          const out = new Uint8Array(4);
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
          drawScene(p, true);
          gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
          return out;
        };
        const id = read(pick), pos = read(place);
        gl.disable(gl.SCISSOR_TEST);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!id[3]) return null;
        return {
          part: id[0] + (id[1] << 8) + (id[2] << 16), lead: id[3] < 200,
          at: [box[0] + ((pos[0] * 256 + pos[1]) / 65535) * (box[2] - box[0]), box[1] + ((pos[2] * 256 + pos[3]) / 65535) * (box[3] - box[1])],
        };
      };
      // what a click selects, by the same filter as in the flat views: a part by its body, its
      // lead's net when pads are picked, and on the board's surface what lies there
      const clicked = (x: number, y: number): Selection | null => {
        const u = under(x, y), picks = pickRef.current.split(",");
        if (!u) return null;
        const near: Side = eyeOf(cam)[1] > (boardTop + boardBottom) / 2 ? "F" : "B";
        const fp = u.part ? b.footprints[u.part - 1] : undefined;
        if (fp) {
          if (u.lead && picks.includes("pads"))
            for (const s of [near, near === "F" ? "B" : "F"] as Side[]) {
              const pad = hitPad(index[s], u.at[0], u.at[1], 0.15);
              if (pad && pad.ref === fp.ref && pad.net >= 0) return selectBoardNet(model, pad.net, "board");
            }
          return picks.includes("parts") ? selectParts([fp.ref], "board") : null;
        }
        const tol = (4 * 2 * cam.dist * Math.tan(FOV / 2)) / Math.max(el.clientHeight, 1); // 4 pixels
        const hit = hitBoard([index[near]], pickRef.current, u.at[0], u.at[1], tol);
        return hit?.ref ? selectParts([hit.ref], "board") : hit?.net !== undefined ? selectBoardNet(model, hit.net, "board") : null;
      };

      // pointer: drag turns, right-drag or shift-drag moves, wheel or pinch zooms, click selects
      const pointers = new Map<number, { x: number; y: number }>();
      let moved = 0, pan = false, pinch = 0;
      const onDown = (e: PointerEvent) => {
        el.setPointerCapture(e.pointerId);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moved = 0;
        pan = e.button === 2 || e.button === 1 || e.shiftKey;
        anim = null;
        zoomTo = null;
        if (pointers.size === 2) {
          const [a, c] = [...pointers.values()];
          pinch = Math.hypot(a.x - c.x, a.y - c.y);
        }
      };
      const panBy = (dx: number, dy: number) => {
        const { r, u } = basis(cam), k = (2 * cam.dist * Math.tan(FOV / 2)) / el.clientHeight;
        cam.target = [0, 1, 2].map((i) => cam.target[i] - r[i] * dx * k + u[i] * dy * k) as V3;
      };
      const onMove = (e: PointerEvent) => {
        const last = pointers.get(e.pointerId);
        if (!last) return;
        const dx = e.clientX - last.x, dy = e.clientY - last.y;
        moved += Math.abs(dx) + Math.abs(dy);
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (pointers.size === 2) {
          const [a, c] = [...pointers.values()];
          const d = Math.hypot(a.x - c.x, a.y - c.y);
          if (pinch > 0) cam.dist = Math.min(span * 8, Math.max(span * 0.03, (cam.dist * pinch) / d));
          pinch = d;
          panBy(dx / 2, dy / 2);
        } else if (pan) panBy(dx, dy);
        else {
          cam.theta -= dx * 0.008;
          cam.phi = Math.max(-1.56, Math.min(1.56, cam.phi + dy * 0.008));
        }
        draw();
      };
      const onUp = (e: PointerEvent) => {
        const was = pointers.size;
        pointers.delete(e.pointerId);
        if (was === 1 && moved < 5 && e.button === 0) {
          const r = el.getBoundingClientRect(), sel = clicked(e.clientX - r.left, e.clientY - r.top);
          if (sel) onSelectRef.current({ ...sel, jump: false });
          draw();
        }
      };
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        anim = null;
        const k = Math.exp(Math.max(-0.5, Math.min(0.5, e.deltaY * (e.deltaMode ? 0.05 : 0.0015))));
        const next = Math.min(span * 8, Math.max(span * 0.03, (zoomTo?.dist ?? cam.dist) * k));
        // the board point under the mouse stays where it is
        const r = el.getBoundingClientRect(), { f, r: right, u } = basis(cam);
        const t = Math.tan(FOV / 2), nx = ((e.clientX - r.left) / r.width) * 2 - 1, ny = 1 - ((e.clientY - r.top) / r.height) * 2;
        const dir = norm([0, 1, 2].map((i) => f[i] + right[i] * nx * t * (r.width / r.height) + u[i] * ny * t) as V3);
        const eye = eyeOf(cam);
        let at: V3 | null = null;
        if (Math.abs(dir[1]) > 1e-4) {
          const s = (cam.target[1] - eye[1]) / dir[1];
          if (s > 0) at = [0, 1, 2].map((i) => eye[i] + dir[i] * s) as V3;
        }
        zoomTo = { dist: next, at };
        draw();
      };
      const onDouble = () => fly(home());
      const noMenu = (e: Event) => e.preventDefault();
      el.addEventListener("pointerdown", onDown);
      el.addEventListener("pointermove", onMove);
      el.addEventListener("pointerup", onUp);
      el.addEventListener("pointercancel", onUp);
      el.addEventListener("wheel", onWheel, { passive: false });
      el.addEventListener("dblclick", onDouble);
      el.addEventListener("contextmenu", noMenu);
      const ro = new ResizeObserver(draw);
      ro.observe(el);
      cleanups.push(() => {
        ro.disconnect();
        el.removeEventListener("pointerdown", onDown);
        el.removeEventListener("pointermove", onMove);
        el.removeEventListener("pointerup", onUp);
        el.removeEventListener("pointercancel", onUp);
        el.removeEventListener("wheel", onWheel);
        el.removeEventListener("dblclick", onDouble);
        el.removeEventListener("contextmenu", noMenu);
      });

      api.current = {
        draw,
        setView: (v) => {
          if (v === "fit") fly(home());
          else fly({ ...home(v === "above" ? 1.56 : -1.56), theta: v === "above" ? 0 : Math.PI });
        },
        setSelected: (sel, jump) => {
          selected = new Set((sel?.refs ?? []).map((r) => b.footprints.findIndex((f) => f.ref === r)).filter((i) => i >= 0));
          nets = new Set(sel?.boardNets ?? []);
          upload();
          const copper = light();
          layInside();
          const here: Side = cam.phi >= 0 ? "F" : "B", there: Side = here === "F" ? "B" : "F";
          if (jump && selected.size) {
            // turn to the selected parts: their middle, close enough to see them
            const fps = [...selected].map((i) => b.footprints[i]);
            const [x0, y0, x1, y1] = boxUnion(fps.map((f) => f.box))!;
            const back = fps.every((f) => f.side === "B");
            const want = Math.max(x1 - x0, y1 - y0, 10) * 3;
            fly({ target: [(x0 + x1) / 2, back ? boardBottom : boardTop, (y0 + y1) / 2], dist: Math.min(cam.dist, want / Math.tan(FOV / 2)),
                  theta: back ? Math.PI : cam.theta, phi: back ? -Math.abs(cam.phi) : Math.abs(cam.phi) });
          } else if (jump && copper.F.length + copper.B.length > 0) {
            // turn to a net: all of it, from the side in view if it has copper there
            const back = (copper[here].length ? here : there) === "B";
            const [x0, y0, x1, y1] = boxUnion([...copper.F, ...copper.B])!;
            const t = Math.tan(FOV / 2), aspect = Math.max(el.clientWidth, 1) / Math.max(el.clientHeight, 1);
            const phi = (back ? -1 : 1) * Math.max(Math.abs(cam.phi), 0.6);
            fly({ target: [(x0 + x1) / 2, back ? boardBottom : boardTop, (y0 + y1) / 2], theta: here === (back ? "B" : "F") ? cam.theta : back ? Math.PI : 0, phi,
                  dist: Math.min(fitDist(phi), Math.max((Math.max((x1 - x0) / aspect, y1 - y0, 12) * 1.5) / (2 * t), 40)) });
          } else draw();
        },
      };
      api.current.setSelected(selectionRef.current, false);
      draw();
    })().catch((e) => alive && setStatus(`The 3D model could not be shown: ${e instanceof Error ? e.message : e}`));
    const lost = (e: Event) => {
      e.preventDefault();
      setStatus("The graphics card dropped the 3D view; switch looks to show it again.");
    };
    el.addEventListener("webglcontextlost", lost);
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      cleanups.forEach((c) => c());
      el.removeEventListener("webglcontextlost", lost);
      api.current = null;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, [model]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    api.current?.setSelected(selection, autoZoom && !!selection && selection.origin !== "board" && selection.jump !== false);
  }, [selection]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => api.current?.draw(), [dim, labels, generated, opacity, boardOpacity]);

  return (
    <div className="relative min-h-0 min-w-0 flex-1 bg-[radial-gradient(ellipse_at_50%_35%,#262b33_0%,#0b0d10_75%)]">
      <canvas ref={canvas} className="absolute inset-0 size-full touch-none select-none outline-none" />
      <canvas ref={overlay} className="pointer-events-none absolute inset-0 size-full" />
      {status && <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-zinc-400">{status}</div>}
    </div>
  );
}
