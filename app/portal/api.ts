// What the server tells its pages (src/boardatlas/server/web.py).

export type Kind = "release" | "commit" | "file";

export interface Version {
  id: number;
  project: string;
  label: string;
  kind: Kind;
  ref: string;
  sha: string;
  created: string; // ISO 8601, UTC
  title: string;
  atlas: string;
  size: number;
  tags: string[]; // a release's: the other tags on its commit
  uploaded: boolean; // uploaded on the page
  built: boolean; // built by the server itself
  removable: boolean; // an upload or a server build: can be removed on the page
  name: string; // its lasting name (a label, a commit's hash), "" if it has none
  link: string; // its lasting address (else by the server's number)
  picture: string; // its board's front, an address that changes with its atlas
}

/** What a version is called: its label, and the other tags on its commit (the same version). */
export const called = (v: Version) => [v.label, ...v.tags].join(" / ");

export interface ProjectSummary {
  project: string;
  title: string;
  count: number;
  source: "settings" | "page" | "upload" | "folder" | ""; // how it got here: the server's settings (native), added on the page, ...
  added_by: string; // who added it on the page
  added: string; // when (ISO 8601)
  newest: Version | null; // null: a watched repository with nothing fetched or built yet
  release: Version | null;
  preferred: Version | null; // the version to show it by: the newest labelled one (release, else upload or file), else a build
}

export interface Watched {
  repo: string;
  by: string; // who added it on the page
  added: string;
  fixed: boolean; // in the server's settings, not added on the page
}

export interface ProjectDetail {
  project: string;
  title: string;
  versions: Version[]; // newest first
  watched: Watched | null; // the GitHub repository it comes from, if the server watches one
  deletable: boolean; // added on the page (watched or uploaded), and nothing would bring it back
  why_kept: string; // why it cannot be deleted, if so
}

export interface Sources {
  github: boolean; // the server has a token, so repositories can be added
  build: true | string; // the server can build atlases itself, or why not
  branches: string[];
  suffix: string;
  artifact: string;
  folder: boolean;
  repos: Watched[];
}

export interface Status {
  at: string | null;
  added: number;
  errors: string[];
  sources: number;
  new_24h: number; // versions that arrived in the last 24 hours
  uploads: boolean; // atlases can be uploaded on the page (BOARDATLAS_UPLOADS)
  designs: boolean; // design files too: the server generates their atlas (uploads on, and it can build)
}

export interface Me {
  user: string | null;
  auth: boolean;
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { credentials: "same-origin", ...init });
  if (r.status === 401) {
    location.href = `/login?next=${encodeURIComponent(location.pathname)}`;
    throw new Error("Sign in first");
  }
  if (!r.ok) {
    const text = await r.text();
    let detail = text;
    try {
      detail = JSON.parse(text).detail ?? text;
    } catch {
      /* not JSON */
    }
    throw new Error(String(detail));
  }
  return (await r.json()) as T;
}

