"""The server, with small made-up atlases (no KiCad needed): pip install -e ".[test]" && pytest"""
from __future__ import annotations

import base64
import gzip
import io
import json
import sqlite3
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from boardatlas.compare import page_data
from boardatlas.server.config import Settings
from boardatlas.server.sources import GitHub, Poller, scan_folder
from boardatlas.server.store import Store
from boardatlas.server.systems import Systems
from boardatlas.server.web import create_app


def atlas(version: str, parts: dict[str, str]) -> bytes:
    """A page with just enough design data to be listed and compared."""
    data = {
        "title": "Demo board", "version": version, "generated": "2026-01-01 00:00",
        "parts": {ref: {"value": value, "footprint": "R0402"} for ref, value in parts.items()},
        "board": {"nets": ["GND"], "footprints": [
            {"ref": ref, "side": "F", "x": 10.0 * i, "y": 0.0, "rot": 0.0, "box": [0, 0, 1, 1],
             "pads": [[0, "1", "rect", 0, 0, 1, 1, 0, "F"]]} for i, ref in enumerate(parts)]},
    }
    packed = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
    return (f'<!doctype html><html><body><div id="root"></div><script>window.KV_DATA="{packed}";'
            'window.KV_SVGS=[];window.KV_IMGS=[];</script></body></html>').encode()


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    folder = tmp_path / "in" / "demo" / "board"
    folder.mkdir(parents=True)
    (folder / "v1.html").write_bytes(atlas("v1", {"R1": "10k"}))
    (folder / "v2.html").write_bytes(atlas("v2", {"R1": "4k7", "R2": "1k"}))
    s = Settings()
    s.data, s.folder, s.repos, s.no_auth = tmp_path / "data", tmp_path / "in", [], True
    return s


def test_folder_pages_and_compare(settings: Settings):
    client = TestClient(create_app(settings, poll=False))
    store: Store = client.app.state.store
    assert scan_folder(store, settings) == 2 and scan_folder(store, settings) == 0  # each file once

    home = client.get("/")
    assert home.status_code == 200 and '<div id="root">' in home.text  # the app, which reads the JSON below
    assert client.get("/p/demo/board").text == home.text
    projects = client.get("/api/projects").json()
    assert [(p["project"], p["title"], p["count"], p["newest"]["label"]) for p in projects] == \
        [("demo/board", "Demo board", 2, "v2")]
    detail = client.get("/api/projects/demo/board").json()
    by_label = {v["label"]: store.get(v["id"]) for v in detail["versions"]}
    assert [v["label"] for v in detail["versions"]] == ["v2", "v1"]  # newest first
    assert client.get("/api/projects/nope/none").status_code == 404
    assert client.get(f"/api/render/{by_label['v1'].id}").status_code == 404  # made-up atlases have no picture
    assert client.post("/api/refresh").json() == {"ok": True}

    opened = client.get(f"/v/{by_label['v1'].id}")  # on the server's viewer, which is told where it is
    assert opened.status_code == 200 and f'window.KV_SERVER={{"project": "demo/board", "id": {by_label["v1"].id}, "label": "v1"}}' in opened.text
    assert page_data(opened.text)["version"] == "v1"

    cmp = client.get(f"/compare?a={by_label['v1'].id}&b={by_label['v2'].id}")
    changes = page_data(cmp.text)["changes"]
    assert changes["since"] == "v1"
    assert f'"compare": {{"a": {by_label["v1"].id}, "b": {by_label["v2"].id}}}' in cmp.text  # opens the changes view
    older = json.loads(cmp.text.split("window.KV_OLD=", 1)[1].split(";</script>", 1)[0])  # the older drawings, for the picture diff
    assert older["label"] == "v1" and [f[0] for f in older["footprints"]] == ["R1"] and older["svgs"] == []
    assert '<div id="root">' in cmp.text and "<!--KV_DATA-->" not in cmp.text  # on this package's viewer
    assert changes["parts"]["added"] == ["R2"]
    assert changes["parts"]["changed"]["R1"] == [["value", "10k", "4k7"]]
    assert client.get(f"/compare?a={by_label['v1'].id}&b={by_label['v2'].id}").text == cmp.text  # cached

    api = client.get("/api/versions").json()
    assert {v["label"] for v in api} == {"v1", "v2"}

    # lasting links, by name instead of the server's numbers
    listed = {v["label"]: v for v in client.get("/api/projects/demo/board").json()["versions"]}
    assert (listed["v1"]["name"], listed["v1"]["link"]) == ("v1", "/p/demo/board/v/v1")
    assert client.get("/p/demo/board/v/v1").text == opened.text  # the same page as /v/<number>
    assert '"label": "v2"' in client.get("/p/demo/board/latest").text  # no release: the version shown for the project
    assert client.get("/p/demo/board/compare/v1...v2").text == cmp.text
    gone = client.get("/p/demo/board/v/v9")
    assert gone.status_code == 404 and "has no version v9" in gone.text
    assert '<div id="root">' in client.get("/p/demo/board").text  # the project's page, as before


