"""Atlases the server builds itself, with GitHub mocked and a stand-in for boardatlas (no KiCad
needed): pip install -e ".[test]" && pytest"""
from __future__ import annotations

import io
import json
import shutil
import sys
import tarfile
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from boardatlas.server.builds import clean_recipe
from boardatlas.server.config import Settings
from boardatlas.server.sources import GitHub
from boardatlas.server.web import create_app

# writes a small atlas where boardatlas would write the real one
STAND_IN = '''import base64, gzip, json, sys
a = sys.argv[1:]
data = {"title": a[a.index("--title") + 1], "version": a[a.index("--version-label") + 1], "made from": a[0],
        "parts": {}, "board": {"nets": [], "footprints": []}}
packed = base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
open(a[a.index("-o") + 1], "w").write('<html><script>window.KV_DATA="' + packed + '";</script></html>')
'''

# an Altium design's conversion, the repository's own: writes a KiCad project into $OUT
CONVERT = '''import os, pathlib
out = pathlib.Path(os.environ["OUT"]) / "converted"
out.mkdir()
(out / "board.kicad_pro").write_text("{}")
(out / "board.kicad_pcb").write_text("(kicad_pcb)")
print("converted", os.environ["DESIGN"])
'''


def tarball(files: dict[str, str]) -> bytes:
    """Like GitHub's source download: everything in one top folder."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as t:
        for name, text in files.items():
            data = text.encode()
            info = tarfile.TarInfo(f"o-b-0123abc/{name}")
            info.size = len(data)
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class FakeGitHub:
    """The few GitHub API answers builds need, for the repository o/b."""

    def __init__(self):
        self.head = "a" * 40
        self.changed = ["hw/board.kicad_pcb"]
        self.fail_releases = False
        self.files = {"hw/board.kicad_pro": "{}", "hw/board.kicad_pcb": "(kicad_pcb)", "alt/Board.PrjPcb": "[Design]",
                      "tools/convert.py": CONVERT, "README.md": "hi"}

    def __call__(self, r: httpx.Request) -> httpx.Response:
        path = r.url.path
        if path == "/repos/o/b":
            return httpx.Response(200, json={"full_name": "o/b"})
        older = {"c" * 40: "2026-01-15T09:00:00Z"}  # an older commit on main, also tagged v1
        if path in ("/repos/o/b/commits/main", f"/repos/o/b/commits/{self.head}"):
            return httpx.Response(200, json={"sha": self.head, "commit": {"committer": {"date": "2026-02-01T10:00:00Z"}}})
        if path in ("/repos/o/b/commits/v1", "/repos/o/b/commits/" + "c" * 40):
            return httpx.Response(200, json={"sha": "c" * 40, "commit": {"committer": {"date": older["c" * 40]}}})
        if path == "/repos/o/b/commits":
            listed = [(self.head, "2026-02-01T10:00:00Z", "Route the sensor data"), ("c" * 40, older["c" * 40], "First board\n\nwith details")]
            page = int(r.url.params.get("page", "1"))
            return httpx.Response(200, json=[] if page > 1 else [
                {"sha": s, "commit": {"committer": {"date": d}, "message": m, "author": {"name": "A. Designer"}}} for s, d, m in listed])
        if path.startswith("/repos/o/b/compare/"):
            return httpx.Response(200, json={"files": [{"filename": f} for f in self.changed]})
        if path.startswith("/repos/o/b/tarball/"):
            return httpx.Response(200, content=tarball(self.files))
        if path == "/repos/o/b/git/trees/main":
            return httpx.Response(200, json={"tree": [{"path": p, "type": "blob"} for p in self.files]})
        if path in ("/repos/o/b/releases", "/repos/o/b/actions/artifacts") and self.fail_releases:
            return httpx.Response(500, json={"message": "Server Error"})  # two troubles in one pass: one entry
        if path.endswith("/releases") and path.startswith("/repos/o/"):
            return httpx.Response(200, json=[])
        if path.endswith("/actions/artifacts") and path.startswith("/repos/o/"):
            return httpx.Response(200, json={"total_count": 0, "artifacts": []})
        if path == "/orgs/o/repos":  # the organisation: b watched, c with a KiCad project, empty with nothing
            return httpx.Response(200, json=[{"full_name": f"o/{n}", "default_branch": "main"} for n in ("b", "c", "empty")])
        if path == "/repos/o/c/git/trees/main":
            return httpx.Response(200, json={"tree": [{"path": "pcb/camera.kicad_pro", "type": "blob"}]})
        return httpx.Response(404, json={})


@pytest.fixture
def server(tmp_path: Path):
    s = Settings()
    s.data, s.repos, s.no_auth, s.github_token, s.folder = tmp_path / "data", ["o/b"], True, "test-token", None  # made up
    client = TestClient(create_app(s, poll=False))
    poller = client.app.state.poller
    fake = FakeGitHub()
    poller.gh = GitHub(s, transport=httpx.MockTransport(fake))
    (tmp_path / "stand_in.py").write_text(STAND_IN)
    poller.builder.atlas = [sys.executable, str(tmp_path / "stand_in.py")]
    poller.builder.kicad = "kicad-cli"  # pretend: the stand-in needs none
    return client, poller, fake


def run_queued(poller) -> list[dict]:
    done = []
    while (b := poller.store.build_next()) is not None:
        poller.builder.run(b)
        done.append(poller.store.build_get(b["id"]))
    return done


def test_settings_are_checked():
    assert clean_recipe({"on": True, "design": "hw/a.kicad_pro", "branches": "main, dev"})["branches"] == ["main", "dev"]
    for bad in ({"on": True}, {"on": True, "design": "alt/a.PrjPcb"}, {"design": "../x.kicad_pro"},
                {"design": "hw/a.txt"}, {"branches": ["no spaces"]}, "not an object"):
        with pytest.raises(ValueError):
            clean_recipe(bad)


def test_builds_new_commits_once(server):
    client, poller, fake = server
    r = client.get("/api/repos/o/b/build").json()
    assert r["why_not"] == "" and r["recipe"]["on"] is False and r["builds"] == []
    assert client.get("/api/repos/o/b/designs").json() == ["alt/Board.PrjPcb", "hw/board.kicad_pro"]
    assert client.put("/api/repos/o/b/build", json={"on": True}).status_code == 422  # which design?
    r = client.put("/api/repos/o/b/build", json={"on": True, "design": "hw/board.kicad_pro", "title": "Demo"})
    assert r.status_code == 200 and r.json()["recipe"]["design"] == "hw/board.kicad_pro"

    poller.poll_once()  # finds the newest commit on main and queues it
    assert poller.last["errors"] == [] and [b["status"] for b in poller.store.builds("o/b")] == ["queued"]
    [b] = run_queued(poller)
    assert b["status"] == "done", b["note"]
    v = poller.store.get(b["version"])
    assert (v.project, v.label, v.kind, v.ref, v.sha, v.title, v.created) == \
        ("o/b", "main · aaaaaaa", "commit", "main", "a" * 40, "Demo", "2026-02-01T10:00:00Z")
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert "Fetching the files" in log and "Making the atlas of board.kicad_pro" in log and "Done." in log
    assert not [p for p in poller.builder.dir.iterdir() if p.is_dir()]  # its folder is gone

    poller.poll_once()
    assert run_queued(poller) == []  # built already

    fake.head, fake.changed = "b" * 40, ["README.md"]  # a commit that leaves the design alone
    poller.poll_once()
    assert poller.store.builds("o/b")[0]["status"] == "skipped" and "hw/" in poller.store.builds("o/b")[0]["note"]
    r = client.post("/api/repos/o/b/build", json={})  # built anyway, on request
    assert r.status_code == 200 and r.json()["status"] == "queued"
    assert run_queued(poller)[0]["status"] == "done"
    def shown() -> str:
        return next(x for x in client.get("/api/projects").json() if x["project"] == "o/b")["preferred"]["label"]
    assert shown() == "main · bbbbbbb"  # only builds: the newest build
    page = open(poller.store.dir / poller.store.versions("o/b")[0].file, "rb").read()
    up = client.post("/api/upload", params={"project": "o/b", "label": "rev B"}, content=page.replace(b"<html>", b"<html> "))
    assert up.status_code == 200 and shown() == "rev B"  # a labelled version comes first, though older than a build
    client.delete(f"/api/versions/{up.json()['id']}")
    versions = client.get("/api/projects/o/b").json()["versions"]
    assert [x["label"] for x in versions] == ["main · bbbbbbb", "main · aaaaaaa"] and all(x["built"] and x["removable"] for x in versions)

    # removing: a built version from the list of versions, a build with its version from the builds
    assert client.delete(f"/api/versions/{versions[0]['id']}").json() == {"ok": True}
    assert client.get("/api/repos/o/b/build").json()["builds"][0]["note"] == "Its version was removed"
    first = [b for b in poller.store.builds("o/b") if b["sha"] == "a" * 40 and b["status"] == "done"][0]
    assert client.delete(f"/api/builds/{first['id']}").json() == {"ok": True}
    assert client.get("/api/projects/o/b").json()["versions"] == []
    assert first["id"] not in [b["id"] for b in client.get("/api/repos/o/b/build").json()["builds"]]
    fake.head = "a" * 40
    poller.poll_once()
    assert run_queued(poller) == []  # removed builds are not built again by themselves


def test_every_commit_listed_and_generated_on_request(server):
    client, poller, fake = server
    store = poller.store
    page = '<html><script>window.KV_DATA="' + __import__("base64").b64encode(__import__("gzip").compress(
        json.dumps({"title": "T", "version": "v1", "parts": {}, "board": {"nets": [], "footprints": []}}).encode())).decode() + '";</script></html>'
    store.add("o/b", "v1", "release", "v1", "", "2026-01-16T00:00:00Z", "rel-v1", page.encode())  # fetched before commits were noted

    listing = client.get("/api/repos/o/b/commits").json()
    assert [(c["sha"][:1], c["title"], c["author"]) for c in listing["commits"]] == \
        [("a", "Route the sensor data", "A. Designer"), ("c", "First board", "A. Designer")]
    newest, older = listing["commits"]
    assert newest["versions"] == [] and newest["build"] is None  # listed, not built
    assert [v["label"] for v in older["versions"]] == ["v1"]  # the release, placed on its tag's commit
    assert store.versions("o/b")[0].sha == "c" * 40  # and remembered

    assert client.post("/api/repos/o/b/build", json={"sha": "a" * 40}).status_code == 409  # not set up yet
    client.put("/api/repos/o/b/build", json={"design": "hw/board.kicad_pro"})  # set up, not switched on
    poller.poll_once()
    assert store.build_next() is None  # nothing built by itself
    first = client.post("/api/repos/o/b/build", json={"branch": "main", "sha": "a" * 40}).json()
    again = client.post("/api/repos/o/b/build", json={"branch": "main", "sha": "a" * 40}).json()
    assert first["id"] == again["id"] and first["status"] == "queued"  # one build per commit at a time
    assert client.get("/api/repos/o/b/commits").json()["commits"][0]["build"]["status"] == "queued"
    assert run_queued(poller)[0]["status"] == "done"
    made = client.get("/api/repos/o/b/commits").json()["commits"][0]["versions"]
    assert [v["label"] for v in made] == ["main · aaaaaaa"]
    assert client.post("/api/repos/o/b/build", json={"sha": "not a sha"}).status_code == 422
    assert client.get("/api/repos/o/b/commits", params={"page": 2}).json()["commits"] == []


def test_failures_are_kept_and_shown(server):
    client, poller, fake = server
    client.put("/api/repos/o/b/build", json={"on": True, "design": "hw/gone.kicad_pro"})
    poller.poll_once()
    [b] = run_queued(poller)
    assert b["status"] == "failed" and "not in this commit" in b["note"]
    poller.poll_once()
    assert run_queued(poller) == []  # not tried again by itself

    poller.builder.kicad = None
    assert "KiCad" in client.get("/api/repos/o/b/build").json()["why_not"]
    assert client.post("/api/repos/o/b/build", json={}).status_code == 409
    assert client.get("/api/repos/nobody/else/build").status_code == 404


@pytest.mark.skipif(shutil.which("bash") is None, reason="the conversion command runs in bash")
def test_altium_design_is_converted_first(server):
    client, poller, fake = server
    python = sys.executable.replace("\\", "/")
    r = client.put("/api/repos/o/b/build", json={"on": True, "design": "alt/Board.PrjPcb",
                                                  "convert": f'"{python}" tools/convert.py', "render": False})
    assert r.status_code == 200
    poller.poll_once()
    [b] = run_queued(poller)
    assert b["status"] == "done", client.get(f"/api/builds/{b['id']}/log").text
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert "converted" in log and "Board.PrjPcb" in log and "--no-render" in log
    from boardatlas.compare import page_data
    data = page_data(poller.store.page(poller.store.get(b["version"])))
    assert data["made from"].replace("\\", "/").endswith("converted/board.kicad_pro")
    assert json.loads(Path(poller.store.dir / "builds.json").read_text())["o/b"]["render"] is False


def test_the_pull_log(server):
    client, poller, fake = server
    poller.poll_once()
    poller.poll_once()
    log = client.get("/api/log").json()
    assert [(e["kind"], e["count"]) for e in log] == [("quiet", 2)]  # two checks, folded
    assert log[0]["text"] == "1 repository" and log[0]["until"] >= log[0]["at"]  # what was checked

    fake.fail_releases = True
    poller.poll_once()
    poller.poll_once()  # the same trouble again: logged once
    fake.fail_releases = False
    poller.poll_once()
    kinds = [(e["kind"], e["project"], e["text"][:40]) for e in client.get("/api/log").json()]
    assert kinds[0] == ("quiet", "", "1 repository")
    assert kinds[1] == ("trouble", "o/b", "readable again")
    assert kinds[2][:2] == ("trouble", "o/b") and "500" in kinds[2][2] and len(kinds) == 4

    client.put("/api/repos/o/b/build", json={"design": "hw/board.kicad_pro"})
    client.post("/api/repos/o/b/build", json={})
    run_queued(poller)
    made = client.get("/api/log").json()[0]
    assert made["kind"] == "made" and made["project"] == "o/b" and "generated here in" in made["text"]
    assert [v["label"] for v in made["versions"]] == ["main · aaaaaaa"] and made["build"]
    assert client.get("/api/status").json()["new_24h"] == 1
    older = client.get("/api/log", params={"before": made["id"], "limit": 2}).json()
    assert [e["id"] for e in older] and all(e["id"] < made["id"] for e in older)


def test_explore_the_organisation(server):
    client, poller, fake = server
    explorer = poller.explorer
    assert explorer.org() == "o"  # no BOARDATLAS_ORG: the watched repository's owner
    explorer.look()
    st = client.get("/api/explore").json()
    assert [(r["repo"], r["watched"], r["kicad"], r["altium"]) for r in st["repos"]] == [("o/b", True, 1, 1), ("o/c", False, 1, 0)]
    assert st["looked"] == 3 and st["hidden"] == 1 and st["unwatched"] == ["o/c"] and st["daily"] is True
    assert explorer.due() is False  # looked just now
    st = client.put("/api/explore", json={"dismiss": ["o/c"], "daily": False}).json()
    assert st["unwatched"] == [] and st["daily"] is False and explorer.due() is False
    assert client.post("/api/explore").status_code == 200
