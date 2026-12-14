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
}

export interface ProjectSummary {
  project: string;
  title: string;
  count: number;
  newest: Version;
  release: Version | null;
}

export interface ProjectDetail {
  project: string;
  title: string;
  versions: Version[]; // newest first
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
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return (await r.json()) as T;
}

export const api = {
  me: () => call<Me>("/api/me"),
  projects: () => call<ProjectSummary[]>("/api/projects"),
  project: (name: string) => call<ProjectDetail>(`/api/projects/${name}`),
  status: () => call<Status>("/api/status"),
  refresh: () => call<{ ok: boolean }>("/api/refresh", { method: "POST" }),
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