def test_rebuilt_release_replaces_the_old_file(tmp_path: Path):
    store = Store(tmp_path)
    store.add("o/r", "v1", "release", "v1", "", "2026-01-01T00:00:00Z", "asset:1:a", atlas("v1", {"R1": "1k"}))
    store.add("o/r", "v1", "release", "v1", "", "2026-01-02T00:00:00Z", "asset:1:b", atlas("v1", {"R1": "2k"}))
    versions = store.versions("o/r")
    assert len(versions) == 1 and versions[0].source == "asset:1:b"
    assert len(list((tmp_path / "atlases").rglob("*.html"))) == 1
    with pytest.raises(ValueError):
        store.add("o/r", "x", "file", "x", "", "", "x", b"<html>not an atlas</html>")


def test_github_releases_and_artifacts(tmp_path: Path):
    zipped = io.BytesIO()
    with zipfile.ZipFile(zipped, "w") as z:
        z.writestr("board_main_viewer.html", atlas("main", {"R1": "1k"}))

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer t0ken"
        path = request.url.path
        if path == "/repos/o/r/releases":
            return httpx.Response(200, json=[{"tag_name": "v1", "draft": False, "assets": [
                {"id": 7, "name": "board_v1_viewer.html", "updated_at": "2026-01-01T00:00:00Z"},
                {"id": 8, "name": "board_v1_bom.csv", "updated_at": "2026-01-01T00:00:00Z"}]}])
        if path == "/repos/o/r/releases/assets/7":
            return httpx.Response(200, content=atlas("v1", {"R1": "1k"}))
        if path == "/repos/o/r/actions/artifacts":
            assert request.url.params["name"] == "kicad-release-viewer"
            return httpx.Response(200, json={"artifacts": [
                {"id": 1, "expired": False, "created_at": "2026-01-03T00:00:00Z",
                 "archive_download_url": "https://api.example/zip/1",
                 "workflow_run": {"head_branch": "main", "head_sha": "abcdef1234"}},
                {"id": 2, "expired": False, "created_at": "2026-01-04T00:00:00Z",
                 "archive_download_url": "https://api.example/zip/2",
                 "workflow_run": {"head_branch": "feature", "head_sha": "0000000"}}]})
        if path == "/zip/1":
            return httpx.Response(200, content=zipped.getvalue())
        return httpx.Response(404)

    s = Settings()
    s.repos, s.github_token, s.github_api = ["o/r"], "t0ken", "https://api.example"
    store = Store(tmp_path)
    gh = GitHub(s, transport=httpx.MockTransport(handler))
    assert gh.releases(store, "o/r") == 1 and gh.releases(store, "o/r") == 0
    assert gh.artifacts(store, "o/r") == 1  # only the watched branch
    labels = [(v.label, v.kind, v.sha) for v in store.versions("o/r")]
    assert labels == [("main · abcdef1", "commit", "abcdef1234"), ("v1", "release", "")]