export const api = {
  me: () => call<Me>("/api/me"),
  projects: () => call<ProjectSummary[]>("/api/projects"),
  project: (name: string) => call<ProjectDetail>(`/api/projects/${name}`),
  status: () => call<Status>("/api/status"),
  refresh: () => call<{ ok: boolean }>("/api/refresh", { method: "POST" }),
  sources: () => call<Sources>("/api/sources"),
  watch: (repo: string) => call<Watched>("/api/sources", json("POST", { repo })),
  unwatch: (repo: string) => call<{ ok: boolean }>(`/api/sources/${repo}`, { method: "DELETE" }),
  deleteProject: (name: string) => call<{ ok: boolean }>(`/api/projects/${name}`, { method: "DELETE" }),
  upload: (project: string, label: string, file: File) =>
    call<Version>(`/api/upload?${new URLSearchParams({ project, label })}`, {
      method: "POST", body: file, headers: { "Content-Type": "text/html" },
    }),
  uploadDesign: (project: string, label: string, files: Blob) =>
    call<Build>(`/api/upload-design?${new URLSearchParams({ project, label })}`, {
      method: "POST", body: files, headers: { "Content-Type": "application/zip" },
    }),
  buildGet: (id: number) => call<Build>(`/api/builds/${id}`),
  removeVersion: (id: number) => call<{ ok: boolean }>(`/api/versions/${id}`, { method: "DELETE" }),
  build: (repo: string) => call<BuildInfo>(`/api/repos/${repo}/build`),
  saveBuild: (repo: string, recipe: Recipe) => call<BuildInfo>(`/api/repos/${repo}/build`, json("PUT", recipe)),
  buildNow: (repo: string, branch?: string) => call<Build>(`/api/repos/${repo}/build`, json("POST", branch ? { branch } : {})),
  designs: (repo: string) => call<string[]>(`/api/repos/${repo}/designs`),
  removeBuild: (id: number) => call<{ ok: boolean }>(`/api/builds/${id}`, { method: "DELETE" }),
  branches: (repo: string) => call<{ default: string; branches: string[] }>(`/api/repos/${repo}/branches`),
  commits: (repo: string, page = 1, branch = "") =>
    call<CommitPage>(`/api/repos/${repo}/commits?` + new URLSearchParams({ page: String(page), ...(branch ? { branch } : {}) })),
  generate: (repo: string, branch: string, sha: string) => call<Build>(`/api/repos/${repo}/build`, json("POST", { branch, sha })),
  log: (before = 0) => call<LogEntry[]>(`/api/log?` + new URLSearchParams(before ? { before: String(before) } : {})),
  explore: () => call<Explore>("/api/explore"),
  exploreNow: () => call<Explore>("/api/explore", { method: "POST" }),
  exploreSettings: (s: { daily?: boolean; dismiss?: string[] }) => call<Explore>("/api/explore", json("PUT", s)),
};

// ------------------------------------------------------------------ atlases built on the server
export interface Recipe {
  on: boolean;
  design: string; // .kicad_pro, or an Altium .PrjPcb (converted first)
  convert: string; // for Altium: a command that writes a KiCad project into $OUT
  title: string;
  branches: string[];
  render: boolean;
}

export interface Build {
  id: number;
  repo: string;
  branch: string;
  sha: string;
  created: string;
  status: "queued" | "running" | "done" | "failed" | "skipped";
  note: string;
  queued: string;
  started: string;
  finished: string;
  version: number | null;
}

export interface BuildInfo {
  repo: string;
  why_not: string; // "" when the server can build
  recipe: Recipe; // the board's own settings
  use: Recipe; // what a build uses: with the design found by itself and the server's convert command where they name none
  missing: string; // what the settings lack to build, "" if nothing
  convert_default: string; // the server's command that converts Altium designs (BOARDATLAS_CONVERT)
  branches: string[]; // the server's default branches
  minutes: number;
  builds: Build[]; // newest first
}

export const buildLogUrl = (id: number) => `/api/builds/${id}/log`;

/** A commit of a watched repository, with the atlases made of it and its latest build. */
export interface Commit {
  sha: string;
  date: string;
  title: string;
  author: string;
  tags: string[]; // the repository's tags on it
  versions: Version[];
  build: Build | null;
}

export interface CommitPage {
  branch: string;
  page: number;
  more: boolean; // there are older commits
  fresh: boolean; // false: the server's copy, renewed in the background now
  commits: Commit[];
}

/** One entry of the pull log: what was pulled, generated or uploaded, or could not be read. */
export interface LogEntry {
  id: number;
  at: string;
  until: string; // folded quiet checks: the last of them
  count: number;
  kind: "pulled" | "made" | "failed" | "upload" | "trouble" | "quiet" | "watch" | "synced";
  project: string;
  text: string;
  versions: Version[];
  build: number | null;
  by: string;
}

/** A repository of the organisation with boards in it. */
export interface ExploreRepo {
  repo: string;
  branch: string;
  archived: boolean;
  releases: number; // releases with viewer files
  artifacts: number; // CI atlases
  kicad: number; // KiCad projects
  altium: number; // Altium projects
  watched: boolean;
}

