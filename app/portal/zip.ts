/** A board's design files picked on the page (a folder, or several files), and the zip they are
 *  uploaded as: files stored as they are, made in the browser. */

export interface Picked {
  path: string; // inside the upload, e.g. "Sensor board/Sensor.PrjPcb"
  file: File;
}

// left out of a picked folder: version control, Altium's history and outputs, KiCad's backups
const SKIP_FOLDER = /^(\.git|\.svn|\.history|history|__previews|project (outputs|logs) for .*|.*-backups)$/i;
const SKIP_FILE = /^~\$|\.(schdocpreview|pcbdocpreview|bak|lck)$|~$/i;

export const keep = (path: string) => {
  const parts = path.split("/");
  return !parts.slice(0, -1).some((p) => SKIP_FOLDER.test(p)) && !SKIP_FILE.test(parts[parts.length - 1]);
};

const DESIGN = /\.(prjpcb|kicad_pro)$/i;

/** The design the server builds: the one .PrjPcb or .kicad_pro nearest the top ("" if none, or several as near). */
export function designOf(paths: string[]): string {
  const designs = paths.filter((p) => DESIGN.test(p));
  if (!designs.length) return "";
  const depth = (p: string) => p.split("/").length;
  const top = Math.min(...designs.map(depth));
  const nearest = designs.filter((p) => depth(p) === top);
  return nearest.length === 1 ? nearest[0] : "";
}

/** The entries of a drop, taken while the drop event lasts (they are gone after it). */
export const entriesOf = (items: DataTransferItemList) =>
  [...items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);

/** The files in dropped folders and files. */
export async function walk(entries: FileSystemEntry[]): Promise<Picked[]> {
  const out: Picked[] = [];
  const visit = async (e: FileSystemEntry): Promise<void> => {
    if (e.isFile) {
      const file = await new Promise<File>((ok, bad) => (e as FileSystemFileEntry).file(ok, bad));
      out.push({ path: e.fullPath.replace(/^\/+/, ""), file });
    } else if (e.isDirectory && !SKIP_FOLDER.test(e.name)) {
      const reader = (e as FileSystemDirectoryEntry).createReader();
      for (;;) { // a folder is read in batches
        const batch = await new Promise<FileSystemEntry[]>((ok, bad) => reader.readEntries(ok, bad));
        if (!batch.length) break;
        for (const child of batch) await visit(child);
      }
    }
  };
  for (const e of entries) await visit(e);
  return out.filter((p) => keep(p.path));
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d: Date): [number, number] {
  const year = Math.max(1980, d.getFullYear());
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
          ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

/** The files in one zip (no compression: a design's files are mostly compressed already). */
export async function zip(files: Picked[]): Promise<Blob> {
  const enc = new TextEncoder();
  const parts: BlobPart[] = [];
  const central: BlobPart[] = [];
  let offset = 0, centralSize = 0;
  for (const { path, file } of files) {
    const name = enc.encode(path);
    const crc = crc32(new Uint8Array(await file.arrayBuffer()));
    const [time, date] = dosTime(new Date(file.lastModified || Date.now()));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true); // version needed
    local.setUint16(6, 0x0800, true); // the name is UTF-8
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, file.size, true);
    local.setUint32(22, file.size, true);
    local.setUint16(26, name.length, true);
    parts.push(local, name, file);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, time, true);
    entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, file.size, true);
    entry.setUint32(24, file.size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(entry, name);
    offset += 30 + name.length + file.size;
    centralSize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}