def test_signing_in(tmp_path: Path):
    s = Settings()
    s.data, s.repos, s.no_auth = tmp_path, [], False
    s.client_id, s.client_secret, s.org = "id", "secret", "acme"
    s.secret, s.public_url = "x" * 40, "http://atlas.example"
    client = TestClient(create_app(s, poll=False), follow_redirects=False)
    assert client.get("/healthz").status_code == 200
    r = client.get("/p/o/r")
    assert r.status_code == 307 and r.headers["location"].startswith("/login")
    r = client.get(r.headers["location"])
    assert r.status_code == 307 and r.headers["location"].startswith("https://github.com/login/oauth/authorize?")
    assert "client_id=id" in r.headers["location"] and "read%3Aorg" in r.headers["location"]  # no token of its own to confirm members
    assert client.post("/api/refresh").status_code == 401
    assert client.get("/api/projects").status_code == 401  # the app's data: no redirect, an error
    assert client.get("/auth/callback?code=c&state=wrong").status_code == 200  # refused, with a message


def test_sign_in_asks_github_for_nothing_more(tmp_path: Path, monkeypatch):
    """A member the server's token confirms gets in with no scope; where it cannot tell, GitHub is
    asked again with read:org; someone else stays out. The person's GitHub token is not revoked
    (GitHub would forget the app was allowed, and ask at every sign-in)."""
    import boardatlas.server.web as web
    sees_members, asked, deleted = {"yes": True}, [], []
    members = {"alice", "bob", "carol"}

    def github(r: httpx.Request) -> httpx.Response:
        auth, path = r.headers.get("authorization", ""), r.url.path
        if r.method == "DELETE":
            deleted.append(path)
            return httpx.Response(204)
        if path == "/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "user-" + dict(x.split("=") for x in r.content.decode().split("&"))["code"]})
        if path == "/user":
            return httpx.Response(200, json={"login": auth.removeprefix("Bearer user-")})
        if path.startswith("/orgs/acme/members/"):
            assert auth == "Bearer server-token"
            asked.append(path.rsplit("/", 1)[1])
            if not sees_members["yes"]:
                return httpx.Response(302, headers={"location": "https://api.github.com/orgs/acme/public_members/x"})
            return httpx.Response(204 if path.rsplit("/", 1)[1] in members else 404)
        if path == "/user/memberships/orgs/acme":
            who = auth.removeprefix("Bearer user-")
            return httpx.Response(200, json={"state": "active"}) if who in members else httpx.Response(404, json={})
        return httpx.Response(404, json={})

    real = httpx.Client
    monkeypatch.setattr(web.httpx, "Client",  # the sign-in's own client (the server's other one has a transport)
                        lambda **kw: real(**{**kw, "transport": kw.get("transport") or httpx.MockTransport(github)}))
    s = Settings()
    s.data, s.repos, s.no_auth, s.github_token = tmp_path, [], False, "server-token"  # made up
    s.client_id, s.client_secret, s.org = "id", "secret", "acme"
    s.secret, s.public_url = "x" * 40, "http://atlas.example"
    app = create_app(s, poll=False)

    def sign_in(who: str, next: str = "/log"):
        client = TestClient(app, follow_redirects=False)
        r = client.get("/login", params={"next": next})
        scopes = []
        for _ in range(3):
            params = dict(httpx.URL(r.headers["location"]).params)
            scopes.append(params.get("scope", ""))
            r = client.get(f"/auth/callback?code={who}&state={params['state']}")
            if not r.headers.get("location", "").startswith("https://github.com/"):
                break
        return client, r, scopes

    client, r, scopes = sign_in("alice")
    assert (r.status_code, r.headers["location"], scopes) == (307, "/log", [""])  # no read:org asked
    assert client.get("/api/me").json()["user"] == "alice"

    client, r, scopes = sign_in("mallory")  # the server's token says no: GitHub is asked, and says no
    assert r.status_code == 200 and "not a member of acme" in r.text and scopes == ["", "read:org"]
    assert client.get("/api/me").status_code == 401

    sees_members["yes"] = False  # the server's token lacks Members: read
    client, r, scopes = sign_in("bob")
    assert (r.status_code, r.headers["location"], scopes) == (307, "/log", ["", "read:org"])
    assert client.get("/api/me").json()["user"] == "bob"
    client, r, scopes = sign_in("carol")  # known now: read:org at once, the server's token not asked again
    assert (r.status_code, scopes, asked.count("carol")) == (307, ["read:org"], 0)
    assert deleted == []  # no token revoked


