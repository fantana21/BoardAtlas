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
        """Viewer files attached to releases; returns how many were new."""
        added = 0
        for rel in self.json(f"/repos/{repo}/releases", per_page=100):
            if rel.get("draft"):
                continue
            for asset in rel.get("assets", []):
                source = f"github:{repo}:asset:{asset['id']}:{asset['updated_at']}"  # replaced files count anew
                if not asset["name"].endswith(self.s.asset_suffix) or store.has(source):
                    continue
                r = self.http.get(f"/repos/{repo}/releases/assets/{asset['id']}",
                                  headers={"Accept": "application/octet-stream"})
                r.raise_for_status()
                try:
                    store.add(repo, rel["tag_name"], "release", rel["tag_name"], "",
                              asset["updated_at"], source, r.content)
                    added += 1
                except ValueError as e:
                    log.warning("%s", e)
        return added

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
        self.builder = Builder(store, s, self.recipes, lambda: self.gh)
        self.last: dict = {"at": None, "added": 0, "errors": []}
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

    def poll_once(self) -> None:
        added, errors = scan_folder(self.store, self.s), []
        for repo in self.repos.names() if self.gh else []:
            for what in (self.gh.releases, self.gh.artifacts):
                try:
                    added += what(self.store, repo)
                except Exception as e:  # one repository's trouble does not stop the others
                    errors.append(f"{repo}: {what.__name__}: {e}")
                    log.warning("%s: %s: %s", repo, what.__name__, e)
            try:  # after the artifacts: a commit CI built already is not built again
                self.builder.check(repo)
            except Exception as e:
                errors.append(f"{repo}: builds: {e}")
                log.warning("%s: builds: %s", repo, e)
        self.last = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "added": added, "errors": errors}
        if added:
            log.info("%d new version(s)", added)

    def _run(self) -> None:
        while not self._stop.is_set():
            self.poll_once()
            self._wake.wait(max(30.0, self.s.poll_minutes * 60))
            self._wake.clear()
