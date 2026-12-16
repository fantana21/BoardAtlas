"""Atlases the server builds itself from a watched repository's commits: no release and no GitHub
Actions needed. It needs KiCad (kicad-cli), as in the server image with KiCad (docs/server.md).

A build takes the repository's files at a branch's newest commit (GitHub's source download),
converts an Altium design to KiCad with a command of the repository's own, and runs boardatlas
on the KiCad project. Builds run one at a time, each in a folder of its own, without the server's
secrets in their environment. They do run the repository's code: watch only repositories whose
writers you trust.

Design files uploaded on the page (a zip of a board's folder) are built the same way, but none of
their own files run: the commands run in the newest files of the board's repository, if it is
watched, or else in an empty folder.
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import zipfile
from pathlib import Path, PurePosixPath
from typing import Callable

from .config import Settings
from .store import Store

log = logging.getLogger("boardatlas.server")

DEFAULTS: dict = {"on": False, "design": "", "convert": "", "title": "", "branches": [], "render": True}
DESIGNS = (".kicad_pro", ".prjpcb")  # a KiCad project, or an Altium one (converted first)
UPLOADED = "upload:"  # a build's sha for uploaded design files: upload:<their hash>
MAX_FILES, MAX_UNPACKED = 20000, 2 * 1024 ** 3  # an uploaded zip, unpacked


def now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def is_altium(design: str) -> bool:
    return design.lower().endswith(".prjpcb")


def clean_recipe(r: object) -> dict:
    """A repository's build settings, checked (ValueError says what is wrong)."""
    if not isinstance(r, dict):
        raise ValueError("Build settings are an object")
    design = str(r.get("design") or "").strip().strip("/")
    if design and (".." in PurePosixPath(design).parts or not design.lower().endswith(DESIGNS)):
        raise ValueError("The design is a .kicad_pro or an Altium .PrjPcb file in the repository")
    branches = r.get("branches") or []
    if isinstance(branches, str):
        branches = branches.split(",")
    branches = [str(b).strip() for b in branches if str(b).strip()]
    bad = [b for b in branches if not re.fullmatch(r"[A-Za-z0-9._/-]{1,100}", b)]
    if bad:
        raise ValueError(f"Not a branch name: {bad[0]}")
    out = {"on": bool(r.get("on")), "design": design, "convert": str(r.get("convert") or "").strip()[:1000],
           "title": str(r.get("title") or "").strip()[:120], "branches": branches[:10], "render": bool(r.get("render", True))}
    return out


def pick_design(files: list[str]) -> str:
    """The design to build when a board's settings name none: the one design file nearest the
    top of the repository ("" if there is none, or several as near)."""
    designs = [f for f in files if f.lower().endswith(DESIGNS)]
    if not designs:
        return ""
    top = min(len(PurePosixPath(f).parts) for f in designs)
    nearest = [f for f in designs if len(PurePosixPath(f).parts) == top]
    return nearest[0] if len(nearest) == 1 else ""


def zip_files(z: zipfile.ZipFile) -> list[str]:
    """The files in an uploaded zip, as paths inside it (ValueError if there are too many, or they
    are too large unpacked)."""
    files = [i for i in z.infolist() if not i.is_dir()]
    if len(files) > MAX_FILES:
        raise ValueError(f"The zip has more than {MAX_FILES} files")
    if sum(i.file_size for i in files) > MAX_UNPACKED:
        raise ValueError("The files are larger than 2 GB unpacked")
    return [i.filename.replace("\\", "/").lstrip("/") for i in files]


def design_in(body: bytes) -> str:
    """The design in uploaded design files (a zip): the one .PrjPcb or .kicad_pro nearest its top
    (ValueError says why there is none)."""
    try:
        with zipfile.ZipFile(io.BytesIO(body)) as z:
            files = zip_files(z)
    except zipfile.BadZipFile:
        raise ValueError("This is not a zip file")
    design = pick_design(files)
    if not design:
        if any(f.lower().endswith(DESIGNS) for f in files):
            raise ValueError("These files hold several projects as near their top: upload one board's folder")
        raise ValueError("No design in these files: a board's folder with its Altium .PrjPcb or KiCad .kicad_pro")
    return design