def test_signing_out_and_where_a_sign_in_ends(tmp_path: Path, monkeypatch):
    import boardatlas.server.web as web
    def github(r: httpx.Request) -> httpx.Response:
        if r.url.path == "/login/oauth/access_token":
            return httpx.Response(200, json={"access_token": "user-token"})
        if r.url.path == "/user":
            return httpx.Response(200, json={"login": "alice"})
        if r.url.path == "/user/memberships/orgs/acme":
            return httpx.Response(200, json={"state": "active"})
        return httpx.Response(404, json={})
    real = httpx.Client
    monkeypatch.setattr(web.httpx, "Client", lambda **kw: real(**{**kw, "transport": kw.get("transport") or httpx.MockTransport(github)}))
    s = Settings()
    s.data, s.repos, s.no_auth, s.github_token = tmp_path, [], False, ""  # no token: read:org at once
    s.client_id, s.client_secret, s.org = "id", "secret", "acme"
    s.secret, s.public_url = "x" * 40, "http://atlas.example"
    client = TestClient(create_app(s, poll=False), follow_redirects=False)
    r = client.get("/logout")  # signed out already: the page, not a sign-in that ends signed out
    assert r.status_code == 200 and "signed out" in r.text
    for next, end in (("/logout", "/"), ("//elsewhere.example/x", "/"), ("/\\elsewhere.example", "/"),
                      ("https://elsewhere.example", "/"), ("/p/o/r?x=1", "/p/o/r?x=1")):
        r = client.get("/login", params={"next": next})
        params = dict(httpx.URL(r.headers["location"]).params)
        assert params["scope"] == "read:org"
        r = client.get(f"/auth/callback?code=c&state={params['state']}")
        assert r.headers["location"] == end, next
        client.get("/logout")


def test_settings_refuse_an_open_server(tmp_path: Path):
    s = Settings()
    s.data, s.no_auth = tmp_path, False
    s.client_id = s.client_secret = s.org = s.secret = s.public_url = ""
    with pytest.raises(SystemExit):
        create_app(s, poll=False)


