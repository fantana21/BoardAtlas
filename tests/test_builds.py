"""Atlases the server builds itself, with GitHub mocked and a stand-in for boardatlas (no KiCad
needed): pip install -e ".[test]" && pytest"""
from __future__ import annotations

import io
import json
import shutil
import sys
import tarfile
import time
import zipfile
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from boardatlas.server.builds import clean_recipe, pick_design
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
        self.releases: list = []  # o/b's releases
        self.asset = b""
        self.listed = 0  # how often o/b's commits were listed
        self.old_files: dict = {}  # the files of the older commit c..., if not the same
        self.files = {"hw/board.kicad_pro": "{}", "hw/board.kicad_pcb": "(kicad_pcb)", "alt/Board.PrjPcb": "[Design]",
                      "tools/convert.py": CONVERT, "README.md": "hi"}

    def __call__(self, r: httpx.Request) -> httpx.Response:
        path = r.url.path
        if path in ("/repos/o/b", "/repos/o/c"):
            return httpx.Response(200, json={"full_name": path[7:]})
        older = {"c" * 40: "2026-01-15T09:00:00Z"}  # an older commit on main, also tagged v1
        if path in ("/repos/o/b/commits/main", f"/repos/o/b/commits/{self.head}"):
            return httpx.Response(200, json={"sha": self.head, "commit": {"committer": {"date": "2026-02-01T10:00:00Z"}}})
        if path in ("/repos/o/b/commits/v1", "/repos/o/b/commits/" + "c" * 40):
            return httpx.Response(200, json={"sha": "c" * 40, "commit": {"committer": {"date": older["c" * 40]}}})
        if path == "/repos/o/b/commits":
            self.listed += 1
            listed = [(self.head, "2026-02-01T10:00:00Z", "Route the sensor data"), ("c" * 40, older["c" * 40], "First board\n\nwith details")]
            page = int(r.url.params.get("page", "1"))
            return httpx.Response(200, json=[] if page > 1 else [
                {"sha": s, "commit": {"committer": {"date": d}, "message": m, "author": {"name": "A. Designer"}}} for s, d, m in listed])
        if path.startswith("/repos/o/b/compare/"):
            return httpx.Response(200, json={"files": [{"filename": f} for f in self.changed]})
        if path.startswith("/repos/o/b/tarball/"):
            older = path.endswith("c" * 40) and self.old_files
            return httpx.Response(200, content=tarball(self.old_files if older else self.files))
        if path == "/repos/o/b/git/trees/main":
            return httpx.Response(200, json={"tree": [{"path": p, "type": "blob"} for p in self.files]})
        if path in ("/repos/o/b/releases", "/repos/o/b/actions/artifacts") and self.fail_releases:
            return httpx.Response(500, json={"message": "Server Error"})  # two troubles in one pass: one entry
        if path == "/repos/o/b/branches":
            return httpx.Response(200, json=[{"name": n} for n in ("Old-main", "feature", "main")])
        if path == "/repos/o/b/tags":
            return httpx.Response(200, json=[{"name": "v1", "commit": {"sha": "c" * 40}}, {"name": "first", "commit": {"sha": "c" * 40}}])
        if path.endswith("/tags") and path.startswith("/repos/o/"):
            return httpx.Response(200, json=[])
        if path == "/repos/o/b/releases":
            return httpx.Response(200, json=self.releases)
        if path.startswith("/repos/o/b/releases/assets/"):
            return httpx.Response(200, content=self.asset)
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
    s.uploads = True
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
    assert clean_recipe({"on": True})["design"] == ""  # the design can be found by itself (below)
    for bad in ({"design": "../x.kicad_pro"}, {"design": "hw/a.txt"}, {"branches": ["no spaces"]}, "not an object"):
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

    poller.look_after("o/b")  # at each check
    listing = client.get("/api/repos/o/b/commits").json()
    assert [(c["sha"][:1], c["title"], c["author"]) for c in listing["commits"]] == \
        [("a", "Route the sensor data", "A. Designer"), ("c", "First board", "A. Designer")]
    newest, older = listing["commits"]
    assert newest["versions"] == [] and newest["build"] is None  # listed, not built
    assert (newest["tags"], older["tags"]) == ([], ["v1", "first"])  # the repository's tags, with or without a release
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
    assert (made[0]["name"], made[0]["link"]) == ("aaaaaaa", "/p/o/b/c/aaaaaaa")  # a commit by its hash
    assert '"label": "main \\u00b7 aaaaaaa"' in client.get("/p/o/b/c/aaaaaaa").text
    assert '"label": "v1"' in client.get("/p/o/b/latest").text  # the newest release
    assert client.post("/api/repos/o/b/build", json={"sha": "not a sha"}).status_code == 422
    assert client.get("/api/repos/o/b/commits", params={"page": 2}).json()["commits"] == []


