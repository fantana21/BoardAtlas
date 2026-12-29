"""Where atlases come from: GitHub release files and CI artifacts (fetched by the server, so it
needs no inbound access), and a folder (atlases copied there by hand)."""
from __future__ import annotations

import io
import json
import logging
import re
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import httpx

from .builds import Builder, Recipes
from .explore import Explorer
from .config import Settings
from .store import Store

log = logging.getLogger("boardatlas.server")


class GitHub:
    def __init__(self, s: Settings, transport: httpx.BaseTransport | None = None):  # transport: for tests
        self.s = s
        self.http = httpx.Client(base_url=s.github_api, timeout=120, follow_redirects=True, transport=transport, headers={
            "Authorization": f"Bearer {s.github_token}", "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "boardatlas-server"})

    def json(self, path: str, **params) -> dict | list:
        r = self.http.get(path, params=params)
        r.raise_for_status()
        return r.json()

    def head(self, repo: str, branch: str) -> tuple[str, str] | None:
        """(sha, time) of a branch's newest commit, or None if there is no such branch."""
        r = self.http.get(f"/repos/{repo}/commits/{branch}")
        if r.status_code in (404, 409, 422):
            return None
        r.raise_for_status()
        j = r.json()
        return j["sha"], j["commit"]["committer"]["date"]

    def commits(self, repo: str, branch: str, page: int = 1, per_page: int = 30) -> list[dict]:
        """A branch's commits, newest first: sha, time, first line of the message, author."""
        r = self.http.get(f"/repos/{repo}/commits", params={"sha": branch, "page": page, "per_page": per_page})
        if r.status_code in (404, 409, 422):
            return []
        r.raise_for_status()
        return [{"sha": c["sha"], "date": c["commit"]["committer"]["date"],
                 "title": (c["commit"]["message"] or "").split("\n", 1)[0][:200],
                 "author": ((c["commit"].get("author") or {}).get("name") or "")} for c in r.json()]

    def tags(self, repo: str, most: int = 300) -> dict[str, list[str]]:
        """A repository's tags, by the commit they point to."""
        out: dict[str, list[str]] = {}
        for page in range(1, most // 100 + 1):
            r = self.http.get(f"/repos/{repo}/tags", params={"per_page": 100, "page": page})
            if r.status_code in (404, 409):
                break
            r.raise_for_status()
            batch = r.json()
            for t in batch:
                out.setdefault(t["commit"]["sha"], []).append(t["name"])
            if len(batch) < 100:
                break
        return out

    def changed(self, repo: str, base: str, head: str) -> list[str] | None:
        """The files changed between two commits, or None if GitHub cannot say (all of them)."""
        r = self.http.get(f"/repos/{repo}/compare/{base}...{head}")
        if r.status_code != 200:
            return None
        files = r.json().get("files") or []
        return None if len(files) >= 300 else [f["filename"] for f in files]  # GitHub lists 300 at most

    def tarball(self, repo: str, sha: str, dest: Path) -> None:
        """The repository's files at a commit, as GitHub's source download (.tar.gz)."""
        with self.http.stream("GET", f"/repos/{repo}/tarball/{sha}") as r:
            r.raise_for_status()
            with open(dest, "wb") as f:
                for chunk in r.iter_bytes(1 << 20):
                    f.write(chunk)

    def org_repos(self, owner: str, most: int = 1000) -> list[dict]:
        """The repositories of an organisation (or a user) that the token can read."""
        base = f"/orgs/{owner}/repos"
        if self.http.get(base, params={"per_page": 1}).status_code == 404:
            base = f"/users/{owner}/repos"
        out: list[dict] = []
        for page in range(1, most // 100 + 1):
            batch = self.json(base, per_page=100, page=page, type="all")
            out += batch
            if len(batch) < 100:
                break
        return out

    def files(self, repo: str, ref: str) -> list[str]:
        """Every file's path at a branch or commit."""
        j = self.json(f"/repos/{repo}/git/trees/{ref}", recursive="1")
        return [t["path"] for t in j.get("tree", []) if t.get("type") == "blob"]

    def repo(self, name: str) -> str | None:
        """The repository's name as GitHub spells it, or None if the token cannot see it."""
        r = self.http.get(f"/repos/{name}")
        if r.status_code in (401, 403, 404):
            return None
        r.raise_for_status()
        return r.json()["full_name"]

    def releases(self, store: Store, repo: str) -> int:
        """Viewer files attached to releases; returns how many were new. Versions of releases that
        were renamed take the new name; those whose release or file is gone are removed."""
        added = 0
        listing, page = [], 1
        while True:  # every release, not only the newest 100: what is not listed is removed
            batch = self.json(f"/repos/{repo}/releases", per_page=100, page=page)
            listing += batch
            if len(batch) < 100:
                break
            page += 1
        current: dict[str, str] = {}  # the viewer files' sources -> their release's tag
        for rel in listing:
            if rel.get("draft"):
                continue
            when = rel.get("published_at") or rel.get("created_at") or ""  # the release's time, not its file's
            for asset in rel.get("assets", []):
                source = f"github:{repo}:asset:{asset['id']}:{asset['updated_at']}"  # replaced files count anew
                if not asset["name"].endswith(self.s.asset_suffix):
                    continue
                current[source] = rel["tag_name"]
                if store.has(source):
                    if when:  # fetched by an older server, with its file's time
                        store.set_created(source, when)
                    continue
                r = self.http.get(f"/repos/{repo}/releases/assets/{asset['id']}",
                                  headers={"Accept": "application/octet-stream"})
                r.raise_for_status()
                head = self.head(repo, rel["tag_name"])  # the tag's commit, to place the release among the commits
                try:
                    store.add(repo, rel["tag_name"], "release", rel["tag_name"], head[0] if head else "",
                              when or asset["updated_at"], source, r.content)
                    added += 1
                except ValueError as e:
                    log.warning("%s", e)
        self._tidy_releases(store, repo, current)
        return added

    def _tidy_releases(self, store: Store, repo: str, current: dict[str, str]) -> None:
        """Releases renamed or deleted on GitHub (or their viewer file): the same here."""
        renamed, gone = [], []
        prefix = f"github:{repo}:asset:"
        for v in store.versions(repo, every=True):
            if v.kind != "release" or not v.source.startswith(prefix):
                continue
            tag = current.get(v.source)
            if tag is None:
                store.remove(v.id)
                gone.append(v.label)
            elif tag != v.label:
                head = self.head(repo, tag)
                store.rename(v.id, tag, head[0] if head else "")
                renamed.append(f"{v.label} → {tag}")
        if renamed or gone:
            parts = ([plural(len(renamed), "release renamed", "releases renamed") + ": " + ", ".join(renamed)] if renamed else []) \
                + ([plural(len(gone), "release gone", "releases gone") + ": " + ", ".join(gone)] if gone else [])
            store.event_add("synced", "; ".join(parts), repo)
            log.info("%s: %s", repo, "; ".join(parts))

    def artifacts(self, store: Store, repo: str) -> int:
        """Viewers built by CI on the watched branches (kept by the server after GitHub expires them)."""
        added = 0
        listing = self.json(f"/repos/{repo}/actions/artifacts", name=self.s.artifact, per_page=100)
        for art in listing.get("artifacts", []):
            run = art.get("workflow_run") or {}
            branch, sha = run.get("head_branch") or "", run.get("head_sha") or ""
            source = f"github:{repo}:artifact:{art['id']}"
            if art.get("expired") or branch not in self.s.branches or store.has(source):
                continue
            r = self.http.get(art["archive_download_url"])
            r.raise_for_status()
            with zipfile.ZipFile(io.BytesIO(r.content)) as z:
                pages = [n for n in z.namelist() if n.endswith(".html")]
                if not pages:
                    continue
                try:
                    store.add(repo, f"{branch} · {sha[:7]}", "commit", branch, sha, art["created_at"], source,
                              z.read(pages[0]))
                    added += 1
                except ValueError as e:
                    log.warning("%s", e)
        return added


def scan_folder(store: Store, s: Settings) -> int:
    """Atlases put into a folder: <folder>/<project>/<label>.html (or <folder>/<label>.html)."""
    added = 0
    if not s.folder or not s.folder.is_dir():
        return 0
    for f in sorted(s.folder.rglob("*.html")):
        rel = f.relative_to(s.folder)
        project = rel.parent.as_posix() if rel.parent != rel.parent.parent else "local"
        st = f.stat()
        source = f"folder:{rel.as_posix()}:{int(st.st_mtime)}:{st.st_size}"
        if store.has(source):
            continue
        created = datetime.fromtimestamp(st.st_mtime, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            store.add(project, f.stem, "file", f.stem, "", created, source, f.read_bytes())
            added += 1
        except ValueError as e:
            log.warning("%s", e)
    return added


def unsigned(text: str) -> str:
    """An error message without the query strings of the links in it: a download link carries
    GitHub's signature there, which belongs in no log."""
    return re.sub(r"(https?://[^\s'\"?]+)\?[^\s'\"]*", r"\1?…", text)


def plural(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


REPO = re.compile(r"(?:https?://github\.com/)?([A-Za-z0-9-]+/[A-Za-z0-9._-]+?)(?:\.git)?/?(?:[/#?].*)?")


def repo_name(text: str) -> str | None:
    """owner/name from "owner/name" or a GitHub address; None if it is neither."""
    m = REPO.fullmatch(text.strip())
    return m.group(1) if m else None


class Repos:
    """The repositories the server watches: those in its settings (BOARDATLAS_REPOS) and those
    added on the web page (kept in data/repos.json)."""

    def __init__(self, s: Settings, data: Path):
        self.s, self.file = s, data / "repos.json"
        self._lock = threading.Lock()

    def added(self) -> list[dict]:
        try:
            return json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []

    def all(self) -> list[dict]:
        out = [{"repo": r, "by": "", "added": "", "fixed": True} for r in self.s.repos]
        known = {r.lower() for r in self.s.repos}
        return out + [{**r, "fixed": False} for r in self.added() if r["repo"].lower() not in known]

    def names(self) -> list[str]:
        return [r["repo"] for r in self.all()]

    def find(self, repo: str) -> dict | None:
        return next((r for r in self.all() if r["repo"].lower() == repo.lower()), None)

    def add(self, repo: str, by: str) -> dict:
        with self._lock:
            if self.find(repo):
                raise ValueError(f"{repo} is watched already")
            entry = {"repo": repo, "by": by, "added": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
            self._write(self.added() + [entry])
        return {**entry, "fixed": False}

    def remove(self, repo: str) -> None:
        """Stop watching a repository added on the page (KeyError if it is not one)."""
        with self._lock:
            items = self.added()
            left = [r for r in items if r["repo"].lower() != repo.lower()]
            if len(left) == len(items):
                raise KeyError(repo)
            self._write(left)

    def _write(self, items: list[dict]) -> None:
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, indent=2), encoding="utf-8")
        tmp.replace(self.file)


class Poller:
    """Fetches new versions now and every few minutes, in a background thread."""

    def __init__(self, store: Store, s: Settings):
        self.store, self.s = store, s
        self.repos = Repos(s, store.dir)
        self.gh = GitHub(s) if s.github_token else None
        self.recipes = Recipes(store.dir)
        self.builder = Builder(store, s, self.recipes, lambda: self.gh,
                               lambda project: (self.repos.find(project) or {}).get("repo"))
        self.explorer = Explorer(store.dir, s, self.repos.names, lambda: self.gh)
        self.last: dict = {"at": None, "added": 0, "errors": []}
        self._pages: dict[tuple, tuple[float, list]] = {}  # (repo, branch, page) -> (when, commits): the server's copy
        self._tags: dict[str, dict[str, list[str]]] = {}  # repo -> its tags by commit: the server's copy
        self._renewing: set[tuple] = set()
        self._pages_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="boardatlas-poller", daemon=True)

    def start(self) -> None:
        self._thread.start()
        self.builder.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        self.builder.stop()

    def poke(self) -> None:
        """Fetch now instead of at the next interval."""
        self._wake.set()

    # ---------------------------------------------------------------- the commit lists
    def branch(self, repo: str) -> str:
        return (self.recipes.get(repo)["branches"] or self.s.branches or ["main"])[0]

    def _fetch_page(self, key: tuple) -> list:
        commits = self.gh.commits(key[0], key[1], page=key[2])
        with self._pages_lock:
            self._pages[key] = (time.time(), commits)
        return commits

    def commit_page(self, repo: str, branch: str, page: int) -> tuple[list, bool]:
        """A page of a branch's commits, and whether it is fresh. The server keeps a copy, renewed
        at each check of the repositories (the first page) or when asked a minute later: then the
        copy answers at once and is renewed in the background (GitHub can take seconds)."""
        key = (repo, branch, page)
        with self._pages_lock:
            hit = self._pages.get(key)
        if hit is None:
            return self._fetch_page(key), True
        if time.time() - hit[0] < 60:
            return hit[1], True
        with self._pages_lock:
            if key in self._renewing:
                return hit[1], False
            self._renewing.add(key)

        def renew():
            try:
                self._fetch_page(key)
            except Exception as e:  # noqa: BLE001 - the copy stays
                log.warning("%s: commits: %s", repo, unsigned(str(e)))
            finally:
                with self._pages_lock:
                    self._renewing.discard(key)
        threading.Thread(target=renew, name="boardatlas-commits", daemon=True).start()
        return hit[1], False

    def tags_of(self, repo: str) -> dict[str, list[str]]:
        """A repository's tags by commit: the server's copy (renewed at each check), else from GitHub."""
        if repo.lower() not in self._tags:
            self._tags[repo.lower()] = self.gh.tags(repo)
        return self._tags[repo.lower()]

    def look_after(self, repo: str) -> None:
        """At each check: renew the copy of the newest commits and of the tags, place releases
        fetched before their commit was noted, and note the other tags on the releases' commits."""
        self._fetch_page((repo, self.branch(repo), 1))
        tags = self._tags[repo.lower()] = self.gh.tags(repo)
        for v in self.store.versions(repo, every=True):
            if v.kind == "release" and not v.sha:
                head = self.gh.head(repo, v.ref)
                if head:
                    self.store.set_sha(v.id, head[0])
        self.store.set_tags(repo, tags)

    def poll_once(self) -> None:
        before = self.store.max_version_id()
        added, errors = scan_folder(self.store, self.s), []
        for repo in self.repos.names() if self.gh else []:
            for what in (self.gh.releases, self.gh.artifacts):
                try:
                    added += what(self.store, repo)
                except Exception as e:  # one repository's trouble does not stop the others
                    errors.append(f"{repo}: {what.__name__}: {unsigned(str(e))}")
                    log.warning("%s: %s: %s", repo, what.__name__, unsigned(str(e)))
            try:  # after the artifacts: a commit CI built already is not built again
                self.builder.check(repo)
            except Exception as e:
                errors.append(f"{repo}: builds: {unsigned(str(e))}")
                log.warning("%s: builds: %s", repo, unsigned(str(e)))
            try:
                self.look_after(repo)
            except Exception as e:  # noqa: BLE001 - only the copy of the commit list is older
                log.warning("%s: commits: %s", repo, unsigned(str(e)))
        self.last = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "added": added, "errors": errors}
        if added:
            log.info("%d new version(s)", added)
        self.write_log(before, errors)

    def write_log(self, before: int, errors: list[str]) -> None:
        """The pull log: what this pass brought, per project; what it could not read (when that
        changed); or, when nothing happened, one more quiet check."""
        new = [v for v in self.store.versions_after(before) if not v.source.startswith(("build:", "upload:"))]
        projects: dict[str, list] = {}
        for v in new:
            projects.setdefault(v.project, []).append(v)
        for project, vs in projects.items():
            rel = [v.label for v in vs if v.kind == "release"]
            ci = [v.sha[:7] or v.label for v in vs if v.kind == "commit"]
            files = [v.label for v in vs if v.kind == "file"]
            parts = ([plural(len(rel), "release", "releases") + ": " + ", ".join(rel)] if rel else []) \
                + ([plural(len(ci), "CI build", "CI builds") + ": " + ", ".join(ci)] if ci else []) \
                + ([plural(len(files), "file", "files") + ": " + ", ".join(files)] if files else [])
            self.store.event_add("pulled", "; ".join(parts), project, [v.id for v in vs])
        trouble: dict[str, list[str]] = {}
        for e in errors:
            repo, _, what = e.partition(": ")
            trouble.setdefault(repo, []).append(what)
        for repo, what in trouble.items():  # one entry per repository, once, not at every pass
            if self.store.last_trouble(repo) != "; ".join(what):
                self.store.event_add("trouble", "; ".join(what), repo)
        for repo in self.repos.names():  # read fine again: say so once
            if self.store.last_trouble(repo) and not any(e.startswith(repo + ": ") for e in errors) \
                    and self.store.last_trouble(repo) != "readable again":
                self.store.event_add("trouble", "readable again", repo)
        if not new and not errors:
            repos = len(self.repos.names()) if self.gh else 0
            self.store.event_quiet(plural(repos, "repository", "repositories") + (" and the folder" if self.s.folder else ""))

    def _run(self) -> None:
        while not self._stop.is_set():
            self.poll_once()
            if self.explorer.due():  # once a day, if that is on: repositories with boards not watched yet
                self.explorer.start()
            self._wake.wait(max(30.0, self.s.poll_minutes * 60))
            self._wake.clear()
