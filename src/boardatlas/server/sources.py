"""Where atlases come from: GitHub release files and CI artifacts (fetched by the server, so it
needs no inbound access), and a folder (atlases copied there by hand)."""
from __future__ import annotations

import io
import logging
import threading
import time
import zipfile
from datetime import datetime, timezone

import httpx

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


class Poller:
    """Fetches new versions now and every few minutes, in a background thread."""

    def __init__(self, store: Store, s: Settings):
        self.store, self.s = store, s
        self.gh = GitHub(s) if s.repos else None
        self.last: dict = {"at": None, "added": 0, "errors": []}
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="boardatlas-poller", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def poke(self) -> None:
        """Fetch now instead of at the next interval."""
        self._wake.set()

    def poll_once(self) -> None:
        added, errors = scan_folder(self.store, self.s), []
        for repo in self.s.repos if self.gh else []:
            for what in (self.gh.releases, self.gh.artifacts):
                try:
                    added += what(self.store, repo)
                except Exception as e:  # one repository's trouble does not stop the others
                    errors.append(f"{repo}: {what.__name__}: {e}")
                    log.warning("%s: %s: %s", repo, what.__name__, e)
        self.last = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "added": added, "errors": errors}
        if added:
            log.info("%d new version(s)", added)

    def _run(self) -> None:
        while not self._stop.is_set():
            self.poll_once()
            self._wake.wait(max(30.0, self.s.poll_minutes * 60))
            self._wake.clear()