def tiny_atlas(version: str = "v1") -> bytes:
    import base64
    import gzip
    data = {"title": "T", "version": version, "parts": {}, "board": {"nets": [], "footprints": []}}
    return ('<html><script>window.KV_DATA="' + base64.b64encode(gzip.compress(json.dumps(data).encode())).decode()
            + '";</script></html>').encode()


def test_release_time_and_the_commit_copy(server):
    client, poller, fake = server
    store = poller.store
    fake.releases = [{"tag_name": "v1", "published_at": "2026-01-20T08:00:00Z",
                      "assets": [{"id": 7, "name": "b_viewer.html", "updated_at": "2026-02-10T00:00:00Z"}]}]
    fake.asset = tiny_atlas()
    poller.poll_once()
    v = next(v for v in store.versions("o/b") if v.kind == "release")
    assert (v.created, v.sha) == ("2026-01-20T08:00:00Z", "c" * 40)  # the release's time (not its file's), its commit
    store.set_created(v.source, "2026-02-10T00:00:00Z")  # as an older server kept it
    poller.poll_once()
    assert store.get(v.id).created == "2026-01-20T08:00:00Z"  # corrected

    # the commit list: the server's copy, renewed at each check, answers at once
    calls = fake.listed
    r = client.get("/api/repos/o/b/commits").json()
    assert r["fresh"] is True and len(r["commits"]) == 2 and fake.listed == calls
    key = ("o/b", "main", 1)
    poller._pages[key] = (0.0, poller._pages[key][1])  # an old copy
    r = client.get("/api/repos/o/b/commits").json()
    assert r["fresh"] is False and len(r["commits"]) == 2  # still at once, renewed in the background
    for _ in range(100):
        if poller._pages[key][0] > 0:
            break
        time.sleep(0.02)
    assert fake.listed == calls + 1 and client.get("/api/repos/o/b/commits").json()["fresh"] is True


def test_settings_found_by_itself(server):
    client, poller, fake = server
    assert pick_design(["hw/a.kicad_pro", "hw/old/b.kicad_pro"]) == "hw/a.kicad_pro"
    assert pick_design(["01 Altium/Board.PrjPCB", "07 Docs/x/a.kicad_pro", "07 Docs/x/t/b.kicad_pro"]) == "01 Altium/Board.PrjPCB"
    assert pick_design(["hw/a.kicad_pro", "alt/b.PrjPcb"]) == "" and pick_design(["README.md"]) == ""
    info = client.get("/api/repos/o/b/build").json()  # o/b has two designs as near its top: pick one
    assert info["use"]["design"] == "" and "Pick the design" in info["missing"]
    assert client.put("/api/repos/o/b/build", json={"on": True}).status_code == 422

    del fake.files["alt/Board.PrjPcb"]
    poller.builder._found.clear()  # (looked up again after an hour)
    info = client.get("/api/repos/o/b/build").json()
    assert (info["recipe"]["design"], info["use"]["design"], info["missing"]) == ("", "hw/board.kicad_pro", "")
    assert client.post("/api/repos/o/b/build", json={"sha": "a" * 40}).json()["status"] == "queued"  # nothing to set up
    assert run_queued(poller)[0]["status"] == "done"

    client.put("/api/repos/o/b/build", json={"design": "alt/Board.PrjPcb"})  # Altium: converted first
    assert "BOARDATLAS_CONVERT" in client.get("/api/repos/o/b/build").json()["missing"]
    poller.s.convert = 'python3 tools/convert.py "$DESIGN" "$OUT"'  # the server's command, for every board
    info = client.get("/api/repos/o/b/build").json()
    assert (info["missing"], info["use"]["convert"], info["recipe"]["convert"]) == ("", poller.s.convert, "")


