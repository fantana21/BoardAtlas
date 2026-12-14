"""Finding boards in the organisation: the repositories the server's token can read that have
atlases (viewer files in releases, or from CI runs) or a design BoardAtlas can build (a KiCad or
an Altium project). Looked for on request, and once a day if that is on; kept in
data/explore.json, so the projects page can point out the ones not watched yet."""
from __future__ import annotations

import calendar
import json
import logging
import threading
import time
from pathlib import Path
from typing import Callable

from .config import Settings

log = logging.getLogger("boardatlas.server")

DAY = 24 * 3600


def stamp(t: float | None = None) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t if t is not None else time.time()))


class Explorer:
    def __init__(self, data: Path, s: Settings, watched: Callable[[], list[str]], github: Callable[[], object]):
        self.file = data / "explore.json"
        self.s, self.watched, self.github = s, watched, github
        self._lock = threading.Lock()
        self.running = False

    # ---------------------------------------------------------------- what is kept
    def _read(self) -> dict:
        try:
            return json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _write(self, state: dict) -> None:
        tmp = self.file.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
        tmp.replace(self.file)

    def org(self) -> str:
        """Whose repositories to look through: the organisation people sign in with, else the
        owner of the first watched repository."""
        names = self.watched()
        return self.s.org or (names[0].split("/")[0] if names else "")

    def state(self) -> dict:
        st = self._read()
        watched = {r.lower() for r in self.watched()}
        dismissed = {r.lower() for r in st.get("dismissed", [])}
        repos = [{**r, "watched": r["repo"].lower() in watched} for r in st.get("repos", [])]
        return {"org": self.org(), "at": st.get("at"), "looked": st.get("looked", 0), "hidden": st.get("hidden", 0),
                "private": st.get("private", 0),
                "error": st.get("error", ""), "daily": st.get("daily", True), "running": self.running, "repos": repos,
                "unwatched": [r["repo"] for r in repos if not r["watched"] and r["repo"].lower() not in dismissed]}

    def settings(self, daily: bool | None = None, dismiss: list[str] | None = None) -> None:
        with self._lock:
            st = self._read()
            if daily is not None:
                st["daily"] = bool(daily)
            if dismiss:
                st["dismissed"] = sorted(set(st.get("dismissed", [])) | {str(r) for r in dismiss})
            self._write(st)

    def due(self) -> bool:
        st = self._read()
        if not st.get("daily", True) or self.running or self.github() is None or not self.org():
            return False
        at = st.get("at")
        return not at or time.time() - calendar.timegm(time.strptime(at, "%Y-%m-%dT%H:%M:%SZ")) > DAY

    # ---------------------------------------------------------------- looking
    def start(self) -> bool:
        """Look in the background; False if it is looking already or cannot."""
        with self._lock:
            if self.running or self.github() is None or not self.org():
                return False
            self.running = True
        threading.Thread(target=self._run, name="boardatlas-explore", daemon=True).start()
        return True

    def _run(self) -> None:
        try:
            self.look()
        finally:
            self.running = False

    def look(self) -> dict:
        """Look through the organisation's repositories now (runs in the caller's thread)."""
        gh, org = self.github(), self.org()
        found, looked, error = [], 0, ""
        try:
            repos = gh.org_repos(org)
        except Exception as e:  # noqa: BLE001 - kept to show on the page
            repos, error = [], f"could not list the repositories of {org}: {e}"
            log.warning("explore: %s", error)
        for r in repos:
            looked += 1
            name, branch = r["full_name"], r.get("default_branch") or "main"
            try:
                found_here = self.inspect(gh, name, branch)
            except Exception as e:  # noqa: BLE001 - one repository's trouble does not stop the look
                log.warning("explore: %s: %s", name, e)
                continue
            if any(found_here[k] for k in ("releases", "artifacts", "kicad", "altium")):
                found.append({"repo": name, "branch": branch, "archived": bool(r.get("archived")), **found_here})
        with self._lock:
            st = self._read()
            st.update({"at": stamp(), "org": org, "looked": looked, "hidden": looked - len(found), "error": error,
                       "private": sum(1 for r in repos if r.get("private")),
                       "repos": sorted(found, key=lambda x: x["repo"].lower())})
            self._write(st)
        log.info("explore: %d of %d repositories in %s have boards", len(found), looked, org)
        return st

    def inspect(self, gh, repo: str, branch: str) -> dict:
        """What a repository has: releases with viewer files, CI atlases, KiCad and Altium projects."""
        releases = gh.json(f"/repos/{repo}/releases", per_page=30)
        with_viewer = sum(1 for rel in releases if any(a["name"].endswith(self.s.asset_suffix) for a in rel.get("assets", [])))
        try:
            artifacts = gh.json(f"/repos/{repo}/actions/artifacts", name=self.s.artifact, per_page=1).get("total_count", 0)
        except Exception:  # noqa: BLE001 - no Actions access: no CI atlases to show
            artifacts = 0
        try:
            files = gh.files(repo, branch)
        except Exception:  # noqa: BLE001 - an empty repository has no tree
            files = []
        return {"releases": with_viewer, "artifacts": artifacts,
                "kicad": sum(1 for f in files if f.lower().endswith(".kicad_pro")),
                "altium": sum(1 for f in files if f.lower().endswith(".prjpcb"))}