def test_add_projects_on_the_page(settings: Settings):
    from boardatlas.server.sources import repo_name
    assert repo_name("https://github.com/owner/board/releases") == "owner/board"
    assert repo_name("owner/board.git") == "owner/board" and repo_name("not a repo") is None

    client = TestClient(create_app(settings, poll=False))  # no GitHub token: repositories cannot be added
    assert client.post("/api/sources", json={"repo": "owner/board"}).status_code == 409
    assert client.get("/api/sources").json()["github"] is False

    settings.github_token, settings.repos = "test-token", ["fixed/one"]  # made up; GitHub is mocked below
    client = TestClient(create_app(settings, poll=False))
    poller = client.app.state.poller
    seen = {"owner/board": "Owner/Board", "fixed/one": "fixed/one"}
    poller.gh = GitHub(settings, transport=httpx.MockTransport(lambda r: (
        httpx.Response(200, json={"full_name": seen[r.url.path[7:].lower()]}) if r.url.path[7:].lower() in seen
        else httpx.Response(404, json={}))))

    r = client.post("/api/sources", json={"repo": "https://github.com/owner/board/releases"})
    assert r.status_code == 200 and (r.json()["repo"], r.json()["fixed"]) == ("Owner/Board", False)
    assert client.post("/api/sources", json={"repo": "owner/board"}).status_code == 409  # already watched
    assert client.post("/api/sources", json={"repo": "nobody/missing"}).status_code == 422
    assert client.post("/api/sources", json={"repo": "not a repo"}).status_code == 422
    assert poller.repos.names() == ["fixed/one", "Owner/Board"]
    assert [r["repo"] for r in client.get("/api/sources").json()["repos"]] == ["fixed/one", "Owner/Board"]
    assert client.delete("/api/sources/fixed/one").status_code == 409  # from the settings
    assert client.delete("/api/sources/Owner/Board").json() == {"ok": True}
    assert client.delete("/api/sources/Owner/Board").status_code == 404 and poller.repos.names() == ["fixed/one"]

    page = atlas("v3", {"R1": "10k"})
    assert client.get("/api/status").json()["uploads"] is False
    assert client.post("/api/upload", params={"project": "lab/sensor"}, content=page).status_code == 403  # off at first
    settings.uploads = True  # BOARDATLAS_UPLOADS=1
    r = client.post("/api/upload", params={"project": "lab/sensor", "label": "v3 bench"}, content=page)
    assert r.status_code == 200 and (r.json()["kind"], r.json()["label"], r.json()["uploaded"]) == ("file", "v3 bench", True)
    assert client.post("/api/upload", params={"project": "lab/sensor"}, content=page).status_code == 409  # same file
    assert client.post("/api/upload", params={"project": "lab/sensor"}, content=b"<html></html>").status_code == 422
    assert client.post("/api/upload", params={"project": "../etc"}, content=page).status_code == 422
    detail = client.get("/api/projects/lab/sensor").json()
    assert [v["label"] for v in detail["versions"]] == ["v3 bench"] and detail["watched"] is None
    watched = client.get("/api/projects/fixed/one").json()  # watched, nothing fetched yet: there, without versions
    assert watched["versions"] == [] and watched["watched"]["fixed"] is True
    assert {"project": "fixed/one", "title": "fixed/one", "count": 0, "newest": None, "release": None, "preferred": None,
            "source": "settings", "added_by": "", "added": ""} in client.get("/api/projects").json()
    assert {p["project"]: p["source"] for p in client.get("/api/projects").json()}["lab/sensor"] == "upload"
    vid = detail["versions"][0]["id"]
    file = settings.data / client.app.state.store.get(vid).file
    assert client.delete(f"/api/versions/{vid}").json() == {"ok": True} and not file.exists()
    assert client.get("/api/projects/lab/sensor").status_code == 404
    assert scan_folder(client.app.state.store, settings) == 2  # versions from the folder are not removed here
    assert all(client.delete(f"/api/versions/{v.id}").status_code == 409 for v in client.app.state.store.versions("demo/board"))

    # a project added on the page can be deleted; one from the settings or the folder cannot
    up = client.post("/api/upload", params={"project": "lab/sensor", "label": "v4"}, content=atlas("v4", {"R1": "1k"})).json()
    kept = settings.data / client.app.state.store.get(up["id"]).file
    assert client.get("/api/projects/lab/sensor").json()["deletable"] is True
    assert client.get("/api/projects/demo/board").json()["deletable"] is False  # its versions come from the folder
    assert client.delete("/api/projects/demo/board").status_code == 409
    assert client.delete("/api/projects/fixed/one").status_code == 409  # in the settings
    assert client.delete("/api/projects/lab/sensor").json() == {"ok": True}
    assert client.get("/api/projects/lab/sensor").status_code == 404 and not kept.exists()
    assert client.delete("/api/projects/lab/sensor").status_code == 404
    assert client.get("/api/log").json()[0]["text"] == "deleted, with 1 version"


