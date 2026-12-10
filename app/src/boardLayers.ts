import { gunzipText, type Side } from "./data";

/**
 * The colours kicad-cli draws the CAD look's layers in (KiCad's default theme), per side, for
 * the swatches in the layer filter. Solder mask is drawn at 40 % opacity.
 */
export const LAYER_COLOURS: Record<string, Record<Side, string>> = {
  cu: { F: "#C83434", B: "#4D7FC4" },
  mask: { F: "#D864FF66", B: "#02FFEE66" },
  fab: { F: "#AFAFAF", B: "#585D84" },
  silk: { F: "#F2EDA1", B: "#E8B2A7" },
  crtyd: { F: "#FF26E2", B: "#26E9FF" },
  edge: { F: "#D0D2CD", B: "#D0D2CD" },
};

/** How strongly the far side shows through in the combined view, and through the near side's copper. */
export const BACK_OPACITY = 0.45;
const FRONT_OPACITY = 0.82;

const cache = new Map<string, Promise<string>>();
/**
 * One side of the board with the other showing through: the far side's layer SVGs, faint,
 * under the near side's, as one image (both sides are drawn on the same page, in board
 * coordinates). Like stackedSvgUrl, which draws the layers of one side.
 */
export function throughSvgUrl(back: number[], front: number[]): Promise<string> {
  const key = `${back.join(",")}|${front.join(",")}`;
  let p = cache.get(key);
  if (!p) {
    p = Promise.all([...back, ...front].map((i) => gunzipText(window.KV_SVGS![i]))).then((texts) => {
      let head = "";
      const bodies = texts.map((t) => {
        const start = t.indexOf("<svg"), end = t.indexOf(">", start) + 1;
        head ||= t.slice(start, end);
        return t.slice(end, t.lastIndexOf("</svg>")).replace(/<title>[\s\S]*?<\/title>|<desc>[\s\S]*?<\/desc>/g, "");
      });
      const svg = `${head}<g opacity="${BACK_OPACITY}">${bodies.slice(0, back.length).join("")}</g><g opacity="${FRONT_OPACITY}">${bodies.slice(back.length).join("")}</g></svg>`;
      return URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    });
    cache.set(key, p);
  }
  return p;
}