def recipe_key(recipe: dict) -> str:
    """Changes when the way of building changes, so the same commit is built again."""
    what = {k: recipe[k] for k in ("design", "convert", "title", "render")}
    return hashlib.sha256(json.dumps(what, sort_keys=True).encode()).hexdigest()[:12]


class Recipes:
    """How each repository is built, set on its project page (data/builds.json)."""

    def __init__(self, data: Path):
        self.file = data / "builds.json"
        self._lock = threading.Lock()

    def _all(self) -> dict:
        try:
            return json.loads(self.file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def get(self, repo: str) -> dict:
        return {**DEFAULTS, **self._all().get(repo.lower(), {})}

    def forget(self, repo: str) -> None:
        with self._lock:
            everything = self._all()
            if everything.pop(repo.lower(), None) is not None:
                tmp = self.file.with_suffix(".tmp")
                tmp.write_text(json.dumps(everything, indent=2), encoding="utf-8")
                tmp.replace(self.file)

    def set(self, repo: str, recipe: object) -> dict:
        clean = clean_recipe(recipe)
        with self._lock:
            everything = self._all()
            everything[repo.lower()] = clean
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(everything, indent=2), encoding="utf-8")
            tmp.replace(self.file)
        return clean


def protect_secrets() -> None:
    """Builds run as the server's user. Make the server process non-dumpable (Linux), so they
    cannot read its environment (/proc/<pid>/environ) or memory, where its secrets are."""
    if sys.platform.startswith("linux"):
        try:
            import ctypes
            ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)  # PR_SET_DUMPABLE, 0
        except Exception as e:  # pragma: no cover
            log.warning("could not keep builds from the server's memory: %s", e)


class BuildError(Exception):
    """A build that failed for a reason worth showing as it is."""


