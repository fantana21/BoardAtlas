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
        self.files = {"hw/board.kicad_pro": "{}", "hw/board.kicad_pcb": "(kicad_pcb)", "alt/Board.PrjPcb": "[Design]",
                      "tools/convert.py": CONVERT, "README.md": "hi"}

    def __call__(self, r: httpx.Request) -> httpx.Response:
        path = r.url.path
        if path == "/repos/o/b":
            return httpx.Response(200, json={"full_name": "o/b"})
        if path == "/repos/o/b/commits/main":
            return httpx.Response(200, json={"sha": self.head, "commit": {"committer": {"date": "2026-02-01T10:00:00Z"}}})
        if path.startswith("/repos/o/b/compare/"):
            return httpx.Response(200, json={"files": [{"filename": f} for f in self.changed]})
        if path.startswith("/repos/o/b/tarball/"):
            return httpx.Response(200, content=tarball(self.files))
        if path == "/repos/o/b/git/trees/main":
            return httpx.Response(200, json={"tree": [{"path": p, "type": "blob"} for p in self.files]})
        if path in ("/repos/o/b/releases", "/repos/o/b/actions/artifacts"):
            return httpx.Response(200, json=[] if path.endswith("releases") else {"artifacts": []})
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
