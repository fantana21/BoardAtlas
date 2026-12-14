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
  uploaded: boolean; // uploaded on the page (so it can be removed there)
}

export interface ProjectSummary {
  project: string;
  title: string;
  count: number;
  newest: Version;
  release: Version | null;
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
}

export interface Sources {
  github: boolean; // the server has a token, so repositories can be added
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
  upload: (project: string, label: string, file: File) =>
    call<Version>(`/api/upload?${new URLSearchParams({ project, label })}`, {
      method: "POST", body: file, headers: { "Content-Type": "text/html" },
    }),
  removeVersion: (id: number) => call<{ ok: boolean }>(`/api/versions/${id}`, { method: "DELETE" }),
};

export const renderUrl = (id: number) => `/api/render/${id}`;
export const openUrl = (id: number) => `/v/${id}`;
export const compareUrl = (older: number, newer: number) => `/compare?a=${older}&b=${newer}`;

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
export type PinMap = "direct" | "reverse" | Record<string, string>;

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
  pins: "direct" | "reverse";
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
