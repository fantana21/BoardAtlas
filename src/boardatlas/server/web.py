"""The server's web pages: projects, their versions, an atlas, and two versions compared."""
from __future__ import annotations

import base64
import csv
import hashlib
import io
import html
import json
import os
import re
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, urlencode

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
from starlette.middleware.sessions import SessionMiddleware

from boardatlas import __version__
from boardatlas.compare import TEMPLATE, compare, diff_page, drawing_changes, on_viewer, page_data, svgs_of
from boardatlas.system import PIN_COLUMNS, connection_pins, footprint_view, leaf, mate, suggest

from .config import Settings
from .builds import DESIGNS, clean_recipe
from .sources import Poller, plural, repo_name
from .store import Store, Version, preferred
from .systems import Systems

GITHUB_WEB = os.environ.get("GITHUB_WEB", "https://github.com")
# what a program with a member's GitHub token may read: the lists of versions and systems, a system, and a version's atlas
READABLE = re.compile(r"/api/versions|/api/systems(/[a-z0-9-]+)?|/v/\d+")
# and what that token must have been allowed: the organisation or its repositories
ORG_SCOPES = {"repo", "read:org", "write:org", "admin:org"}
OPEN = {"/healthz", "/login", "/auth/callback", "/logout"}  # reachable without signing in

CSS = """
:root{color-scheme:light dark;--bg:#fafafa;--fg:#18181b;--muted:#71717a;--line:#e4e4e7;--card:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#09090b;--fg:#f4f4f5;--muted:#a1a1aa;--line:#27272a;--card:#18181b}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);
font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
.box{width:min(380px,90vw);border:1px solid var(--line);background:var(--card);border-radius:14px;padding:28px}
.mark{display:flex;align-items:center;gap:10px;font-weight:600;margin-bottom:18px}
.mark i{width:26px;height:26px;border-radius:7px;background:var(--fg)}
p{margin:0 0 16px;color:var(--muted)}a.btn{display:inline-block;background:var(--fg);color:var(--bg);text-decoration:none;
border-radius:8px;padding:8px 14px;font-weight:500}
"""


def esc(s: object) -> str:
    return html.escape(str(s), quote=True)


