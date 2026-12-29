"""The server's store: atlas files in a folder, indexed in SQLite."""
from __future__ import annotations

import hashlib
import re
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from boardatlas.compare import page_data

SCHEMA = """
create table if not exists versions (
    id integer primary key autoincrement,  -- never given twice: pictures, links and the log go by it
    project text not null,      -- e.g. owner/repo
    label text not null,        -- what the version is called: a tag, or branch and commit
    kind text not null,         -- release, commit or file
    ref text not null,          -- tag or branch
    sha text not null default '',
    created text not null,      -- ISO 8601, UTC
    source text not null unique,-- where it came from (asset or artifact id, file), to fetch it once
    file text not null,         -- relative to the data folder
    size integer not null,
    title text not null default '',
    atlas text not null default '', -- the version label the atlas carries
    tags text not null default ''   -- a release's: the other tags on its commit, separated by spaces
);
create index if not exists versions_project on versions(project, created);
create table if not exists builds (     -- atlases the server builds itself (builds.py)
    id integer primary key autoincrement,  -- never given twice: its log file goes by it
    repo text not null,
    branch text not null,
    sha text not null,
    created text not null,      -- the commit's time
    recipe text not null,       -- which build settings (recipe_key)
    status text not null,       -- queued, running, done, failed, skipped, removed (kept: not built again)
    note text not null default '',
    queued text not null,
    started text not null default '',
    finished text not null default '',
    version integer,            -- the version it made
    requested_by text not null default ''  -- who asked for it on the page ('' = by itself)
);
create index if not exists builds_repo on builds(repo, id);
create table if not exists events (     -- the log of what was pulled, made and could not be read
    id integer primary key,
    at text not null,           -- when (UTC); for folded quiet checks the first of them
    until text not null default '',  -- folded quiet checks: the last of them
    count integer not null default 1,
    kind text not null,         -- pulled, made, failed, upload, trouble, quiet, watch
    project text not null default '',
    text text not null,
    versions text not null default '',  -- the versions it is about: ids, comma separated
    build integer,              -- the build it is about
    by text not null default ''
);
"""


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


@dataclass
class Version:
    id: int
    project: str
    label: str
    kind: str
    ref: str
    sha: str
    created: str
    source: str
    file: str
    size: int
    title: str
    atlas: str
    tags: list[str] = field(default_factory=list)  # a release's: the other tags on its commit

    def called(self, name: str) -> bool:
        """Whether the version goes by this name: its label, or another tag on its commit."""
        return name == self.label or name in self.tags


def _version(row: sqlite3.Row) -> Version:
    return Version(**{**dict(row), "tags": row["tags"].split()})


def preferred(versions: list[Version]) -> Version | None:
    """The version to show a project by: the newest with a label of its own (a release, else an
    upload or file), a build of a branch only if there is nothing else. `versions` newest first."""
    return next((v for kind in ("release", "file", "commit") for v in versions if v.kind == kind), None)