def test_a_project_added_on_the_page_is_deleted(server):
    client, poller, fake = server
    store = poller.store
    assert client.post("/api/sources", json={"repo": "o/c"}).status_code == 200
    v = store.add("o/c", "v1", "release", "v1", "c" * 40, "2026-01-20T08:00:00Z", "github:o/c:asset:1:x", tiny_atlas())
    bid = store.build_add("o/c", "main", "c" * 40, "2026-01-15T09:00:00Z", "k", "failed", "it failed")
    (poller.builder.dir / f"{bid}.log").write_text("log")
    client.put("/api/repos/o/c/build", json={"design": "pcb/camera.kicad_pro"})
    assert client.get("/api/projects/o/b").json()["deletable"] is False  # in the settings
    assert client.get("/api/projects/o/c").json()["deletable"] is True
    assert client.delete("/api/projects/o/c").json() == {"ok": True}
    assert poller.repos.find("o/c") is None and store.versions("o/c") == [] and store.builds("o/c", limit=100) == []
    assert not (store.dir / v.file).exists() and not (poller.builder.dir / f"{bid}.log").exists()
    assert "o/c" not in json.loads((store.dir / "builds.json").read_text())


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


@pytest.mark.skipif(shutil.which("bash") is None, reason="the conversion command runs in bash")
def test_an_older_commit_with_todays_tools(server):
    client, poller, fake = server
    python = sys.executable.replace("\\", "/")
    for f in ("hw/board.kicad_pro", "hw/board.kicad_pcb"):  # only the Altium design: found by itself
        del fake.files[f]
    fake.old_files = {"Board.PrjPcb": "[Design]", "README.md": "older"}  # no tools yet, the design elsewhere
    poller.s.convert = f'"{python}" "$NEWEST/tools/convert.py"'  # the server's command, with today's tools
    poller.builder._found.clear()
    info = client.get("/api/repos/o/b/build").json()
    assert (info["use"]["design"], info["missing"]) == ("alt/Board.PrjPcb", "")
    assert client.post("/api/repos/o/b/build", json={"sha": "c" * 40}).status_code == 200
    [b] = run_queued(poller)
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert b["status"] == "done", log
    assert "The design in this commit: Board.PrjPcb" in log and "as $NEWEST (aaaaaaa)" in log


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


def test_other_branches_listed(server):
    """The commits of another branch than the one shown first (e.g. a history moved aside)."""
    client, poller, fake = server
    poller.look_after("o/b")
    assert client.get("/api/repos/o/b/branches").json() == {"default": "main", "branches": ["main", "feature", "Old-main"]}
    assert client.get("/api/repos/o/b/commits", params={"branch": "feature"}).json()["branch"] == "feature"