def test_logs_keep_links_and_codes_out():
    import logging
    import logging.config
    from boardatlas.server.__main__ import Redacted, quiet_logs
    config = quiet_logs()
    assert logging.getLogger("httpx").getEffectiveLevel() == logging.WARNING  # its lines carry signed download links
    logging.config.dictConfig(config)  # uvicorn's configuration, with the filter found by its name
    record = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                               ("10.0.0.9:5000", "GET", "/auth/callback?code=abc123&state=xyz", "1.1", 307), None)
    assert Redacted().filter(record)
    assert record.getMessage() == '10.0.0.9:5000 - "GET /auth/callback?code=…&state=… HTTP/1.1" 307'


def test_board_picture_of_a_page_with_3d():
    """The card picture is read from the page's pictures, also when the board in 3D follows them."""
    from boardatlas.server.web import render_png
    png = b"\x89PNG picture"
    data = {"title": "Demo board", "board": {"renders": {"F": 0}}}
    packed = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
    page = (f'<script>window.KV_DATA="{packed}";window.KV_SVGS=[];window.KV_IMGS=["{base64.b64encode(png).decode()}"];'
            'window.KV_GLB="H4sIAAAAAAAA";</script>')
    assert render_png(page, "F") == png and render_png(page, "B") is None


def picture_page(png: bytes, version: str) -> bytes:
    """An atlas with a front picture."""
    data = {"title": "Demo board", "version": version, "parts": {}, "board": {"renders": {"F": 0}}}
    packed = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
    return (f'<script>window.KV_DATA="{packed}";window.KV_SVGS=[];'
            f'window.KV_IMGS=["{base64.b64encode(png).decode()}"];</script>').encode()


def test_a_removed_version_number_is_not_given_again(settings: Settings):
    """A version removed from the top must not hand its number, and so its picture and links, to
    the next one (another board's picture showed on a card)."""
    settings.folder = None
    store = Store(settings.data)
    first = store.add("o/a", "v1", "file", "v1", "", "", "upload:a", picture_page(b"\x89PNG board A", "v1"))
    client = TestClient(create_app(settings))
    assert client.get(f"/api/render/{first.id}").content == b"\x89PNG board A"
    store.remove(first.id)
    second = store.add("o/b", "v1", "file", "v1", "", "", "upload:b", picture_page(b"\x89PNG board B", "v1"))
    assert second.id > first.id
    assert client.get(f"/api/render/{second.id}").content == b"\x89PNG board B"
    assert client.get("/").headers["cache-control"] == "no-cache"  # a server update shows at once
    card = client.get("/api/projects").json()
    pictures = [p["preferred"]["picture"] for p in card if p["preferred"]]
    assert pictures == [f"/api/render/{second.id}?v={Path(second.file).stem[:12]}"]
    assert client.get(pictures[0]).content == b"\x89PNG board B"
    builds = [store.build_add("o/b", "main", f"{i}" * 40, "", "r") for i in range(2)]
    store._db.execute("delete from builds where id = ?", (builds[1],))
    store._db.commit()
    assert store.build_add("o/b", "main", "2" * 40, "", "r") > builds[1]