class Builder:
    """Queues builds of new commits and runs them, one at a time, in a background thread. The
    queue is the store's builds table, so it outlasts a restart."""

    def __init__(self, store: Store, s: Settings, recipes: Recipes, github: Callable[[], object],
                 watched: Callable[[str], str | None] = lambda project: None):
        self.store, self.s, self.recipes, self.github = store, s, recipes, github
        self.watched = watched  # a project's watched repository, if it is one
        self.dir = store.dir / "builds"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.uploads = self.dir / "uploads"  # uploaded design files, until they are built
        self.atlas = [sys.executable, "-m", "boardatlas"]  # the command that makes the atlas (tests replace it)
        self.kicad = shutil.which("kicad-cli")
        self._wake, self._stop = threading.Event(), threading.Event()
        self._proc: subprocess.Popen | None = None
        self._found: dict[str, tuple[float, str]] = {}  # repository -> (when, the design found in it)
        self._thread = threading.Thread(target=self._loop, name="boardatlas-builder", daemon=True)
        for b in store.builds(status="running"):
            store.build_set(b["id"], status="failed", finished=now(), note="The server stopped during this build")
        if self.uploads.is_dir():  # files whose builds have ended
            for f in self.uploads.glob("*.zip"):
                self.forget_upload(UPLOADED + f.stem)

    # ---------------------------------------------------------------- can it build at all
    def why_not(self) -> str:
        """Why the server cannot build commits, or "" if it can."""
        if not self.s.builds:
            return "Builds are switched off on this server (BOARDATLAS_BUILDS=0)."
        if self.github() is None:
            return "This server has no GitHub token (GITHUB_TOKEN), so it cannot read repositories."
        return self.why_not_here()

    def why_not_here(self) -> str:
        """Why the server cannot build at all (uploaded design files need no GitHub), or ""."""
        if not self.s.builds:
            return "Builds are switched off on this server (BOARDATLAS_BUILDS=0)."
        if not self.kicad:
            return "This server has no KiCad (kicad-cli): run the server image with KiCad to build here."
        return ""

    # ---------------------------------------------------------------- the settings a build uses
    def found(self, repo: str) -> str:
        """The design found in a repository by itself (looked up again after an hour)."""
        hit = self._found.get(repo.lower())
        if hit and time.time() - hit[0] < 3600:
            return hit[1]
        gh = self.github()
        if gh is None:
            return ""
        try:
            design = pick_design(gh.files(repo, (self.recipes.get(repo)["branches"] or self.s.branches or ["main"])[0]))
        except Exception as e:  # noqa: BLE001 - GitHub's trouble: keep what was found before
            log.warning("%s: looking for its design: %s", repo, e)
            return hit[1] if hit else ""
        self._found[repo.lower()] = (time.time(), design)
        return design

    def fill(self, repo: str, recipe: dict) -> dict:
        """Settings with what they leave out filled in: the design found in the repository, and
        the server's command that converts an Altium design (BOARDATLAS_CONVERT)."""
        out = dict(recipe)
        if not out["design"]:
            out["design"] = self.found(repo)
        if is_altium(out["design"]) and not out["convert"]:
            out["convert"] = self.s.convert
        return out

    def use(self, repo: str) -> dict:
        """The settings a build of the repository uses."""
        return self.fill(repo, self.recipes.get(repo))

    @staticmethod
    def missing(recipe: dict) -> str:
        """What the settings lack to build, or ""."""
        if not recipe["design"]:
            return "Pick the design file to build in the settings: the repository has none, or several as near its top."
        if is_altium(recipe["design"]) and not recipe["convert"]:
            return ("An Altium design needs a command that converts it to a KiCad project: in the settings, or for every"
                    " board as BOARDATLAS_CONVERT on the server.")
        return ""

    def start(self) -> None:
        if not self.why_not_here():
            protect_secrets()
            self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        p = self._proc
        if p and p.poll() is None:
            self._kill(p)

    # ---------------------------------------------------------------- what to build
    def check(self, repo: str) -> int:
        """Queue builds of the newest commits on a repository's branches (the poller calls this);
        returns how many were queued."""
        recipe, gh = self.recipes.get(repo), self.github()
        if not recipe["on"] or self.why_not():
            return 0
        recipe = self.fill(repo, recipe)
        if self.missing(recipe):
            return 0
        key, queued = recipe_key(recipe), 0
        for branch in recipe["branches"] or self.s.branches:
            head = gh.head(repo, branch)
            if head is None or self.store.build_seen(repo, head[0], key):
                continue
            sha, date = head
            if any(v.sha == sha for v in self.store.versions(repo)):
                self.store.build_add(repo, branch, sha, date, key, "skipped", "CI built this commit already")
                continue
            last = self.store.build_last(repo, branch)
            folder = str(PurePosixPath(recipe["design"]).parent)
            if last and last["recipe"] == key and folder != ".":
                files = gh.changed(repo, last["sha"], sha)
                if files is not None and not any(f.startswith(folder + "/") for f in files):
                    self.store.build_add(repo, branch, sha, date, key, "skipped", f"Nothing changed in {folder}/")
                    continue
            self.store.build_add(repo, branch, sha, date, key)
            queued += 1
        if queued:
            self._wake.set()
        return queued

    def request(self, repo: str, branch: str, sha: str = "", by: str = "") -> int:
        """Build a commit now (a branch's newest, or the one given), changed or not; returns the
        build's id (that of the build waiting or running for it already, if there is one)."""
        why = self.why_not()
        if why:
            raise ValueError(why)
        recipe = self.use(repo)
        if self.missing(recipe):
            raise ValueError(self.missing(recipe))
        head = self.github().head(repo, sha or branch)
        if head is None:
            raise ValueError(f"No commit {sha[:7]} in {repo}" if sha else f"No branch {branch} in {repo}")
        for b in self.store.builds(repo, limit=200):
            if b["sha"] == head[0] and b["status"] in ("queued", "running"):
                return b["id"]
        bid = self.store.build_add(repo, branch, head[0], head[1], recipe_key(recipe), by=by)
        self._wake.set()
        return bid

    def upload_recipe(self, project: str, design: str) -> dict:
        """The settings a build of uploaded design files uses: the board's own (if its repository
        is watched) with the design in the files."""
        return self.fill(project, {**self.recipes.get(project), "design": design})

    def upload(self, project: str, label: str, body: bytes, by: str = "") -> int:
        """Build uploaded design files (a zip of a board's folder) as the version `label` of a
        project; returns the build's id (ValueError says why it cannot)."""
        why = self.why_not_here()
        if why:
            raise ValueError(why)
        recipe = self.upload_recipe(project, design_in(body))
        if self.missing(recipe):
            raise ValueError(self.missing(recipe))
        sha = UPLOADED + hashlib.sha256(body).hexdigest()[:24]
        if self.store.has(sha):
            raise ValueError("These files were made into a version already")
        for b in self.store.builds(project, limit=200):
            if b["sha"] == sha and b["status"] in ("queued", "running"):
                return b["id"]
        self.uploads.mkdir(exist_ok=True)
        f = self.uploads / f"{sha[len(UPLOADED):]}.zip"
        f.with_suffix(".tmp").write_bytes(body)
        f.with_suffix(".tmp").replace(f)  # there before the build is queued
        bid = self.store.build_add(project, label, sha, now(), recipe_key(recipe), by=by)
        self._wake.set()
        return bid

    def forget_upload(self, sha: str) -> None:
        """Delete uploaded design files once no build waits for them."""
        if not sha.startswith(UPLOADED):
            return
        if any(b["sha"] == sha for b in self.store.builds(status="queued", limit=1000)):
            return
        (self.uploads / f"{sha[len(UPLOADED):]}.zip").unlink(missing_ok=True)

    # ---------------------------------------------------------------- running them
    def _loop(self) -> None:
        while not self._stop.is_set():
            b = self.store.build_next()
            if b is None:
                self._wake.wait(60)
                self._wake.clear()
                continue
            self.run(b)

    def run(self, b: dict) -> None:
        """One build, start to end (the result goes to the store)."""
        self.store.build_set(b["id"], status="running", started=now())
        work = Path(tempfile.mkdtemp(prefix=f"build-{b['id']}-", dir=self.dir))
        logfile = self.dir / f"{b['id']}.log"
        with open(logfile, "w", encoding="utf-8", errors="replace") as out:
            def say(text: str) -> None:
                out.write(f"[{time.strftime('%H:%M:%S')}] {text}\n")
                out.flush()
            started = time.monotonic()
            what = f"{b['branch']} (uploaded files)" if b["sha"].startswith(UPLOADED) else f"{b['branch']} · {b['sha'][:7]}"
            by = b.get("requested_by") or ""
            try:
                vid = self._build(b, work, out, say)
                self.store.build_set(b["id"], status="done", finished=now(), version=vid, note="")
                say("Done.")
                log.info("built %s %s %s", b["repo"], b["branch"], b["sha"][:7])
                took = int(time.monotonic() - started)
                self.store.event_add("made", f"{what}: generated here in {took // 60} min {took % 60} s", b["repo"],
                                     [vid], b["id"], by)
            except BuildError as e:
                say(f"Failed: {e}")
                self.store.build_set(b["id"], status="failed", finished=now(), note=str(e))
                self.store.event_add("failed", f"{what}: {e}", b["repo"], None, b["id"], by)
            except Exception as e:  # anything else: keep the server running, show it
                log.exception("build %s", b["id"])
                say(f"Failed: {type(e).__name__}: {e}")
                self.store.build_set(b["id"], status="failed", finished=now(), note=f"{type(e).__name__}: {e}")
                self.store.event_add("failed", f"{what}: {type(e).__name__}: {e}", b["repo"], None, b["id"], by)
            finally:
                shutil.rmtree(work, ignore_errors=True)
                self.forget_upload(b["sha"])

    def _build(self, b: dict, work: Path, out, say) -> int:
        if b["sha"].startswith(UPLOADED):
            return self._build_upload(b, work, out, say)
        recipe, repo, sha = self.use(b["repo"]), b["repo"], b["sha"]
        deadline = time.monotonic() + self.s.build_minutes * 60
        say(f"{repo}, {b['branch']} at {sha}")

        say("Fetching the files")
        archive = work / "source.tar.gz"
        self.github().tarball(repo, sha, archive)
        src = self._unpack(archive, work / "source")
        archive.unlink()

        design = src / recipe["design"]
        if recipe["design"] and not design.is_file() and not self.recipes.get(repo)["design"]:
            # found by itself at the newest commit: an older one may keep its design elsewhere
            here = pick_design([p.relative_to(src).as_posix() for p in src.rglob("*") if p.is_file()])
            if here:
                say(f"The design in this commit: {here}")
                recipe = self.fill(repo, {**self.recipes.get(repo), "design": here})
                design = src / here
        if not recipe["design"] or not design.is_file():
            raise BuildError(f"{recipe['design'] or 'The design file'} is not in this commit")
        env = self._env(work)

        if is_altium(recipe["design"]):
            newest = src  # $NEWEST: the branch's newest files, to convert an older commit with today's tools
            if "NEWEST" in recipe["convert"]:
                head = self.github().head(repo, b["branch"])
                if head and head[0] != sha:
                    say(f"Fetching the files of the newest commit too, as $NEWEST ({head[0][:7]})")
                    archive = work / "newest.tar.gz"
                    self.github().tarball(repo, head[0], archive)
                    newest = self._unpack(archive, work / "newest")
                    archive.unlink()
            project = self._convert(recipe, design, src, newest, work, env, out, deadline, say)
        else:
            project = design

        older = self.store.versions(repo)
        title = recipe["title"] or (older[0].title if older else "") or project.stem
        label = f"{b['branch']} · {sha[:7]}"
        page = work / "atlas.html"
        say(f"Making the atlas of {project.name}")
        self._exec(self.atlas + [str(project), "-o", str(page), "--title", title, "--version-label", label]
                   + ([] if recipe["render"] else ["--no-render"]), src, env, out, deadline, "boardatlas")
        try:
            v = self.store.add(repo, label, "commit", b["branch"], sha, b["created"], f"build:{repo}:{sha}:{b['id']}",
                               page.read_bytes())
        except (OSError, ValueError) as e:
            raise BuildError(f"boardatlas wrote no atlas: {e}")
        return v.id

    def _build_upload(self, b: dict, work: Path, out, say) -> int:
        """Uploaded design files: unpacked, converted and made into an atlas like a commit, with
        the commands run outside them (none of the uploaded files runs)."""
        project_name, label, sha = b["repo"], b["branch"], b["sha"]  # an upload's branch is the version's name
        deadline = time.monotonic() + self.s.build_minutes * 60
        if self.store.has(sha):
            raise BuildError("These files were made into a version already")
        say(f"{project_name}: uploaded design files, as the version {label}")
        archive = self.uploads / f"{sha[len(UPLOADED):]}.zip"
        if not archive.is_file():
            raise BuildError("The uploaded files are no longer on the server: upload them again")
        src = work / "source"
        src.mkdir()
        try:
            with zipfile.ZipFile(archive) as z:
                zip_files(z)
                z.extractall(src)  # names leaving the folder (.., absolute, drive letters) are put back inside it
        except (zipfile.BadZipFile, ValueError) as e:
            raise BuildError(str(e))
        found = pick_design([p.relative_to(src).as_posix() for p in src.rglob("*") if p.is_file()])
        if not found:
            raise BuildError("No design in the uploaded files")
        say(f"The design: {found}")
        recipe = self.upload_recipe(project_name, found)
        if self.missing(recipe):
            raise BuildError(self.missing(recipe))
        design, env = src / found, self._env(work)
        run = work / "run"  # the commands run here, never in the uploaded files
        run.mkdir()

        if is_altium(found):
            trusted = run  # $NEWEST and where the converter runs: the board's repository, if it is watched
            repo = self.watched(project_name)
            if repo and self.github() is not None:
                branch = (self.recipes.get(repo)["branches"] or self.s.branches or ["main"])[0]
                try:
                    head = self.github().head(repo, branch)
                    if head:
                        say(f"Fetching the newest files of {repo} ({branch} · {head[0][:7]}) for its converter, as $NEWEST")
                        tar = work / "newest.tar.gz"
                        self.github().tarball(repo, head[0], tar)
                        trusted = self._unpack(tar, work / "newest")
                        tar.unlink()
                except Exception as e:  # noqa: BLE001 - GitHub's trouble: convert with the server's own tools
                    say(f"Could not fetch them ({e}); converting without them")
            project = self._convert(recipe, design, trusted, trusted, work, env, out, deadline, say)
        else:
            project = design

        older = self.store.versions(project_name)
        title = recipe["title"] or (older[0].title if older else "") or project.stem
        page = work / "atlas.html"
        say(f"Making the atlas of {project.name}")
        self._exec(self.atlas + [str(project), "-o", str(page), "--title", title, "--version-label", label]
                   + ([] if recipe["render"] else ["--no-render"]), run, env, out, deadline, "boardatlas")
        try:
            v = self.store.add(project_name, label, "file", label, "", b["created"], sha, page.read_bytes())
        except (OSError, ValueError) as e:
            raise BuildError(f"boardatlas wrote no atlas: {e}")
        return v.id

    def _env(self, work: Path) -> dict:
        """A build's environment: its own home and temporary folder, none of the server's secrets."""
        home, tmp = work / "home", work / "tmp"
        tmp.mkdir()
        (home / ".config").mkdir(parents=True)
        if Path("/home/kicad/.config/kicad").is_dir():  # the KiCad image's own settings, as kicad-cli wants some
            shutil.copytree("/home/kicad/.config/kicad", home / ".config" / "kicad")
        env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "HOME": str(home), "TMPDIR": str(tmp),
               "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8"}
        env["BOARDATLAS_MODEL_CACHE"] = str(self.store.dir / "3dmodels")  # KiCad's models, fetched once for all builds
        for name in ("PYTHONPATH", "SYSTEMROOT", "BOARDATLAS_MODEL_DOWNLOAD"):  # how this Python finds boardatlas; Windows needs SYSTEMROOT
            if os.environ.get(name):
                env[name] = os.environ[name]
        return env

    def _convert(self, recipe: dict, design: Path, cwd: Path, newest: Path, work: Path, env: dict, out, deadline: float,
                 say) -> Path:
        """An Altium design converted to a KiCad project by the settings' command; returns the project."""
        converted = work / "kicad"
        converted.mkdir()
        say(f"Converting the Altium design: {recipe['convert']}")
        cmd = ["bash", "-c", recipe["convert"]]
        if shutil.which("xvfb-run"):  # KiCad's schematic importer needs a display
            cmd = ["xvfb-run", "-a", "-s", "-screen 0 1600x1000x24"] + cmd
        self._exec(cmd, cwd, {**env, "DESIGN": str(design), "OUT": str(converted), "NEWEST": str(newest)},
                   out, deadline, "The conversion")
        found = sorted(converted.rglob("*.kicad_pro"))
        if not found:
            raise BuildError("The conversion wrote no .kicad_pro into $OUT")
        return max(found, key=lambda p: p.with_suffix(".kicad_pcb").stat().st_size
                   if p.with_suffix(".kicad_pcb").exists() else 0)

    @staticmethod
    def _unpack(archive: Path, into: Path) -> Path:
        """GitHub's source download, unpacked safely; returns the folder with the files."""
        into.mkdir()
        with tarfile.open(archive) as t:
            if hasattr(tarfile, "data_filter"):
                t.extractall(into, filter="data")
            else:  # pragma: no cover - older Pythons: files and folders inside `into` only
                safe = [m for m in t.getmembers() if (m.isfile() or m.isdir()) and not m.name.startswith("/")
                        and ".." not in PurePosixPath(m.name).parts]
                t.extractall(into, members=safe)
        tops = list(into.iterdir())
        return tops[0] if len(tops) == 1 and tops[0].is_dir() else into

    def _exec(self, cmd: list[str], cwd: Path, env: dict, out, deadline: float, what: str) -> None:
        left = deadline - time.monotonic()
        if left <= 0:
            raise BuildError(f"Out of time (BOARDATLAS_BUILD_MINUTES={self.s.build_minutes:g})")
        out.write("$ " + subprocess.list2cmdline(cmd) + "\n")
        out.flush()
        p = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                             start_new_session=os.name == "posix")
        self._proc = p
        try:
            code = p.wait(timeout=left)
        except subprocess.TimeoutExpired:
            self._kill(p)
            raise BuildError(f"{what} took longer than {self.s.build_minutes:g} minutes (BOARDATLAS_BUILD_MINUTES)")
        finally:
            self._proc = None
        if self._stop.is_set():
            raise BuildError("The server stopped during this build")
        if code:
            raise BuildError(f"{what} failed (exit code {code}); see the log")

    @staticmethod
    def _kill(p: subprocess.Popen) -> None:
        try:
            if os.name == "posix":
                os.killpg(p.pid, signal.SIGKILL)
            else:
                p.kill()
        except OSError:
            pass
        p.wait()