export interface Explore {
  org: string;
  at: string | null;
  looked: number;
  hidden: number; // repositories without atlases or a design
  private: number; // of those looked through: private ones (the token was given them); the rest are public
  error: string;
  daily: boolean;
  running: boolean;
  repos: ExploreRepo[];
  unwatched: string[]; // to point out (not dismissed)
}

export const renderUrl = (id: number, side: "F" | "B" = "F") => `/api/render/${id}${side === "B" ? "?side=B" : ""}`;
// a version's address: its lasting one if it is known (the viewer shows that one anyway)
export const openUrl = (v: number | Version) => (typeof v === "number" ? `/v/${v}` : v.link || `/v/${v.id}`);
export function compareUrl(older: number | Version, newer: number | Version): string {
  if (typeof older !== "number" && typeof newer !== "number" && older.name && newer.name) {
    const path = newer.project.split("/").map(encodeURIComponent).join("/");
    return `/p/${path}/compare/${encodeURIComponent(older.name)}...${encodeURIComponent(newer.name)}`;
  }
  const id = (v: number | Version) => (typeof v === "number" ? v : v.id);
  return `/compare?a=${id(older)}&b=${id(newer)}`;
}

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const STEPS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600], ["month", 30 * 24 * 3600], ["week", 7 * 24 * 3600],
  ["day", 24 * 3600], ["hour", 3600], ["minute", 60],
];

/** "3 hours ago", "yesterday", "just now" */
export function ago(iso: string | null): string {
  if (!iso) return "never";
  const t = Date.parse(iso.includes("T") ? iso : iso.replace(" ", "T"));
  if (Number.isNaN(t)) return iso;
  const s = (t - Date.now()) / 1000;
  for (const [unit, size] of STEPS) if (Math.abs(s) >= size) return relative.format(Math.round(s / size), unit);
  return "just now";
}

/** "14 Dec 2026, 09:48" in the reader's time zone */
export const when = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

// ------------------------------------------------------------------ systems: boards joined by connectors
export type Mapping = "direct" | "reverse" | "swap" | "reverse-swap";
export type PinMap = Mapping | Record<string, string>;

/** How two connectors' pins meet (src/boardatlas/system.py MAPPINGS) */
export const MAPPINGS: { pins: Mapping; text: string; hint: string }[] = [
  { pins: "direct", text: "Pin to pin", hint: "1→1" },
  { pins: "reverse", text: "Turned around", hint: "1→N" },
  { pins: "swap", text: "Mirrored, rows swap", hint: "1→2" },
  { pins: "reverse-swap", text: "Mirrored, ends swap", hint: "1→N−1" },
];
export const mappingText = (m: string) => MAPPINGS.find((x) => x.pins === m)?.text ?? m;

export interface SystemDefinition {
  name: string;
  boards: Record<string, { project?: string; version?: string; atlas?: string }>;
  connections: { a: string; b: string; pins?: PinMap }[];
  through: string[];
}

export interface SystemInfo {
  slug: string;
  definition: SystemDefinition;
  boards: Record<string, {
    project: string; version: string; resolved: Version | null;
    connectors: [string, number, string][]; // reference, pins, value
    parts: [string, number, string][]; // the parts with the most pins
  }>;
}

export interface SystemSummary {
  slug: string;
  name: string;
  boards: Record<string, { project?: string; version?: string }>;
  connections: number;
}

export interface Suggestion {
  a: string;
  b: string;
  pins: Mapping;
  score: number;
  compared: number;
  a_value: string;
  b_value: string;
}

export interface Issue {
  kind: "one-sided" | "pair" | "power" | "missing";
  connection: string;
  message: string;
  pins?: string;
  a?: string | null;
  b?: string | null;
}

export interface Hop {
  kind: "connector" | "part";
  label?: string;
  from?: { board: string; ref: string; pad: string };
  to?: { board: string; ref: string; pad: string };
  board?: string;
  ref?: string;
  value?: string;
}

export interface TraceNet {
  board: string;
  net: string;
  power: boolean;
  pins: { ref: string; pad: string; value: string }[];
  more: number;
  from: { net: number; via: Hop } | null;
}