def test_an_older_index_numbers_on_from_its_highest(tmp_path: Path):
    """An index from before: renumbering goes on from the highest number its log, builds and
    cached files have seen, and links into another project are dropped."""
    import sqlite3
    db = sqlite3.connect(tmp_path / "index.db")
    from boardatlas.server import store as store_module
    db.executescript(store_module.SCHEMA.replace(" autoincrement", ""))  # as earlier servers made it
    page = atlas("v1", {"R1": "1k"})
    (tmp_path / "atlases").mkdir()
    (tmp_path / "atlases" / "b.html").write_bytes(page)
    db.execute("insert into versions (id, project, label, kind, ref, created, source, file, size)"
               " values (5, 'o/b', 'v1', 'file', 'v1', '2026-01-01T00:00:00Z', 'upload:b', 'atlases/b.html', 1)")
    db.execute("insert into events (at, kind, project, text, versions) values ('t', 'made', 'o/a', 'made A', '5')")
    db.execute("insert into events (at, kind, project, text, versions) values ('t', 'made', 'o/b', 'made B', '5')")
    db.execute("insert into events (at, kind, project, text, build) values ('t', 'made', 'o/b', 'built B', 3)")
    db.execute("insert into builds (id, repo, branch, sha, created, recipe, status, queued, version)"
               " values (3, 'o/a', 'main', 'a', 't', 'r', 'removed', 't', 5)")
    db.commit()
    db.close()
    (tmp_path / "renders").mkdir()
    (tmp_path / "renders" / "9.png").write_bytes(b"old picture")
    (tmp_path / "builds").mkdir()
    (tmp_path / "builds" / "7.log").write_text("log")
    store = Store(tmp_path)
    assert store.versions("o/b")[0].id == 5
    assert store.add("o/c", "v1", "file", "v1", "", "", "upload:c", atlas("v1", {"R2": "1k"})).id == 10
    assert store.build_add("o/c", "main", "c" * 40, "", "r") == 8
    texts = {r[0]: (r[1], r[2]) for r in store._db.execute("select text, versions, build from events")}
    assert texts == {"made A": ("", None), "made B": ("5", None), "built B": ("", None)}  # build 3 was o/a's
    assert store._db.execute("select version from builds where id = 3").fetchone()[0] is None
    Store(tmp_path)  # opening it again changes nothing
    assert store.add("o/d", "v1", "file", "v1", "", "", "upload:d", atlas("v1", {"R3": "1k"})).id == 11


def test_releases_renamed_or_gone_on_github(tmp_path: Path):
    """A release renamed on GitHub is renamed here; one deleted, or whose viewer file was
    replaced, leaves no version behind (a renamed tag showed under its old name)."""
    releases = [{"tag_name": "v1", "draft": False, "assets": [{"id": 7, "name": "b_v1_viewer.html", "updated_at": "t1"}]},
                {"tag_name": "v2", "draft": False, "assets": [{"id": 9, "name": "b_v2_viewer.html", "updated_at": "t1"}]}]

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/repos/o/r/releases":
            return httpx.Response(200, json=releases if request.url.params.get("page", "1") == "1" else [])
        if path.startswith("/repos/o/r/releases/assets/"):
            return httpx.Response(200, content=atlas(path[-1], {"R1": "1k", "R" + path[-1]: "2k"}))
        if path.startswith("/repos/o/r/commits/"):
            return httpx.Response(200, json={"sha": ("e" if path.endswith("v2") else "f") * 40, "commit": {"committer": {"date": "2026-01-01T00:00:00Z"}}})
        return httpx.Response(404)

    s = Settings()
    s.repos, s.github_token, s.github_api = ["o/r"], "t0ken", "https://api.example"
    store = Store(tmp_path)
    gh = GitHub(s, transport=httpx.MockTransport(handler))
    assert gh.releases(store, "o/r") == 2
    releases[0]["tag_name"] = "old-v1"  # renamed, its file untouched
    releases[1]["assets"][0]["updated_at"] = "t2"  # its file replaced
    assert gh.releases(store, "o/r") == 1
    assert sorted((v.label, v.ref) for v in store.versions("o/r")) == [("old-v1", "old-v1"), ("v2", "v2")]
    assert [v.sha for v in store.versions("o/r") if v.label == "old-v1"] == ["f" * 40]  # its tag's commit
    del releases[0]  # deleted
    assert gh.releases(store, "o/r") == 0
    assert [v.label for v in store.versions("o/r")] == ["v2"]
    assert len(list((tmp_path / "atlases").rglob("*.html"))) == 1
    log = [r[0] for r in store._db.execute("select text from events where kind = 'synced' order by id")]
    assert log == ["1 release renamed: v1 → old-v1", "1 release gone: old-v1"]


