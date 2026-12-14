"""The server's web pages: projects, their versions, an atlas, and two versions compared."""
from __future__ import annotations

import html
import os
import secrets
from contextlib import asynccontextmanager
from urllib.parse import quote, urlencode

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse
from starlette.middleware.sessions import SessionMiddleware

from boardatlas import __version__
from boardatlas.compare import compare, page_data, with_data

from .config import Settings
from .sources import Poller
from .store import Store, Version

GITHUB_WEB = os.environ.get("GITHUB_WEB", "https://github.com")
OPEN = {"/healthz", "/login", "/auth/callback"}  # reachable without signing in

CSS = """
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:#09090b;color:#e4e4e7}
a{color:#38bdf8;text-decoration:none}a:hover{text-decoration:underline}
header{display:flex;align-items:center;gap:12px;padding:12px 20px;border-bottom:1px solid #27272a;background:#18181b}
header .logo{width:28px;height:28px;border-radius:8px;background:linear-gradient(135deg,#0ea5e9,#4f46e5)}
header b{font-size:15px}header .sp{flex:1}header small{color:#71717a}
main{max-width:1100px;margin:0 auto;padding:20px}
h1{font-size:18px;margin:4px 0 14px}h2{font-size:14px;margin:22px 0 8px;color:#a1a1aa;text-transform:uppercase;letter-spacing:.06em}
table{width:100%;border-collapse:collapse}th,td{padding:7px 10px;border-bottom:1px solid #27272a;text-align:left;vertical-align:middle}
th{font-size:11px;color:#71717a;text-transform:uppercase;letter-spacing:.06em}tr:hover td{background:#18181b}
.tag{display:inline-block;padding:1px 7px;border-radius:5px;font-size:11px;font-weight:600}
.release{background:#0c4a6e;color:#bae6fd}.commit{background:#3f3f46;color:#e4e4e7}.file{background:#422006;color:#fde68a}
.muted{color:#71717a}.mono{font-family:ui-monospace,Consolas,monospace;font-size:12px}
.card{border:1px solid #27272a;border-radius:10px;background:#18181b;padding:14px 16px;margin-bottom:10px;display:flex;gap:14px;align-items:center}
.card .sp{flex:1}button,.btn{background:#0284c7;color:white;border:0;border-radius:6px;padding:6px 12px;font:inherit;cursor:pointer}
button.ghost{background:transparent;border:1px solid #3f3f46;color:#d4d4d8}
.warn{border:1px solid #92400e;background:#451a03;color:#fde68a;border-radius:8px;padding:8px 12px;margin:10px 0}
"""


def esc(s: object) -> str:
    return html.escape(str(s), quote=True)