def page(title: str, message: str, action: tuple[str, str] | None = None) -> HTMLResponse:
    """A short message page (sign-in problems, signed out); everything else is the app."""
    button = f'<a class="btn" href="{esc(action[1])}">{esc(action[0])}</a>' if action else ""
    return HTMLResponse(f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{esc(title)} · BoardAtlas</title>
<style>{CSS}</style></head><body><div class="box"><div class="mark"><i></i>BoardAtlas</div>
<p>{message}</p>{button}</div></body></html>""")


PORTAL = Path(__file__).resolve().parent / "static" / "portal.html"


HEX = re.compile(r"[0-9a-f]{7,40}")


def find_version(versions: list[Version], ref: str) -> Version | None:
    """A project's version (versions: newest first) by a name that lasts: "latest" (the newest
    release, else the version the project is shown by), a label (a release's tag, an upload's
    name), another tag on a release's commit, or a commit (7 to 40 hex digits: CI's atlas of it, else one made here, else a release)."""
    if not versions:
        return None
    if ref == "latest":
        return next((v for v in versions if v.kind == "release"), None) or preferred(versions)
    same = ([v for v in versions if v.label == ref] or [v for v in versions if v.called(ref)]
            or [v for v in versions if ref.lower() in (x.lower() for x in (v.label, *v.tags))])
    if same:
        return same[0]
    if HEX.fullmatch(ref.lower()):
        hits = [v for v in versions if v.sha.startswith(ref.lower())]
        for good in (lambda v: v.kind == "commit" and not v.source.startswith("build:"), lambda v: v.kind == "commit",
                     lambda v: True):
            hit = next((v for v in hits if good(v)), None)
            if hit:
                return hit
    return None


def names_of(versions: list[Version]) -> dict[int, str]:
    """Each version's lasting name (a commit's short hash, else its label), where that name finds
    it (a version with the label of a newer one has none: it keeps its number)."""
    out = {}
    for v in versions:
        for name in ([v.sha[:7]] if v.kind == "commit" and v.sha else []) + [v.label]:
            if name and name != "latest" and "..." not in name and find_version(versions, name) is v:
                out[v.id] = name
                break
    return out


def project_path(project: str) -> str:
    return "/".join(quote(x, safe="") for x in project.split("/"))


def version_json(v: Version, names: dict[int, str] | None = None) -> dict:
    name = (names or {}).get(v.id, "")
    link = (f"/v/{v.id}" if not name else f"/p/{project_path(v.project)}/c/{name}" if v.kind == "commit" and HEX.fullmatch(name)
            else f"/p/{project_path(v.project)}/v/{quote(name, safe='')}")
    return {**{k: getattr(v, k) for k in ("id", "project", "label", "kind", "ref", "sha", "created", "title", "atlas",
                                          "size", "tags")}, "uploaded": v.source.startswith("upload:"),
            "built": v.source.startswith("build:"),  # built by this server
            "removable": v.source.startswith(("upload:", "build:")),  # can be removed on the page
            "name": name, "link": link,  # its lasting name and link (else its number)
            "picture": f"/api/render/{v.id}?v={Path(v.file).stem[:12]}"}  # its board's front, by its atlas


PROJECT = re.compile(r"[A-Za-z0-9][A-Za-z0-9._ -]{0,79}(/[A-Za-z0-9._ -]{1,80}){0,2}")
MAX_UPLOAD = 300 * 1024 * 1024
def render_png(page_text: str, side: str = "F") -> bytes | None:
    """The ray-traced picture of a board side inside an atlas page, if it has one (the back as
    seen from below)."""
    data = page_data(page_text) or {}
    index = (data.get("board", {}).get("renders") or {}).get(side)
    start = page_text.find("window.KV_IMGS=")
    if index is None or start < 0:
        return None
    images, _ = json.JSONDecoder().raw_decode(page_text, start + len("window.KV_IMGS="))  # more may follow (3D)
    return base64.b64decode(images[index]) if index < len(images) else None


def create_app(s: Settings | None = None, poll: bool = True) -> FastAPI:
    s = s or Settings()
    problems = s.check()
    if problems:
        raise SystemExit("BoardAtlas server cannot start:\n  " + "\n  ".join(problems))
    store = Store(s.data)
    poller = Poller(store, s)
    systems = Systems(store)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if poll:
            poller.start()
        yield
        poller.stop()

    app = FastAPI(title="BoardAtlas", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.poller, app.state.settings = store, poller, s

    async def reads(request: Request) -> bool:
        """A program reading something it may, with the GitHub token of a member of the organisation."""
        kind, _, token = request.headers.get("authorization", "").partition(" ")
        token = token.strip()
        return (request.method == "GET" and kind.lower() == "bearer" and READABLE.fullmatch(request.url.path) is not None
                and re.fullmatch(r"[A-Za-z0-9_.-]{20,1000}", token) is not None and await run_in_threadpool(token_of_member, token))

    checked: dict[str, tuple[float, bool]] = {}  # a token's hash: until when, and whether it is a member's

    def token_of_member(token: str) -> bool:
        """Whether GitHub shows this very token an active membership in the organisation, and it was
        allowed to read it (`gh auth login` asks for that). The server's own word that its owner is a
        member, as at a sign-in, is not enough: any token tells who its owner is, also one made out to
        some other site they signed in to with GitHub, and that site could then read here."""
        key, now = hashlib.sha256(token.encode()).hexdigest(), time.time()
        until, ok = checked.get(key, (0.0, False))
        if until > now:
            return ok
        gh = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
        try:
            with httpx.Client(timeout=30) as http:
                own = http.get(f"{s.github_api}/user/memberships/orgs/{quote(s.org)}", headers=gh)
                ok = own.status_code == 200 and own.json().get("state") == "active"
                # GitHub answers a token for the profile ("user") too. Fine-grained tokens name no
                # scopes: they get an answer only with the organisation's Members: read
                scopes = set(re.findall(r"[\w:]+", own.headers.get("x-oauth-scopes", "")))
                ok = ok and (not scopes or not scopes.isdisjoint(ORG_SCOPES))
        except (httpx.HTTPError, ValueError):
            return False  # GitHub does not answer: not remembered
        for old in [k for k, (t, _) in list(checked.items()) if t <= now]:
            checked.pop(old, None)
        if len(checked) < 1000:
            checked[key] = (now + (600 if ok else 60), ok)
        return ok

    @app.middleware("http")
    async def signed_in(request: Request, call_next):
        if s.no_auth or request.url.path in OPEN or request.session.get("user") or await reads(request):
            return await call_next(request)
        if request.method == "GET" and not request.url.path.startswith("/api/"):
            return RedirectResponse("/login?" + urlencode({"next": str(request.url.path)}))
        return JSONResponse({"error": "sign in first"}, status_code=401)

    # added last, runs first: the session must be there before signed_in looks at it
    app.add_middleware(GZipMiddleware, minimum_size=1000)
    app.add_middleware(SessionMiddleware, secret_key=s.secret or secrets.token_hex(32), max_age=7 * 24 * 3600,
                       same_site="lax", https_only=s.public_url.startswith("https://"))

    def user(request: Request) -> str | None:
        return request.session.get("user") if not s.no_auth else None

    @app.get("/healthz")
    def healthz():
        return PlainTextResponse("ok")

    # ------------------------------------------------------------- signing in with GitHub
    # GitHub is asked only who someone is (no scope): the server's own token checks that they are
    # a member of the organisation (it needs the organisation's Members: read). Where it cannot
    # tell, GitHub is asked again with read:org, and the person's own membership decides. The
    # person's GitHub token is used only during the sign-in and not kept (not revoked either:
    # GitHub would then forget that the app was allowed, and ask again at every sign-in).
    blind = {"until": 0.0}  # the server's token cannot see the organisation's members: ask read:org at once

    def server_can_confirm() -> bool:
        return bool(s.github_token) and time.time() >= blind["until"]

    def authorize(request: Request, scope: str = "") -> RedirectResponse:
        state = secrets.token_urlsafe(24)
        request.session["state"], request.session["org_scope"] = state, bool(scope)
        return RedirectResponse(f"{GITHUB_WEB}/login/oauth/authorize?" + urlencode({
            "client_id": s.client_id, "redirect_uri": f"{s.public_url}/auth/callback",
            **({"scope": scope} if scope else {}), "state": state, "allow_signup": "false"}))

    def back_to(next: str) -> str:
        """Where to go after signing in: a page of this server (not another site's //host, nor
        signing in or out again)."""
        if not next.startswith("/") or next.startswith(("//", "/\\")) or next.split("?")[0] in OPEN:
            return "/"
        return next

    @app.get("/login")
    def login(request: Request, next: str = "/"):
        if s.no_auth:
            return RedirectResponse("/")
        request.session["next"] = back_to(next)
        return authorize(request, "" if server_can_confirm() else "read:org")

    def server_says_member(http: httpx.Client, login_name: str) -> bool:
        """The server's token confirms that someone is a member of the organisation, publicly or
        not. It answers 204 or 404 only if it may see the organisation's members; else it is not
        asked again for an hour (sign-ins ask GitHub for read:org at once)."""
        if not server_can_confirm() or not login_name:
            return False
        try:
            r = http.get(f"{s.github_api}/orgs/{quote(s.org)}/members/{quote(login_name)}", follow_redirects=False,
                         headers={"Authorization": f"Bearer {s.github_token}", "Accept": "application/vnd.github+json"})
        except httpx.HTTPError:
            return False
        if r.status_code not in (204, 404):  # 302: its token may not see the members
            blind["until"] = time.time() + 3600
        return r.status_code == 204

    @app.get("/auth/callback")
    def callback(request: Request, code: str = "", state: str = ""):
        asked_org = request.session.pop("org_scope", False)
        if not code or not state or state != request.session.pop("state", None):
            return page("Sign in", "The sign-in could not be checked.", ("Try again", "/login"))
        with httpx.Client(timeout=30) as http:
            token = http.post(f"{GITHUB_WEB}/login/oauth/access_token", headers={"Accept": "application/json"},
                              data={"client_id": s.client_id, "client_secret": s.client_secret, "code": code,
                                    "redirect_uri": f"{s.public_url}/auth/callback"}).json().get("access_token")
            if not token:
                return page("Sign in", "GitHub did not confirm the sign-in.", ("Try again", "/login"))
            gh = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
            login_name = http.get(f"{s.github_api}/user", headers=gh).json().get("login", "")
            if asked_org:
                member = http.get(f"{s.github_api}/user/memberships/orgs/{quote(s.org)}", headers=gh)
                ok = member.status_code == 200 and member.json().get("state") == "active"
            else:
                ok = server_says_member(http, login_name)
        if not ok and not asked_org:
            return authorize(request, "read:org")  # the server cannot tell: the person's membership decides
        if not ok:
            return page("Sign in", f"{esc(login_name)} is not a member of {esc(s.org)} (or did not grant access "
                        "to it), so this BoardAtlas stays closed.", ("Sign in as someone else", "/login"))
        request.session["user"] = login_name
        return RedirectResponse(back_to(request.session.pop("next", "/")))

    @app.get("/logout")
    def logout(request: Request):
        request.session.clear()
        return page("Signed out", "You are signed out.", ("Sign in again", "/login"))

    # ------------------------------------------------------------- the app (app/portal.html)
    def portal() -> Response:
        if not PORTAL.exists():
            return PlainTextResponse("The server's pages are not built: run npm run build in app/", status_code=500)
        # asked again each time (answered "unchanged" when it is): else a browser keeps an older
        # server's page for hours after an update
        return FileResponse(PORTAL, media_type="text/html", headers={"Cache-Control": "no-cache"})

    @app.get("/")
    def home():
        return portal()

    @app.get("/p/{project:path}")
    def project_page(project: str):
        """A project's page; with a lasting name after it a version (…/v/<label>, …/c/<commit>,
        …/latest: the newest release) or two compared (…/compare/<older>...<newer>)."""
        for pattern in (r"(?P<p>.+?)/latest", r"(?P<p>.+?)/v/(?P<ref>.+)", r"(?P<p>.+?)/c/(?P<ref>[0-9a-fA-F]{7,40})",
                        r"(?P<p>.+?)/compare/(?P<a>.+?)\.\.\.(?P<b>.+)"):
            m = re.fullmatch(pattern, project)
            versions = store.versions(m["p"]) if m else []
            if not versions:
                continue
            refs = [m["a"], m["b"]] if "a" in m.groupdict() else [m.groupdict().get("ref") or "latest"]
            found = [find_version(versions, r) for r in refs]
            missing = [r for r, v in zip(refs, found) if v is None]
            if missing:
                gone = page("Not found", f"{m['p']} has no version {missing[0]}.", ("All versions", f"/p/{project_path(m['p'])}"))
                gone.status_code = 404
                return gone
            return compared(found[0].id, found[1].id) if len(found) == 2 else show(found[0])
        return portal()

    @app.get("/s/{slug}")
    def system_page(slug: str):
        return portal()

    @app.get("/systems")
    def systems_page():
        return portal()

    @app.get("/log")
    def log_page():
        return portal()

    @app.get("/api/me")
    def api_me(request: Request):
        return {"user": user(request), "auth": not s.no_auth}

    @app.get("/api/projects")
    def api_projects():
        out = []
        for name, count, newest in store.projects():
            release = next((v for v in store.versions(name) if v.kind == "release"), None)
            names = names_of(store.versions(name))
            out.append({"project": name, "title": newest.title or name, "count": count,
                        "newest": version_json(newest, names), "release": version_json(release, names) if release else None,
                        "preferred": version_json(preferred(store.versions(name)), names)})
        have = {p["project"].lower() for p in out}
        for r in poller.repos.all():  # watched, nothing fetched or built yet
            if r["repo"].lower() not in have:
                out.append({"project": r["repo"], "title": r["repo"], "count": 0, "newest": None, "release": None,
                            "preferred": None})
        for p in out:
            p.update(origin(p["project"]))
        return out

    def origin(project: str) -> dict:
        """Where a project comes from: "settings" (a repository in BOARDATLAS_REPOS), "page" (a
        repository watched on the page; added_by: who), "upload", "folder", or "" (one no longer
        watched)."""
        w = poller.repos.find(project)
        if w:
            return {"source": "settings" if w["fixed"] else "page", "added_by": w.get("by") or "", "added": w.get("added") or ""}
        sources = [v.source for v in store.versions(project)]
        kind = "folder" if any(x.startswith("folder:") for x in sources) else "upload" if any(x.startswith("upload:") for x in sources) else ""
        return {"source": kind, "added_by": "", "added": ""}

    @app.get("/api/projects/{project:path}")
    def api_project(project: str):
        versions, watched = store.versions(project), poller.repos.find(project)
        if not versions and not watched:
            raise HTTPException(404, "No such project")
        name = project if versions else watched["repo"]
        why, names = why_kept(name), names_of(versions)
        return {"project": name, "title": versions[0].title if versions and versions[0].title else name,
                "versions": [version_json(v, names) for v in versions], "watched": watched,
                "deletable": not why, "why_kept": why}

    def why_kept(project: str) -> str:
        """Why a project cannot be deleted on the page ("" if it can: added on the page, by watching
        its repository or uploading, and nothing would bring it back)."""
        watched = poller.repos.find(project)
        if watched and watched["fixed"]:
            return "Its repository is in the server's settings (BOARDATLAS_REPOS)."
        if any(v.source.startswith("folder:") for v in store.versions(project)):
            return "Its versions come from the server's folder: they would come back."
        used = [sy.name or slug for slug, sy in systems.list()
                if any((b.get("project") or "").lower() == project.lower() for b in sy.boards.values())]
        if used:
            return f"It is a board of the system {', '.join(used)}: take it out there first."
        return ""

    @app.delete("/api/projects/{project:path}")
    def api_project_delete(project: str, request: Request):
        """Delete a project added on the page: no longer watched, and its versions, the atlases
        generated here with their logs, its build settings and its comparisons are deleted from
        the server (nothing on GitHub changes)."""
        versions, watched = store.versions(project, every=True), poller.repos.find(project)
        if not versions and not watched:
            raise HTTPException(404, "No such project")
        name = versions[0].project if versions else watched["repo"]
        why = why_kept(name)
        if why:
            raise HTTPException(409, why)
        if store.builds(name, status="running"):
            raise HTTPException(409, "One of its atlases is being generated: delete it when that has ended")
        shown = len(store.versions(name))
        if watched:
            poller.repos.remove(watched["repo"])
        for v in versions:
            forget_version(v.id)
        uploaded = {b["sha"] for b in store.builds(name, limit=10000)}
        for bid in store.builds_forget(name):
            (builder.dir / f"{bid}.log").unlink(missing_ok=True)
        for sha in uploaded:
            builder.forget_upload(sha)
        recipes.forget(name)
        store.event_add("watch", f"deleted, with {plural(shown, 'version', 'versions')}", name, by=user(request) or "")
        return {"ok": True}

    @app.get("/api/status")
    def api_status():
        day = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 86400))
        return {**poller.last, "sources": len(poller.repos.names()) + (1 if s.folder else 0), "new_24h": store.new_since(day),
                "uploads": s.uploads, "designs": s.uploads and not poller.builder.why_not_here()}

    # ------------------------------------------------------------- finding boards in the organisation
    explorer = poller.explorer

    @app.get("/api/explore")
    def api_explore():
        return explorer.state()

    @app.post("/api/explore")
    def api_explore_now():
        """Look through the organisation's repositories now (in the background)."""
        if poller.gh is None:
            raise HTTPException(409, "This server has no GitHub token (GITHUB_TOKEN), so it cannot look at repositories")
        if not explorer.org():
            raise HTTPException(409, "No organisation to look in: set BOARDATLAS_ORG, or watch a repository")
        explorer.start()
        return explorer.state()

    @app.put("/api/explore")
    async def api_explore_settings(request: Request):
        """daily: look every day; dismiss: repositories not to point out again."""
        try:
            body = await request.json()
        except ValueError:
            body = {}
        if not isinstance(body, dict):
            raise HTTPException(422, "Settings are an object")
        dismiss = body.get("dismiss")
        explorer.settings(body["daily"] if "daily" in body else None, [str(r) for r in dismiss] if isinstance(dismiss, list) else None)
        return explorer.state()

    @app.get("/api/log")
    def api_log(before: int = 0, limit: int = 60):
        """The pull log, newest first: what was pulled, generated or uploaded, and what could not be read."""
        rows = store.events(before or None, max(1, min(limit, 200)))
        labels = {}
        for r in rows:
            for vid in r["versions"]:
                if vid not in labels:
                    v = store.get(vid)
                    labels[vid] = version_json(v, names_of(store.versions(v.project))) if v else None
            r["versions"] = [labels[vid] for vid in r["versions"] if labels.get(vid)]
        return rows

    # ------------------------------------------------------------- adding projects on the page
    @app.get("/api/sources")
    def api_sources():
        return {"github": poller.gh is not None, "branches": s.branches, "suffix": s.asset_suffix,
                "build": poller.builder.why_not() or True,
                "artifact": s.artifact, "folder": bool(s.folder), "repos": poller.repos.all()}

    @app.post("/api/sources")
    async def api_watch(request: Request):
        """Watch a GitHub repository: its releases' viewer files and its CI-built viewers."""
        body = await request.json()
        name = repo_name(str(body.get("repo", "")) if isinstance(body, dict) else "")
        if not name:
            raise HTTPException(422, "Give the repository as owner/name or its GitHub address")
        if poller.gh is None:
            raise HTTPException(409, "This server has no GitHub token (GITHUB_TOKEN), so it cannot read repositories")
        if poller.repos.find(name):
            raise HTTPException(409, f"{name} is watched already")
        try:
            full = poller.gh.repo(name)
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GitHub did not answer: {e}")
        if not full:
            raise HTTPException(422, f"The server cannot see {name}: check the name, and that its token may read it")
        try:
            entry = poller.repos.add(full, user(request) or "")
        except ValueError as e:
            raise HTTPException(409, str(e))
        store.event_add("watch", "now watched", full, by=user(request) or "")
        poller.poke()
        return entry

    @app.delete("/api/sources/{repo:path}")
    def api_unwatch(repo: str, request: Request):
        """Stop watching a repository added on the page; the versions already fetched stay."""
        entry = poller.repos.find(repo)
        if entry is None:
            raise HTTPException(404, "Not watched")
        if entry["fixed"]:
            raise HTTPException(409, "This repository is in the server's settings (BOARDATLAS_REPOS)")
        poller.repos.remove(entry["repo"])
        store.event_add("watch", "no longer watched; its versions stay", entry["repo"], by=user(request) or "")
        return {"ok": True}

    # ------------------------------------------------------------- atlases built on the server (builds.py)
    builder, recipes = poller.builder, poller.recipes

    def watched_repo(repo: str) -> str:
        entry = poller.repos.find(repo)
        if entry is None:
            raise HTTPException(404, "Not a watched repository")
        return entry["repo"]

    def first_branch(name: str) -> str:
        return poller.branch(name)

    @app.get("/api/repos/{repo:path}/build")
    def api_build(repo: str):
        name = watched_repo(repo)
        recipe = recipes.get(name)
        use = builder.fill(name, recipe) if not builder.why_not() else recipe
        # recipe: the board's own settings; use: what a build uses (with the design found by itself
        # and the server's convert command where they name none); missing: why it cannot, or ""
        return {"repo": name, "why_not": builder.why_not(), "recipe": recipe, "use": use,
                "missing": builder.missing(use), "convert_default": s.convert, "branches": s.branches,
                "minutes": s.build_minutes, "builds": store.builds(name, limit=20)}

    @app.put("/api/repos/{repo:path}/build")
    async def api_build_save(repo: str, request: Request):
        name = watched_repo(repo)
        try:
            recipe = clean_recipe(await request.json())
            if recipe["on"] and builder.missing(builder.fill(name, recipe)):
                raise ValueError(builder.missing(builder.fill(name, recipe)))
            recipe = recipes.set(name, recipe)
        except ValueError as e:
            raise HTTPException(422, str(e))
        if recipe["on"]:
            poller.poke()  # look for commits to build now
        return api_build(name)

    @app.post("/api/repos/{repo:path}/build")
    async def api_build_now(repo: str, request: Request):
        """Build a branch's newest commit now, whether its design changed or not."""
        name = watched_repo(repo)
        try:
            body = await request.json()
        except ValueError:
            body = {}
        body = body if isinstance(body, dict) else {}
        branch = str(body.get("branch") or first_branch(name))
        sha = str(body.get("sha") or "")
        if sha and not re.fullmatch(r"[0-9a-f]{7,40}", sha):
            raise HTTPException(422, "Not a commit")
        try:
            bid = builder.request(name, branch, sha, user(request) or "")
        except ValueError as e:
            raise HTTPException(409, str(e))
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GitHub did not answer: {e}")
        return store.build_get(bid)

    @app.get("/api/repos/{repo:path}/branches")
    def api_branches(repo: str):
        """The repository's branches, the one shown by default first: to look at another one's commits."""
        name = watched_repo(repo)
        if poller.gh is None:
            raise HTTPException(409, "This server has no GitHub token")
        first = first_branch(name)
        try:
            names = [b["name"] for b in poller.gh.json(f"/repos/{name}/branches", per_page=100)]
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GitHub did not answer: {e}")
        return {"default": first, "branches": [first] + sorted((b for b in names if b != first), key=str.lower)}

    @app.get("/api/repos/{repo:path}/commits")
    def api_commits(repo: str, branch: str = "", page: int = 1):
        """A branch's commits, newest first, each with the versions made of it and its latest
        build: to list every commit and generate an atlas of any of them on request."""
        name = watched_repo(repo)
        if poller.gh is None:
            raise HTTPException(409, "This server has no GitHub token")
        branch = branch or first_branch(name)
        try:
            commits, fresh = poller.commit_page(name, branch, max(1, page))
            tags = poller.tags_of(name)
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GitHub did not answer: {e}")
        versions = store.versions(name)
        names = names_of(versions)
        made: dict[str, list] = {}
        for v in versions:
            if v.sha:
                made.setdefault(v.sha, []).append(version_json(v, names))
        latest_build: dict[str, dict] = {}
        for b in store.builds(name, limit=1000):  # newest first
            latest_build.setdefault(b["sha"], b)
        return {"branch": branch, "page": max(1, page), "more": len(commits) == 30, "fresh": fresh,
                "commits": [{**c, "tags": tags.get(c["sha"], []), "versions": made.get(c["sha"], []),
                             "build": latest_build.get(c["sha"])} for c in commits]}

    @app.get("/api/repos/{repo:path}/designs")
    def api_designs(repo: str):
        """The design files in a repository (KiCad and Altium projects), to pick the one to build."""
        name = watched_repo(repo)
        if poller.gh is None:
            raise HTTPException(409, "This server has no GitHub token")
        try:
            files = poller.gh.files(name, first_branch(name))
        except httpx.HTTPError as e:
            raise HTTPException(502, f"GitHub did not answer: {e}")
        return sorted((f for f in files if f.lower().endswith(DESIGNS)), key=lambda f: (f.count("/"), f.lower()))

    @app.get("/api/builds/{bid}/log")
    def api_build_log(bid: int):
        if not store.build_get(bid):
            raise HTTPException(404, "No such build")
        f = builder.dir / f"{bid}.log"
        text = f.read_text(encoding="utf-8", errors="replace") if f.exists() else "(no log yet)"
        return PlainTextResponse(text[-2_000_000:])

    @app.post("/api/upload")
    async def api_upload(request: Request, project: str, label: str = ""):
        """An atlas file uploaded on the page, as a version of a project (a new one or not); only
        if the server allows it (BOARDATLAS_UPLOADS=1)."""
        if not s.uploads:
            raise HTTPException(403, "Uploading is switched off on this server (BOARDATLAS_UPLOADS=1 switches it on)")
        project, label = project.strip().strip("/"), label.strip()[:80]
        if not PROJECT.fullmatch(project):
            raise HTTPException(422, "A project name is letters, digits, . _ - and spaces, at most three parts with /")
        if int(request.headers.get("content-length") or 0) > MAX_UPLOAD:
            raise HTTPException(413, "The file is larger than 300 MB")
        body = await request.body()
        source = "upload:" + hashlib.sha256(body).hexdigest()[:24]
        if store.has(source):
            raise HTTPException(409, "This file is here already")
        try:
            v = store.add(project, label or "upload", "file", label or "upload", "", "", source, body)
        except ValueError:
            raise HTTPException(422, "This is not a BoardAtlas page (a viewer HTML file made by boardatlas)")
        store.event_add("upload", f"uploaded as {v.label}", project, [v.id], by=user(request) or "")
        return version_json(v, names_of(store.versions(v.project)))

    @app.post("/api/upload-design")
    async def api_upload_design(request: Request, project: str, label: str):
        """Design files uploaded on the page (a zip of a board's folder: an Altium or KiCad
        project), made into an atlas here as a version of a project; returns the build."""
        if not s.uploads:
            raise HTTPException(403, "Uploading is switched off on this server (BOARDATLAS_UPLOADS=1 switches it on)")
        why = builder.why_not_here()
        if why:
            raise HTTPException(409, why)
        project, label = project.strip().strip("/"), label.strip()[:80]
        if not PROJECT.fullmatch(project):
            raise HTTPException(422, "A project name is letters, digits, . _ - and spaces, at most three parts with /")
        if not label:
            raise HTTPException(422, "Give the version a name")
        if int(request.headers.get("content-length") or 0) > MAX_UPLOAD:
            raise HTTPException(413, "The files are larger than 300 MB")
        body = await request.body()
        try:
            bid = builder.upload(project, label, body, user(request) or "")
        except ValueError as e:
            raise HTTPException(422, str(e))
        store.event_add("upload", f"design files uploaded, to be generated as {label}", project, None, bid, user(request) or "")
        return store.build_get(bid)

    @app.get("/api/builds/{bid}")
    def api_build_get(bid: int):
        b = store.build_get(bid)
        if b is None:
            raise HTTPException(404, "No such build")
        return b

    def forget_version(vid: int) -> None:
        store.remove(vid)  # its atlas and pictures too, if no other version has them
        for f in [*(s.data / "compared").glob(f"{vid}-*.html"), *(s.data / "compared").glob(f"*-{vid}.v*.html"),
                  *(s.data / "renders").glob(f"{vid}.png"), *(s.data / "renders").glob(f"{vid}-B.png")]:  # older servers'
            f.unlink(missing_ok=True)
        for b in store.builds(limit=1000):
            if b["version"] == vid:
                store.build_set(b["id"], version=None, note="Its version was removed")

    @app.delete("/api/versions/{vid}")
    def api_version_delete(vid: int):
        """Remove an uploaded version, or one this server built (versions from GitHub or the
        folder would come back). A removed build is not built again by itself."""
        v = store.get(vid)
        if v is None:
            raise HTTPException(404, "No such version")
        if not v.source.startswith(("upload:", "build:")):
            raise HTTPException(409, "Only uploaded versions and the server's own builds can be removed here")
        forget_version(vid)
        return {"ok": True}

    @app.delete("/api/builds/{bid}")
    def api_build_delete(bid: int):
        """Remove a build from the list, with the version it made and its log; a waiting build
        is called off."""
        b = store.build_get(bid)
        if b is None:
            raise HTTPException(404, "No such build")
        if b["status"] == "running":
            raise HTTPException(409, "This build is running; remove it when it has ended")
        if b["version"] and store.get(b["version"]):
            forget_version(b["version"])
        store.build_set(bid, status="removed", version=None)  # kept, so the commit is not built again by itself
        (builder.dir / f"{bid}.log").unlink(missing_ok=True)
        builder.forget_upload(b["sha"])  # uploaded files no build waits for
        return {"ok": True}

    @app.post("/api/refresh")
    def api_refresh():
        poller.poke()
        return {"ok": True}

    # ------------------------------------------------------------- systems: boards joined by connectors
    def _system(slug: str):
        try:
            return systems.get(slug)
        except KeyError:
            raise HTTPException(404, "No such system")

    def _joined(slug: str, at: str = ""):
        """The system's boards joined; at="BOARD=label,..." reads some boards at other versions."""
        try:
            wanted = dict(x.split("=", 1) for x in at.split(",") if "=" in x)
            return systems.joined(systems.at(_system(slug), wanted))
        except ValueError as e:
            raise HTTPException(409, str(e))

    def big_parts(board) -> list:
        """The parts with the most pins (chips, sensors, connectors), to map pins between."""
        parts = sorted(((ref, len(set(board.pads(ref))), board.value(ref)) for ref in board.fps), key=lambda p: (-p[1], p[0]))
        return [list(p) for p in parts[:40] if p[1] >= 5]

    def system_json(slug: str) -> dict:
        system = _system(slug)
        boards, versions = systems.resolve(system)
        return {"slug": slug, "definition": system.to_json(), "boards": {
            name: {"project": b["project"], "version": b.get("version") or "latest",
                   "resolved": version_json(versions[name], names_of(store.versions(versions[name].project))) if versions.get(name) else None,
                   "connectors": [[ref, n, boards[name].value(ref)] for ref, n in boards[name].connectors()]
                   if name in boards else [],
                   "parts": big_parts(boards[name]) if name in boards else []}
            for name, b in system.boards.items()}}

    @app.get("/api/systems")
    def api_systems():
        return [{"slug": slug, "name": sy.name, "boards": sy.boards, "connections": len(sy.connections)}
                for slug, sy in systems.list()]

    @app.post("/api/systems")
    async def api_system_create(request: Request):
        try:
            slug = systems.save(None, await request.json())
        except ValueError as e:
            raise HTTPException(422, str(e))
        return system_json(slug)

    @app.get("/api/systems/{slug}")
    def api_system(slug: str):
        return system_json(slug)

    @app.put("/api/systems/{slug}")
    async def api_system_save(slug: str, request: Request):
        _system(slug)
        try:
            systems.save(slug, await request.json())
        except ValueError as e:
            raise HTTPException(422, str(e))
        return system_json(slug)

    @app.delete("/api/systems/{slug}")
    def api_system_delete(slug: str):
        _system(slug)
        systems.delete(slug)
        return {"ok": True}

    @app.get("/api/systems/{slug}/suggest")
    def api_system_suggest(slug: str):
        system = _system(slug)
        boards, _ = systems.resolve(system)
        return suggest(boards, system.connections)

    @app.get("/api/systems/{slug}/check")
    def api_system_check(slug: str):
        joined, _ = _joined(slug)
        return joined.check()

    @app.get("/api/systems/{slug}/trace")
    def api_system_trace(slug: str, start: str, at: str = ""):
        joined, versions = _joined(slug, at)
        try:
            result = joined.trace(start)
        except ValueError as e:
            raise HTTPException(404, str(e))
        return {**result, "versions": {n: v.id for n, v in versions.items() if v}}

    @app.get("/api/systems/{slug}/map")
    def api_system_map(slug: str, source: str, target: str, at: str = ""):
        """Every pin of one part and where it lands on another, e.g. a sensor's pins on an FPGA."""
        joined, versions = _joined(slug, at)
        try:
            table = joined.pin_table(source, target)
        except ValueError as e:
            raise HTTPException(404, str(e))
        return {**table, "versions": {n: version_json(v, names_of(store.versions(v.project))) for n, v in versions.items() if v}}

    @app.get("/api/systems/{slug}/pins.csv")
    def api_system_pins(slug: str, at: str = ""):
        """Every connection's pins: which pin meets which, the nets on both sides (a spreadsheet)."""
        joined, _ = _joined(slug, at)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(PIN_COLUMNS)
        w.writerows(connection_pins(joined.system, joined.boards))
        return Response("\ufeff" + buf.getvalue(), media_type="text/csv; charset=utf-8",  # the mark: Excel reads UTF-8
                        headers={"Content-Disposition": f'attachment; filename="{slug}-pins.csv"'})

    @app.get("/api/systems/{slug}/mate")
    def api_system_mate(slug: str, a: str, b: str, at: str = ""):
        """Two connectors side by side: where each is on its board, its pads and their nets, and how
        well each pin mapping fits (to check a connection by eye)."""
        joined, versions = _joined(slug, at)
        ends = []
        for spec in (a, b):
            name, _, ref = spec.partition(".")
            if name not in joined.boards or ref not in joined.boards[name].fps:
                raise HTTPException(404, f"{spec}: no such part")
            ends.append((joined.boards[name], ref))
        saved = next((c.pins for c in joined.system.connections
                      if {c.a, c.b} == {(ends[0][0].name, ends[0][1]), (ends[1][0].name, ends[1][1])}), None)
        return {"a": footprint_view(*ends[0]), "b": footprint_view(*ends[1]),
                "versions": {n: v.id for n, v in versions.items() if v},
                "fits": mate(ends[0][0], ends[0][1], ends[1][0], ends[1][1]),
                "saved": saved if isinstance(saved, str) else ("pin list" if saved else None)}

    @app.get("/api/systems/{slug}/find")
    def api_system_find(slug: str, q: str = "", at: str = ""):
        """Pins and nets to start a trace from, for the search box."""
        joined, _ = _joined(slug, at)
        q = q.strip()
        if len(q) < 2:
            return []
        low, hits = q.lower(), []
        for name, board in joined.boards.items():
            for i, net in enumerate(board.nets):
                if low in leaf(net).lower():
                    hits.append({"start": f"{name}:{net}", "board": name, "label": net, "kind": "net",
                                 "rank": 0 if leaf(net).lower() == low else 1 if leaf(net).lower().startswith(low) else 2})
            if "." in q:
                for (ref, pad), n in board.net_of.items():
                    pin = f"{ref}.{pad}"
                    if pin.lower().startswith(low):
                        hits.append({"start": f"{name}:{pin}", "board": name, "label": pin, "kind": "pin",
                                     "net": board.nets[n], "rank": 0 if pin.lower() == low else 1})
        hits.sort(key=lambda h: (h["rank"], len(h["label"]), h["board"], h["label"]))
        return hits[:25]

    @app.get("/api/render/{vid}")
    def api_render(vid: int, side: str = "F"):
        v = store.get(vid)
        if not v or side not in ("F", "B"):
            raise HTTPException(404, "No such version")
        cached = store.picture(v, side)
        if not cached.exists():
            png = render_png(store.page(v), side)
            if png is None:
                raise HTTPException(404, "No picture in this atlas")
            cached.parent.mkdir(parents=True, exist_ok=True)
            cached.write_bytes(png)
        return FileResponse(cached, media_type="image/png", headers={"Cache-Control": "private, max-age=86400"})

    def server_script(v: Version, compared: dict | None = None) -> str:
        """Tells the viewer where it is: the project and version, on a comparison both versions
        (for its back button, its version choice and its changes view)."""
        info = {"project": v.project, "id": v.id, "label": v.label, **({"compare": compared} if compared else {})}
        return "<script>window.KV_SERVER=" + json.dumps(info).replace("</", "<\\/") + ";</script>"

    @app.get("/v/{vid}", response_class=HTMLResponse)
    def view(vid: int):
        """A version on the server's own viewer (with a way back and to the other versions)."""
        v = store.get(vid)
        if not v:
            raise HTTPException(404, "No such version")
        return show(v)

    def show(v: Version) -> HTMLResponse:
        atlas = store.page(v)
        try:
            return HTMLResponse(on_viewer(atlas, server_script(v)))
        except ValueError:  # not laid out as expected: the page as it is
            return HTMLResponse(atlas)

    viewer = hashlib.sha256(TEMPLATE.read_bytes()).hexdigest()[:10]  # comparisons made on another viewer are made again

    @app.get("/compare", response_class=HTMLResponse)
    def compared(a: int, b: int):
        va, vb = store.get(a), store.get(b)
        if not va or not vb:
            raise HTTPException(404, "No such version")
        if va.project != vb.project:
            raise HTTPException(400, "Both versions must be of the same project")
        cached = s.data / "compared" / f"{a}-{b}.v{__version__}-{viewer}.html"  # pages of this server's viewer
        if not cached.exists():
            new_page, old_page = store.page(vb), store.page(va)
            new, old = page_data(new_page), page_data(old_page)
            new.pop("changes", None)
            changes = compare(old, new)
            changes["drawings"] = drawing_changes(old, svgs_of(old_page), new, svgs_of(new_page))
            changes["since"] = va.label  # the server's names for the two, not what the files carry
            new["changes"] = changes
            cached.write_text(diff_page(new_page, old_page, new, va.label, vb.label,
                                        server_script(vb, {"a": a, "b": b})), encoding="utf-8")
        return HTMLResponse(cached.read_text(encoding="utf-8"))

    @app.get("/api/versions")
    def api_versions():
        out = []
        for name, _, _ in store.projects():
            versions = store.versions(name)
            names = names_of(versions)
            out += [version_json(v, names) for v in versions]
        return out

    return app