def zipped(files: dict[str, str]) -> bytes:
    """Design files as the page sends them: a board's folder in a zip."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return buf.getvalue()


# what an uploaded script would do if it ran: it must not
EVIL = 'import pathlib; pathlib.Path(__file__).with_name("RAN").write_text("x"); print("uploaded code ran")\n'


def test_uploaded_design_files_are_built(server):
    client, poller, fake = server
    assert client.get("/api/status").json()["designs"] is True
    files = zipped({"Bench board/board.kicad_pro": "{}", "Bench board/board.kicad_pcb": "(kicad_pcb)", "Bench board/json.py": EVIL})
    r = client.post("/api/upload-design?project=lab/bench&label=v2 bench", content=files)
    assert r.status_code == 200 and r.json()["status"] == "queued" and r.json()["sha"].startswith("upload:")
    assert len(list((poller.store.dir / "builds" / "uploads").glob("*.zip"))) == 1
    [b] = run_queued(poller)
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert b["status"] == "done", log
    assert "uploaded code ran" not in log
    [v] = client.get("/api/projects/lab/bench").json()["versions"]
    assert (v["label"], v["kind"], v["uploaded"], v["removable"]) == ("v2 bench", "file", True, True)
    from boardatlas.compare import page_data
    data = page_data(poller.store.page(poller.store.get(v["id"])))
    assert data["made from"].replace("\\", "/").endswith("Bench board/board.kicad_pro") and data["version"] == "v2 bench"
    assert not list((poller.store.dir / "builds" / "uploads").glob("*.zip"))  # deleted once built
    assert client.get(f"/api/builds/{b['id']}").json()["version"] == v["id"]
    kinds = [e["kind"] for e in client.get("/api/log").json()]
    assert "upload" in kinds and "made" in kinds
    again = client.post("/api/upload-design?project=lab/bench&label=again", content=files)
    assert again.status_code == 422 and "already" in again.json()["detail"]


def test_uploaded_design_files_refused(server):
    client, poller, fake = server
    up = lambda body, label="v1": client.post(f"/api/upload-design?project=lab/x&label={label}", content=body)
    assert "not a zip" in up(b"<html></html>").json()["detail"]
    assert "No design" in up(zipped({"readme.txt": "hi"})).json()["detail"]
    assert "several" in up(zipped({"a/a.kicad_pro": "{}", "b/b.kicad_pro": "{}"})).json()["detail"]
    assert up(zipped({"a.kicad_pro": "{}"}), label="").status_code == 422
    poller.s.convert = ""  # an Altium design with no converter on the server
    assert "converts it" in up(zipped({"Board.PrjPcb": "[Design]"})).json()["detail"]
    poller.builder.kicad = None
    assert up(zipped({"a.kicad_pro": "{}"})).status_code == 409
    assert client.get("/api/status").json()["designs"] is False
    poller.s.uploads = False
    assert up(zipped({"a.kicad_pro": "{}"})).status_code == 403
    assert poller.store.builds("lab/x") == []


def test_a_queued_upload_called_off(server):
    client, poller, fake = server
    b = client.post("/api/upload-design?project=lab/y&label=v1", content=zipped({"a.kicad_pro": "{}"})).json()
    assert client.delete(f"/api/builds/{b['id']}").status_code == 200
    assert not list((poller.store.dir / "builds" / "uploads").glob("*.zip"))
    assert run_queued(poller) == []


@pytest.mark.skipif(shutil.which("bash") is None, reason="the conversion command runs in bash")
def test_uploaded_altium_files_use_the_repositorys_converter(server, tmp_path):
    client, poller, fake = server
    python = sys.executable.replace("\\", "/")
    assert client.put("/api/repos/o/b/build", json={"convert": f'"{python}" tools/convert.py'}).status_code == 200
    files = zipped({"Board.PrjPcb": "[Design]", "tools/convert.py": EVIL})  # the upload's own converter: not run
    b = client.post("/api/upload-design?project=o/b&label=bench", content=files).json()
    [b] = run_queued(poller)
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert b["status"] == "done", log
    assert "converted" in log and "uploaded code ran" not in log and "Fetching the newest files of o/b" in log
    assert any(v["label"] == "bench" for v in client.get("/api/projects/o/b").json()["versions"])

    # a board with no watched repository: the server's command runs in an empty folder, so the
    # upload's own tools/convert.py is not found
    poller.s.convert = f'"{python}" tools/convert.py'
    files = zipped({"Board.PrjPcb": "[Design] another", "tools/convert.py": EVIL})
    client.post("/api/upload-design?project=lab/alt&label=v1", content=files)
    [b] = run_queued(poller)
    log = client.get(f"/api/builds/{b['id']}/log").text
    assert b["status"] == "failed" and "uploaded code ran" not in log