def test_several_tags_on_one_commit_are_one_version(tmp_path: Path):
    """A commit with several tags is one version that goes by all of them, whether only one of
    the tags has a release or each has its own."""
    commit = {"v1": "1" * 40, "v2": "2" * 40, "final": "2" * 40, "loose": "3" * 40}
    releases = [{"tag_name": "v1", "published_at": "2026-01-01T00:00:00Z", "assets": [{"id": 1, "name": "b_viewer.html", "updated_at": "t"}]},
                {"tag_name": "v2", "published_at": "2026-01-02T00:00:00Z", "assets": [{"id": 2, "name": "b_viewer.html", "updated_at": "t"}]}]

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if path == "/repos/o/r/releases":
            return httpx.Response(200, json=releases)
        if path.startswith("/repos/o/r/releases/assets/"):
            return httpx.Response(200, content=atlas(path[-1], {"R1": "1k", "R" + path[-1]: "2k"}))
        if path == "/repos/o/r/tags":
            return httpx.Response(200, json=[{"name": n, "commit": {"sha": c}} for n, c in commit.items()])
        if path.startswith("/repos/o/r/commits/") and path.rsplit("/", 1)[1] in commit:
            return httpx.Response(200, json={"sha": commit[path.rsplit("/", 1)[1]], "commit": {"committer": {"date": "2026-01-01T00:00:00Z"}}})
        return httpx.Response(200, json={"artifacts": []}) if path.endswith("/artifacts") else httpx.Response(404)

    s = Settings()
    s.data, s.repos, s.no_auth, s.github_token, s.github_api = tmp_path, ["o/r"], True, "t0ken", "https://api.example"
    client = TestClient(create_app(s, poll=False))
    store: Store = client.app.state.store
    poller = Poller(store, s)
    poller.gh = GitHub(s, transport=httpx.MockTransport(handler))

    def listed() -> list[tuple[str, list[str]]]:
        return [(v["label"], v["tags"]) for v in client.get("/api/projects/o/r").json()["versions"]]

    poller.poll_once()
    assert listed() == [("v2", ["final"]), ("v1", [])]  # "final" has no release of its own
    v2 = client.get("/p/o/r/v/v2").text
    assert '"label": "v2"' in v2 and client.get("/p/o/r/v/final").text == v2  # a link by either name
    assert client.get("/p/o/r/v/loose").status_code == 404  # a tag without an atlas is no version
    assert Systems(store).version_of({"project": "o/r", "version": "final"}).label == "v2"

    releases.insert(0, {"tag_name": "final", "published_at": "2026-01-03T00:00:00Z",  # now it has one, later than v2's
                        "assets": [{"id": 3, "name": "b_viewer.html", "updated_at": "t"}]})
    poller.poll_once()
    assert listed() == [("v2", ["final"]), ("v1", [])] and len(store.versions("o/r", every=True)) == 3
    assert client.get("/api/projects").json()[0]["count"] == 2
    assert client.get("/p/o/r/latest").text == v2

    releases.pop()  # v2's release deleted, its tag kept: the other tag's release stands for the commit
    poller.poll_once()
    assert listed() == [("final", ["v2"]), ("v1", [])]
    del commit["v2"]  # and the tag too
    poller.poll_once()
    assert listed() == [("final", []), ("v1", [])]


def test_an_older_index_gets_the_tags(tmp_path: Path):
    store = Store(tmp_path)
    store.add("o/r", "v1", "release", "v1", "a" * 40, "2026-01-01T00:00:00Z", "asset:1:a", atlas("v1", {"R1": "1k"}))
    store._db.close()
    db = sqlite3.connect(tmp_path / "index.db")
    db.execute("alter table versions drop column tags")
    db.commit()
    db.close()
    store = Store(tmp_path)
    assert [(v.label, v.tags) for v in store.versions("o/r")] == [("v1", [])]
    store.set_tags("o/r", {"a" * 40: ["v1", "final"]})
    assert [(v.label, v.tags) for v in store.versions("o/r")] == [("v1", ["final"])]