export interface Trace {
  start: { board: string; net: string; pin: string | null };
  nets: TraceNet[];
  boards: string[];
  versions: Record<string, number>;
}

export interface Found {
  start: string;
  board: string;
  label: string;
  kind: "net" | "pin";
  net?: string;
}

export interface PinRow {
  pin: string;
  net: string | null;
  kind: "signal" | "supply" | "elsewhere" | "unconnected";
  to: string[];
  to_net: string | null;
  route: { board: string; net: string }[];
  hops: string[];
}

export interface PinTable {
  source: { board: string; ref: string; value: string };
  target: { board: string; ref: string; value: string };
  rows: PinRow[];
  counts: Partial<Record<PinRow["kind"], number>>;
  versions: Record<string, Version>;
}

/** A part as it lies on its board (mm): its pads are [number, x, y, w, h, shape, angle, net]. */
export interface PartView {
  board: string;
  ref: string;
  value: string;
  side: "F" | "B";
  x: number;
  y: number;
  rot: number;
  box: [number, number, number, number];
  bbox: [number, number, number, number] | null;
  renders: ("F" | "B")[];
  pads: [string, number, number, number, number, string, number, string | null][];
}

export interface Fit {
  pins: Mapping;
  score: number | null; // share of signal pins whose names agree
  compared: number;
  supplies: number; // supply and ground pins that meet (not in the score)
  supplies_agree: number;
  example: string; // "1→40"
  rows: { a: string; a_net: string | null; b: string; b_net: string | null; agree: number | null }[];
}

export interface MateInfo {
  a: PartView;
  b: PartView;
  versions: Record<string, number>;
  fits: Fit[]; // best first
  saved: string | null; // the mapping the system has for these two
}

const json = (method: string, body: unknown): RequestInit => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

export const systemsApi = {
  list: () => call<SystemSummary[]>("/api/systems"),
  create: (d: Partial<SystemDefinition>) => call<SystemInfo>("/api/systems", json("POST", d)),
  get: (slug: string) => call<SystemInfo>(`/api/systems/${slug}`),
  save: (slug: string, d: SystemDefinition) => call<SystemInfo>(`/api/systems/${slug}`, json("PUT", d)),
  remove: (slug: string) => call<{ ok: boolean }>(`/api/systems/${slug}`, { method: "DELETE" }),
  suggest: (slug: string) => call<Suggestion[]>(`/api/systems/${slug}/suggest`),
  check: (slug: string) => call<Issue[]>(`/api/systems/${slug}/check`),
  trace: (slug: string, start: string) => call<Trace>(`/api/systems/${slug}/trace?start=${encodeURIComponent(start)}`),
  find: (slug: string, q: string) => call<Found[]>(`/api/systems/${slug}/find?q=${encodeURIComponent(q)}`),
  mate: (slug: string, a: string, b: string, at: Record<string, string> = {}) =>
    call<MateInfo>(`/api/systems/${slug}/mate?` + new URLSearchParams({
      a, b, at: Object.entries(at).map(([k, v]) => `${k}=${v}`).join(","),
    })),
  /** at: some boards at other versions, e.g. {SENSOR: "v2"} */
  map: (slug: string, source: string, target: string, at: Record<string, string> = {}) =>
    call<PinTable>(`/api/systems/${slug}/map?` + new URLSearchParams({
      source, target, at: Object.entries(at).map(([b, v]) => `${b}=${v}`).join(","),
    })),
};

/** "1, 2, 3, 7, G1" -> "1–3, 7, G1" */
export function ranges(pins: string[]): string {
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) out.push(run.length === 1 ? run[0] : `${run[0]}–${run[run.length - 1]}`);
    run = [];
  };
  for (const p of pins) {
    if (/^\d+$/.test(p) && run.length && Number(p) === Number(run[run.length - 1]) + 1) {
      run.push(p);
      continue;
    }
    flush();
    if (/^\d+$/.test(p)) run = [p];
    else out.push(p);
  }
  flush();
  return out.join(", ");
}
