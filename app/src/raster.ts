// Turns an SVG picture into bitmaps once, so panning and zooming only scale bitmaps on the GPU
// instead of making the browser repaint a multi-megabyte SVG at every new zoom.
import type { Box } from "./data";

export interface Bitmap {
  canvas: HTMLCanvasElement;
  box: Box; // area of the picture it shows, content mm
  scale: number; // bitmap px per mm
}

const images = new Map<string, Promise<HTMLImageElement>>();
const bitmaps = new Map<string, Promise<Bitmap>>();
const MAX_CACHED = 8; // base bitmaps kept (a few schematic sheets + both board sides)

function decoded(src: string): Promise<HTMLImageElement> {
  let p = images.get(src);
  if (!p) {
    const img = new Image();
    img.src = src;
    p = img.decode().then(() => img);
    images.set(src, p);
  }
  return p;
}

/** Draw the `box` region (content mm) of an SVG picture of size w×h mm into a canvas. */
export async function rasterize(src: string, w: number, box: Box, scale: number): Promise<Bitmap> {
  const img = await decoded(src);
  const k = img.naturalWidth / w; // the image's own px per mm
  const bw = box[2] - box[0], bh = box[3] - box[1];
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bw * scale));
  canvas.height = Math.max(1, Math.round(bh * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  // browsers rasterize SVG sources at the destination size, so this stays sharp
  ctx.drawImage(img, box[0] * k, box[1] * k, bw * k, bh * k, 0, 0, canvas.width, canvas.height);
  return { canvas, box, scale };
}

/** The base bitmap of a picture: `box` at up to `maxPx` pixels on its longer side (cached). */
export function baseBitmap(src: string, w: number, box: Box, maxPx: number): Promise<Bitmap> {
  const key = `${src}|${box.join(",")}|${maxPx}`;
  let p = bitmaps.get(key);
  if (p) {
    bitmaps.delete(key); // move to the end: most recently used
    bitmaps.set(key, p);
    return p;
  }
  const scale = maxPx / Math.max(box[2] - box[0], box[3] - box[1]);
  p = rasterize(src, w, box, scale);
  bitmaps.set(key, p);
  while (bitmaps.size > MAX_CACHED) bitmaps.delete(bitmaps.keys().next().value!);
  return p;
}
