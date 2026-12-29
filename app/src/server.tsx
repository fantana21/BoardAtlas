import { ChevronDown } from "lucide-react";
import { useEffect, useState } from "react";

/** A version of the project, as the BoardAtlas server lists it. */
export interface ServerVersion {
  id: number;
  label: string;
  kind: "release" | "commit" | "file";
  created: string;
  tags?: string[]; // a release's: the other tags on its commit (the same version)
  name?: string; // its lasting name (a label, a commit's hash), if it has one
  link?: string; // its lasting address on the server
}

/** On a page of the BoardAtlas server: where it is (else null, e.g. an atlas file opened as is). */
export const onServer = () => window.KV_SERVER ?? null;

let listed: Promise<ServerVersion[]> | null = null;
let known: ServerVersion[] = [];
/** The project's versions, newest first. */
export function serverVersions(): Promise<ServerVersion[]> {
  const s = onServer();
  if (!s) return Promise.resolve([]);
  listed ??= fetch(`/api/projects/${s.project.split("/").map(encodeURIComponent).join("/")}`, { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : { versions: [] }))
    .then((j) => (known = j.versions as ServerVersion[]))
    .catch(() => []);
  return listed;
}

export function useServerVersions(): ServerVersion[] {
  const [versions, setVersions] = useState<ServerVersion[]>([]);
  useEffect(() => {
    serverVersions().then(setVersions);
  }, []);
  return versions;
}

const projectPath = () => onServer()!.project.split("/").map(encodeURIComponent).join("/");
// lasting addresses, by the versions' names (else the server's numbers)
export const viewUrl = (id: number) => known.find((v) => v.id === id)?.link ?? `/v/${id}`;
export function compareUrl(older: number, newer: number): string {
  const a = known.find((v) => v.id === older)?.name, b = known.find((v) => v.id === newer)?.name;
  return a && b ? `/p/${projectPath()}/compare/${encodeURIComponent(a)}...${encodeURIComponent(b)}` : `/compare?a=${older}&b=${newer}`;
}
export const projectUrl = () => `/p/${projectPath()}`;

/** The address bar shows this page's lasting address, not the server's numbers (a link to the
 *  latest release stays one). */
export function lastingAddress(): void {
  const s = onServer();
  if (!s) return;
  serverVersions().then(() => {
    if (/\/latest\/?$/.test(location.pathname)) return;
    const url = s.compare ? compareUrl(s.compare.a, s.compare.b) : viewUrl(s.id);
    const here = decodeURIComponent(location.pathname + location.search);
    if (decodeURIComponent(url) !== here) history.replaceState(history.state, "", url + location.hash);
  });
}

/** The version to compare a version with: the one before it of the same kind (the release
 *  before a release), else the one just before it. */
export function before(versions: ServerVersion[], id: number): ServerVersion | undefined {
  const i = versions.findIndex((v) => v.id === id);
  if (i < 0) return undefined;
  const older = versions.slice(i + 1);
  return older.find((v) => v.kind === versions[i].kind) ?? older[0];
}

// as the project page and the Systems pages group them
const GROUPS: [ServerVersion["kind"], string][] = [["release", "Releases"], ["commit", "Commits"], ["file", "Uploads and files"]];

/** A choice of the project's versions, grouped by kind. */
export function VersionSelect({ value, versions, onChange, title, className = "" }: {
  value: number; versions: ServerVersion[]; onChange: (id: number) => void; title: string; className?: string;
}) {
  const here = versions.find((v) => v.id === value);
  return (
    <label className={`relative inline-flex ${className}`} title={title}>
      <select value={value} onChange={(e) => onChange(Number(e.target.value))}
              className="h-7 max-w-52 appearance-none truncate rounded-md border border-zinc-300 bg-white pr-7 pl-2 text-xs font-medium text-zinc-800 outline-none hover:border-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
        {!here && <option value={value}>{onServer()?.id === value ? onServer()!.label : `version ${value}`}</option>}
        {GROUPS.map(([kind, name]) => {
          const of = versions.filter((v) => v.kind === kind);
          return of.length > 0 && (
            <optgroup key={kind} label={name}>
              {of.map((v) => <option key={v.id} value={v.id}>{[v.label, ...(v.tags ?? [])].join(" / ")}</option>)}
            </optgroup>
          );
        })}
      </select>
      <ChevronDown size={13} className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-zinc-400" />
    </label>
  );
}