def page(title: str, body: str, user: str | None) -> HTMLResponse:
    who = (f'<small>{esc(user)}</small> <a href="/logout">Sign out</a>' if user else "")
    return HTMLResponse(f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>{esc(title)} · BoardAtlas</title>
<style>{CSS}</style></head><body><header><span class="logo"></span><b><a href="/" style="color:inherit">BoardAtlas</a></b>
<span class="sp"></span>{who}</header><main>{body}</main></body></html>""")


def when(v: Version) -> str:
    return v.created.replace("T", " ").replace("Z", "")[:16]


def create_app(s: Settings | None = None, poll: bool = True) -> FastAPI:
    s = s or Settings()
    problems = s.check()
    if problems:
        raise SystemExit("BoardAtlas server cannot start:\n  " + "\n  ".join(problems))
    store = Store(s.data)
    poller = Poller(store, s)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if poll:
            poller.start()
        yield
        poller.stop()

    app = FastAPI(title="BoardAtlas", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None)
    app.state.store, app.state.poller, app.state.settings = store, poller, s

    @app.middleware("http")
    async def signed_in(request: Request, call_next):
        if s.no_auth or request.url.path in OPEN or request.session.get("user"):
            return await call_next(request)
        if request.method == "GET":
            return RedirectResponse("/login?" + urlencode({"next": str(request.url.path)}))
        return PlainTextResponse("Sign in first", status_code=401)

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
    @app.get("/login")
    def login(request: Request, next: str = "/"):
        if s.no_auth:
            return RedirectResponse("/")
        state = secrets.token_urlsafe(24)
        request.session["state"], request.session["next"] = state, next if next.startswith("/") else "/"
        return RedirectResponse(f"{GITHUB_WEB}/login/oauth/authorize?" + urlencode({
            "client_id": s.client_id, "redirect_uri": f"{s.public_url}/auth/callback",
            "scope": "read:org", "state": state, "allow_signup": "false"}))

    @app.get("/auth/callback")
    def callback(request: Request, code: str = "", state: str = ""):
        if not code or not state or state != request.session.pop("state", None):
            return page("Sign in", '<div class="warn">The sign-in could not be checked. '
                        '<a href="/login">Try again</a>.</div>', None)
        with httpx.Client(timeout=30) as http:
            token = http.post(f"{GITHUB_WEB}/login/oauth/access_token", headers={"Accept": "application/json"},
                              data={"client_id": s.client_id, "client_secret": s.client_secret, "code": code,
                                    "redirect_uri": f"{s.public_url}/auth/callback"}).json().get("access_token")
            if not token:
                return page("Sign in", '<div class="warn">GitHub did not confirm the sign-in. '
                            '<a href="/login">Try again</a>.</div>', None)
            gh = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}
            login_name = http.get(f"{s.github_api}/user", headers=gh).json().get("login", "")
            member = http.get(f"{s.github_api}/user/memberships/orgs/{quote(s.org)}", headers=gh)
        if member.status_code != 200 or member.json().get("state") != "active":
            return page("Sign in", f'<div class="warn">{esc(login_name)} is not a member of {esc(s.org)} '
                        '(or did not grant access to it), so this BoardAtlas stays closed.</div>', None)
        request.session["user"] = login_name
        return RedirectResponse(request.session.pop("next", "/"))

    @app.get("/logout")
    def logout(request: Request):
        request.session.clear()
        return page("Signed out", '<p>Signed out. <a href="/login">Sign in again</a></p>', None)

    # ------------------------------------------------------------- pages
    @app.get("/", response_class=HTMLResponse)
    def projects(request: Request):
        rows = store.projects()
        cards = "".join(
            f'<div class="card"><div><b><a href="/p/{esc(name)}">{esc(newest.title or name)}</a></b>'
            f'<div class="muted mono">{esc(name)}</div></div><span class="sp"></span>'
            f'<span class="muted">{n} version{"s" if n != 1 else ""} · newest </span>'
            f'<a href="/v/{newest.id}">{esc(newest.label)}</a><span class="muted">{esc(when(newest))}</span></div>'
            for name, n, newest in rows)
        last = poller.last
        status = (f'<p class="muted">Last fetched {esc(last["at"])}: {last["added"]} new.'
                  + "".join(f'<div class="warn">{esc(e)}</div>' for e in last["errors"]) + "</p>") if last["at"] else ""
        refresh = ('<form method="post" action="/refresh" style="display:inline"><button class="ghost">'
                   'Fetch new versions now</button></form>')
        empty = "" if rows else '<p class="muted">No atlases yet. They appear as soon as one is fetched.</p>'
        return page("Projects", f"<h1>Projects</h1>{cards}{empty}<p>{refresh}</p>{status}", user(request))

    @app.get("/p/{project:path}", response_class=HTMLResponse)
    def project(request: Request, project: str):
        versions = store.versions(project)
        if not versions:
            raise HTTPException(404, "No such project")
        body = [f'<h1>{esc(versions[0].title or project)} <span class="muted mono">{esc(project)}</span></h1>',
                '<form action="/compare" method="get"><table><tr><th>Version</th><th>Kind</th><th>Built</th>'
                '<th>Changes</th><th title="older">A</th><th title="newer">B</th></tr>']
        for i, v in enumerate(versions):
            older = versions[i + 1] if i + 1 < len(versions) else None
            changes = (f'<a href="/compare?a={older.id}&amp;b={v.id}">since {esc(older.label)}</a>' if older else
                       '<span class="muted">first</span>')
            body.append(
                f'<tr><td><a href="/v/{v.id}"><b>{esc(v.label)}</b></a></td><td><span class="tag {esc(v.kind)}">'
                f'{esc(v.kind)}</span></td><td class="mono">{esc(when(v))}</td><td>{changes}</td>'
                f'<td><input type="radio" name="a" value="{v.id}"{" checked" if i == 1 else ""}></td>'
                f'<td><input type="radio" name="b" value="{v.id}"{" checked" if i == 0 else ""}></td></tr>')
        body.append('</table><p><button>Compare A with B</button> <span class="muted">opens B with what changed since A'
                    '</span></p></form>')
        return page(project, "".join(body), user(request))

    def back_link(p: str, project: str, note: str = "") -> str:
        # in the middle of the atlas's footer bar, over its usage hint, not over the views or panels
        bar = (f'<a href="/p/{esc(project)}" style="position:fixed;left:50%;transform:translateX(-50%);bottom:3px;'
               'z-index:9999;background:#0284c7;color:#fff;font:11px/1.6 system-ui;padding:0 10px;'
               f'border-radius:999px;text-decoration:none;white-space:nowrap">← {esc(project)} versions{esc(note)}</a>')
        cut = p.rfind("</body>")
        return p[:cut] + bar + p[cut:] if cut >= 0 else p + bar

    @app.get("/v/{vid}", response_class=HTMLResponse)
    def view(vid: int):
        v = store.get(vid)
        if not v:
            raise HTTPException(404, "No such version")
        return HTMLResponse(back_link(store.page(v), v.project))

    @app.get("/compare", response_class=HTMLResponse)
    def compared(a: int, b: int):
        va, vb = store.get(a), store.get(b)
        if not va or not vb:
            raise HTTPException(404, "No such version")
        if va.project != vb.project:
            raise HTTPException(400, "Both versions must be of the same project")
        cached = s.data / "compared" / f"{a}-{b}.html"
        if not cached.exists():
            new_page = store.page(vb)
            new, old = page_data(new_page), page_data(store.page(va))
            new.pop("changes", None)
            changes = compare(old, new)
            changes["since"] = va.label  # the server's names for the two, not what the files carry
            new["changes"] = changes
            cached.write_text(with_data(new_page, new), encoding="utf-8")
        return HTMLResponse(back_link(cached.read_text(encoding="utf-8"), vb.project,
                                      f" · {vb.label} compared with {va.label}"))

    @app.post("/refresh")
    def refresh():
        poller.poke()
        return RedirectResponse("/", status_code=303)

    @app.get("/api/versions")
    def api_versions():
        return JSONResponse([{k: getattr(v, k) for k in ("id", "project", "label", "kind", "ref", "sha", "created",
                                                          "title", "atlas", "size")}
                             for name, _, _ in store.projects() for v in store.versions(name)])

    return app
