// The page's 3D data, and what is printed on the parts in it: each read and worked out once.
import { gunzipBytes, type Model } from "./data";
import { FONT, markings, WEIGHT, type Marking } from "./marking";
import { parseGlb, readScene, type Scene } from "./scene";

declare global {
  interface Window {
    KV_3D?: string; // gzipped, the compact form (see compact_3d in viewer.py)
    KV_GLB?: string; // gzipped glTF (pages made by 0.3.0)
  }
}

export const has3D = () => !!window.KV_3D || !!window.KV_GLB;

/** A value per page, made when it is first asked for. */
function once<T>(make: (model: Model) => Promise<T>): (model: Model) => Promise<T> {
  const known = new WeakMap<Model, Promise<T>>();
  return (model) => {
    let p = known.get(model);
    if (!p) known.set(model, (p = make(model)));
    return p;
  };
}

export const loadScene = once<Scene>(async (model) =>
  readScene(model, window.KV_3D ? { compact: await gunzipBytes(window.KV_3D) } : { glb: parseGlb(await gunzipBytes(window.KV_GLB!)) }));

export const partMarkings = once<Marking[]>(async (model) => {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = `${WEIGHT} 100px ${FONT}`;
  return markings(model.data.board.footprints, model.data.parts, (await loadScene(model)).placed, (s) => ctx.measureText(s).width / 100);
});