class Store:
    def __init__(self, data_dir: Path):
        self.dir = data_dir
        (self.dir / "atlases").mkdir(parents=True, exist_ok=True)
        (self.dir / "compared").mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(self.dir / "index.db", check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.executescript(SCHEMA)
        # an index from an earlier version: what it lacks
        if "requested_by" not in {r[1] for r in self._db.execute("PRAGMA table_info(builds)")}:
            self._db.execute("alter table builds add column requested_by text not null default ''")
            self._db.commit()
        if "tags" not in {r[1] for r in self._db.execute("PRAGMA table_info(versions)")}:
            self._db.execute("alter table versions add column tags text not null default ''")
            self._db.commit()
        self._never_twice()

    def _never_twice(self) -> None:
        """Earlier indexes gave a removed version's or build's number to the next one, so cached
        pictures, comparisons, logs and links to it showed another board. Number them on from the
        highest number ever used, and drop the links that now point into another project."""
        db = self._db
        tables = {r[0]: r[1] for r in db.execute("select name, sql from sqlite_master where type = 'table'")}
        if all("autoincrement" in (tables.get(t) or "").lower() for t in ("versions", "builds")):
            return

        def numbers(folder: str, pattern: str) -> list[int]:
            return [int(m.group(1)) for f in (self.dir / folder).glob("*")
                    if (m := re.match(pattern, f.name))]

        events = db.execute("select versions, build from events").fetchall()
        used_versions = [*(r[0] for r in db.execute("select id from versions")),
                         *(r[0] for r in db.execute("select version from builds where version is not null")),
                         *(int(n) for e in events for n in e[0].split(",") if n.isdigit()),
                         *numbers("renders", r"(\d{1,9})(?:-B)?\.png$"), *numbers("compared", r"(\d+)-"),
                         *numbers("compared", r"\d+-(\d+)\.")]
        used_builds = [*(r[0] for r in db.execute("select id from builds")),
                       *(e[1] for e in events if e[1] is not None), *numbers("builds", r"(\d+)\.log$")]
        db.commit()
        db.execute("begin")
        for table, used in (("versions", used_versions), ("builds", used_builds)):
            cols = ", ".join(r[1] for r in db.execute(f"PRAGMA table_info({table})"))
            sql = re.search(rf"create table if not exists {table} \(.*?\n\);", SCHEMA, re.S).group(0)
            db.execute(f"alter table {table} rename to {table}_old")
            db.execute(sql)
            db.execute(f"insert into {table} ({cols}) select {cols} from {table}_old")
            db.execute(f"drop table {table}_old")
            db.execute("delete from sqlite_sequence where name = ?", (table,))
            db.execute("insert into sqlite_sequence (name, seq) values (?, ?)", (table, max(used, default=0)))
        db.execute("create index if not exists versions_project on versions(project, created)")
        db.execute("create index if not exists builds_repo on builds(repo, id)")
        # links made before: a number that now belongs to another project's version leads nowhere
        project = {r[0]: r[1].lower() for r in db.execute("select id, project from versions")}
        for eid, ids, where in db.execute("select id, versions, project from events where versions != '' and project != ''").fetchall():
            keep = [n for n in ids.split(",") if not n.isdigit() or project.get(int(n), where.lower()) == where.lower()]
            if len(keep) != len(ids.split(",")):
                db.execute("update events set versions = ? where id = ?", (",".join(keep), eid))
        for bid, repo, vid in db.execute("select id, repo, version from builds where version is not null").fetchall():
            if project.get(vid, repo.lower()) != repo.lower():
                db.execute("update builds set version = null where id = ?", (bid,))
        repo = {r[0]: r[1].lower() for r in db.execute("select id, repo from builds")}
        for eid, bid, where in db.execute("select id, build, project from events where build is not null and project != ''").fetchall():
            if repo.get(bid, where.lower()) != where.lower():
                db.execute("update events set build = null where id = ?", (eid,))
        db.commit()

    def _rows(self, sql: str, *args) -> list[Version]:
        with self._lock:
            return [_version(r) for r in self._db.execute(sql, args).fetchall()]

    def set_created(self, source: str, created: str) -> None:
        """Correct a version's time (a release's, which was once its file's)."""
        with self._lock:
            if self._db.execute("update versions set created = ? where source = ? and created != ?",
                                (created, source, created)).rowcount:
                self._db.commit()

    def has(self, source: str) -> bool:
        with self._lock:
            return self._db.execute("select 1 from versions where source = ?", (source,)).fetchone() is not None

    def add(self, project: str, label: str, kind: str, ref: str, sha: str, created: str, source: str,
            page: bytes) -> Version:
        """Store an atlas page; raises ValueError if it is not one."""
        data = page_data(page.decode("utf-8", errors="replace"))
        if data is None:
            raise ValueError(f"{source}: not a BoardAtlas page")
        digest = hashlib.sha256(page).hexdigest()[:16]
        rel = Path("atlases") / re.sub(r"[^A-Za-z0-9._-]+", "_", project) / f"{digest}.html"
        (self.dir / rel).parent.mkdir(parents=True, exist_ok=True)
        (self.dir / rel).write_bytes(page)
        with self._lock:
            if kind == "release":  # a release's file built again replaces the one before
                old = self._db.execute("select id, file from versions where project = ? and kind = 'release'"
                                       " and label = ? and source != ?", (project, label, source)).fetchall()
                for row in old:
                    self._db.execute("delete from versions where id = ?", (row["id"],))
                    still = self._db.execute("select 1 from versions where file = ?", (row["file"],)).fetchone()
                    if not still and row["file"] != rel.as_posix():
                        self._drop_file(row["file"])
            self._db.execute(
                "insert or ignore into versions (project, label, kind, ref, sha, created, source, file, size, title, atlas)"
                " values (?,?,?,?,?,?,?,?,?,?,?)",
                (project, label, kind, ref, sha, created or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                 source, rel.as_posix(), len(page), data.get("title", ""), data.get("version", "")))
            self._db.commit()
            row = self._db.execute("select * from versions where source = ?", (source,)).fetchone()
        return _version(row)

    # ------------------------------------------------------------ the log (events)
    def event_add(self, kind: str, text: str, project: str = "", versions: list[int] | None = None,
                  build: int | None = None, by: str = "") -> int:
        with self._lock:
            cur = self._db.execute(
                "insert into events (at, kind, project, text, versions, build, by) values (?,?,?,?,?,?,?)",
                (now(), kind, project, text, ",".join(str(v) for v in versions or []), build, by))
            self._db.commit()
            return cur.lastrowid

    def event_quiet(self, text: str) -> None:
        """A check that found nothing: folded into the newest entry if that is one too."""
        with self._lock:
            last = self._db.execute("select id, kind from events order by id desc limit 1").fetchone()
            if last and last["kind"] == "quiet":
                self._db.execute("update events set until = ?, count = count + 1, text = ? where id = ?",
                                 (now(), text, last["id"]))
            else:
                self._db.execute("insert into events (at, until, kind, text) values (?,?,?,?)", (now(), now(), "quiet", text))
            self._db.commit()

    def events(self, before: int | None = None, limit: int = 60) -> list[dict]:
        """Newest first; before: only entries older than that id (for paging)."""
        rows = self._builds("select * from events" + (" where id < ?" if before else "") + " order by id desc limit ?",
                            *([before] if before else []), limit)
        for r in rows:
            r["versions"] = [int(v) for v in r["versions"].split(",") if v]
        return rows

    def last_trouble(self, project: str) -> str:
        rows = self._builds("select text from events where kind = 'trouble' and project = ? order by id desc limit 1", project)
        return rows[0]["text"] if rows else ""

    def max_version_id(self) -> int:
        rows = self._query("select coalesce(max(id), 0) from versions")
        return rows[0][0]

    def versions_after(self, vid: int) -> list[Version]:
        return self._rows("select * from versions where id > ? order by id", vid)

    def new_since(self, when: str) -> int:
        """How many versions arrived since a time (pulled, made or uploaded)."""
        return self._query("select count(*) from versions v where exists (select 1 from events e where e.at >= ?"
                           " and (',' || e.versions || ',') like ('%,' || v.id || ',%'))", when)[0][0]

    def rename(self, vid: int, label: str, sha: str) -> None:
        """A release whose tag was renamed: the version takes its new name (and commit)."""
        with self._lock:
            self._db.execute("update versions set label = ?, ref = ?, sha = ? where id = ?", (label, label, sha, vid))
            self._db.commit()

    def set_sha(self, vid: int, sha: str) -> None:
        with self._lock:
            self._db.execute("update versions set sha = ? where id = ?", (sha, vid))
            self._db.commit()

    def set_tags(self, project: str, tags: dict[str, list[str]]) -> None:
        """Note the other tags on the releases' commits (tags: a repository's, by commit)."""
        with self._lock:
            for vid, label, sha, had in self._db.execute(
                    "select id, label, sha, tags from versions where project = ? and kind = 'release'", (project,)).fetchall():
                others = " ".join(sorted(t for t in tags.get(sha, []) if t != label))
                if others != had:
                    self._db.execute("update versions set tags = ? where id = ?", (others, vid))
            self._db.commit()

    def remove(self, vid: int) -> None:
        """Forget a version, and its file if no other version shares it."""
        with self._lock:
            row = self._db.execute("select file from versions where id = ?", (vid,)).fetchone()
            if row is None:
                return
            self._db.execute("delete from versions where id = ?", (vid,))
            self._db.commit()
            if not self._db.execute("select 1 from versions where file = ?", (row["file"],)).fetchone():
                self._drop_file(row["file"])

    def picture(self, v: Version, side: str = "F") -> Path:
        """Where a board side's picture from a version's atlas is kept: by the atlas, not by the
        version's number, so a picture never belongs to another board."""
        return self.dir / "renders" / f"{Path(v.file).stem}{'-B' if side == 'B' else ''}.png"

    def _drop_file(self, rel: str) -> None:
        """An atlas no version has any more, with its pictures."""
        (self.dir / rel).unlink(missing_ok=True)
        for side in "FB":
            (self.dir / "renders" / f"{Path(rel).stem}{'-B' if side == 'B' else ''}.png").unlink(missing_ok=True)

    def builds_forget(self, repo: str) -> list[int]:
        """Forget a repository's builds (none may be running); returns their ids, for their logs."""
        with self._lock:
            ids = [r[0] for r in self._db.execute("select id from builds where repo = ? collate nocase", (repo,)).fetchall()]
            self._db.execute("delete from builds where repo = ? collate nocase", (repo,))
            self._db.commit()
        return ids

    # ------------------------------------------------------------ builds (builds.py)
    def _builds(self, sql: str, *args) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, args).fetchall()]

    def build_add(self, repo: str, branch: str, sha: str, created: str, recipe: str, status: str = "queued",
                  note: str = "", by: str = "") -> int:
        with self._lock:
            cur = self._db.execute(
                "insert into builds (repo, branch, sha, created, recipe, status, note, queued, requested_by)"
                " values (?,?,?,?,?,?,?,?,?)",
                (repo, branch, sha, created or now(), recipe, status, note, now(), by))
            self._db.commit()
            return cur.lastrowid

    def build_set(self, bid: int, **fields) -> None:
        with self._lock:
            self._db.execute(f"update builds set {', '.join(f'{k} = ?' for k in fields)} where id = ?",
                             (*fields.values(), bid))
            self._db.commit()

    def build_get(self, bid: int) -> dict | None:
        rows = self._builds("select * from builds where id = ?", bid)
        return rows[0] if rows else None

    def builds(self, repo: str | None = None, status: str | None = None, limit: int = 30) -> list[dict]:
        """Newest first; without a status, those removed on the page are left out."""
        where = [w for w, v in (("repo = ? collate nocase", repo), ("status = ?", status)) if v is not None]
        args = [v for v in (repo, status) if v is not None]
        if status is None:
            where.append("status != 'removed'")
        return self._builds("select * from builds" + (" where " + " and ".join(where) if where else "")
                            + " order by id desc limit ?", *args, limit)

    def build_next(self) -> dict | None:
        rows = self._builds("select * from builds where status = 'queued' order by id limit 1")
        return rows[0] if rows else None

    def build_seen(self, repo: str, sha: str, recipe: str) -> bool:
        """Built, building, waiting, failed or skipped already with these settings."""
        return bool(self._builds("select id from builds where repo = ? collate nocase and sha = ? and recipe = ? limit 1",
                                 repo, sha, recipe))

    def build_last(self, repo: str, branch: str) -> dict | None:
        rows = self._builds("select * from builds where repo = ? collate nocase and branch = ? and status = 'done'"
                            " and sha not like 'upload:%' order by id desc limit 1", repo, branch)  # commits only
        return rows[0] if rows else None

    def projects(self) -> list[tuple[str, int, Version]]:
        """(project, number of versions, newest version), by project name."""
        out = []
        for (name,) in self._query("select distinct project from versions order by project collate nocase"):
            versions = self.versions(name)
            out.append((name, len(versions), versions[0]))
        return out

    def _query(self, sql: str, *args) -> list[tuple]:
        with self._lock:
            return [tuple(r) for r in self._db.execute(sql, args).fetchall()]

    def versions(self, project: str, every: bool = False) -> list[Version]:
        """A project's versions, newest first. Releases of several tags on one commit are one
        version, the one released first, with all the tags (every: each release by itself)."""
        found = self._rows("select * from versions where project = ? order by created desc, id desc", project)
        if every:
            return found
        first: dict[str, Version] = {}  # commit -> its release
        for v in reversed(found):
            if v.kind == "release" and v.sha:
                shown = first.setdefault(v.sha, v)
                shown.tags += [t for t in (v.label, *v.tags) if not shown.called(t)]
        return [v for v in found if v.kind != "release" or not v.sha or first[v.sha] is v]

    def get(self, vid: int) -> Version | None:
        rows = self._rows("select * from versions where id = ?", vid)
        return rows[0] if rows else None

    def page(self, v: Version) -> str:
        return (self.dir / v.file).read_text(encoding="utf-8")
