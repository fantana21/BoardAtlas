"""Reading a BoardAtlas server (docs/server.md): its projects' versions and its systems. The
server's address comes from the environment; who asks is told by the login of GitHub's command
line tool (gh auth login), which the server checks as it does a sign-in on its page:

    BOARDATLAS_SERVER      https://boardatlas.example.local
    BOARDATLAS_SERVER_CA   a file with the certificate authority, for one of your own
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlsplit


def gh(*args: str) -> bytes:
    """What GitHub's command line tool answers; it has the user's login."""
    flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if sys.platform == "win32" else {}
    try:  # stdin: ours is the MCP client's
        r = subprocess.run(["gh", *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=180, **flags)
    except FileNotFoundError:
        raise ValueError("this needs GitHub's command line tool: https://cli.github.com, then gh auth login") from None
    except subprocess.TimeoutExpired:
        raise ValueError("GitHub did not answer in 3 minutes") from None
    if r.returncode:
        raise ValueError(f"GitHub: {r.stderr.decode('utf-8', 'replace').strip()[:300]}")
    return r.stdout


def github_token() -> str:
    return gh("auth", "token", "--hostname", "github.com").decode().strip()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect would take the token along to wherever it points."""

    def redirect_request(self, *_args):
        return None


class Portal:
    def __init__(self, url: str, ca: str = ""):
        self.url = url.rstrip("/")
        at = urlsplit(self.url)
        if at.scheme != "https" and not (at.scheme == "http" and at.hostname in ("localhost", "127.0.0.1", "::1")):
            raise ValueError(f"BOARDATLAS_SERVER has to be an https:// address, as your GitHub login is sent there: {url}")
        context = ssl.create_default_context()
        if ca:
            try:
                context.load_verify_locations(ca)
            except OSError as e:
                raise ValueError(f"BOARDATLAS_SERVER_CA: {ca}: {e}") from None
        self._open = urllib.request.build_opener(_NoRedirect, urllib.request.HTTPSHandler(context=context)).open

    @classmethod
    def from_environment(cls) -> Portal:
        url = os.environ.get("BOARDATLAS_SERVER", "")
        if not url:
            raise ValueError("no BoardAtlas server is set up: set BOARDATLAS_SERVER to its address (docs/mcp.md)")
        return cls(url, os.environ.get("BOARDATLAS_SERVER_CA", ""))

    def _get(self, path: str) -> bytes:
        headers = {"Authorization": f"Bearer {github_token()}"}
        try:
            with self._open(urllib.request.Request(self.url + path, headers=headers), timeout=120) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (302, 303, 307, 401):
                raise ValueError(f"{self.url} does not accept your GitHub login: are you signed in (gh auth status) as a member "
                                 "of its organisation, and is the server newer than 0.4.2?") from None
            if e.code == 404:
                raise ValueError(f"{self.url} has no {path}") from None
            raise ValueError(f"{self.url}{path}: error {e.code}") from None
        except (OSError, ValueError) as e:  # URLError is an OSError
            reason = getattr(e, "reason", e)
            hint = " (a certificate authority of your own goes in BOARDATLAS_SERVER_CA)" if isinstance(reason, ssl.SSLCertVerificationError) else ""
            raise ValueError(f"{self.url} cannot be reached: {reason}{hint}") from None

    def _json(self, path: str):
        try:
            return json.loads(self._get(path))
        except json.JSONDecodeError:
            raise ValueError(f"{self.url}{path} is not a BoardAtlas server's answer") from None

    def versions(self) -> list[dict]:
        """Every version of every project, each project's newest first."""
        return self._json("/api/versions")

    def systems(self) -> list[dict]:
        return self._json("/api/systems")

    def system(self, name: str) -> dict:
        """A system by its name or its address's last part."""
        low = name.strip().lower()
        known = self.systems()
        found = [s for s in known if s["slug"] == low] or [s for s in known if s["name"].lower() == low]
        if len(found) != 1:
            raise ValueError(f"the server has {'several systems' if found else 'no system'} called {name!r}; systems: "
                             + (", ".join(s["slug"] for s in known) or "none"))
        return self._json(f"/api/systems/{quote(found[0]['slug'])}")

    def find(self, project: str, ref: str = "latest") -> dict:
        """A project's version, by the names the server's links use (find_version in server/web.py):
        "latest" (the newest release, else upload or file, else build), a label, another tag on its
        commit, or a commit."""
        every = self.versions()
        versions = [v for v in every if v["project"].lower() == project.strip().lower()]
        if not versions:  # the name without its owner, where only one project has it
            versions = [v for v in every if v["project"].rsplit("/", 1)[-1].lower() == project.strip().lower()]
        projects = sorted({v["project"] for v in versions})
        if len(projects) != 1:
            raise ValueError(f"the server has {'several projects' if projects else 'no project'} called {project!r}; projects: "
                             + ", ".join(projects or sorted({v["project"] for v in every})))
        low = ref.strip().lower() or "latest"
        if low == "latest":
            return next(v for kind in ("release", "file", "commit") for v in versions if v["kind"] == kind)
        hit = next((v for v in versions if low in (v["label"].lower(), *(t.lower() for t in v["tags"]))), None)
        if hit is None and re.fullmatch(r"[0-9a-f]{7,40}", low):
            same = [v for v in versions if (v["sha"] or "").startswith(low)]
            hit = next((v for v in sorted(same, key=lambda v: (v["kind"] != "commit", v["built"]))), None)
        if hit is None:
            raise ValueError(f"{projects[0]} has no version {ref!r} on the server; versions: "
                             + ", ".join(v["name"] or v["label"] for v in versions[:20]))
        return hit

    def page(self, version: dict, cache: Path) -> str:
        """A version's atlas page. Kept by the file's own mark, which changes when it is replaced."""
        mark = version["picture"].rpartition("?v=")[2]
        where = hashlib.sha256(self.url.encode()).hexdigest()[:8]
        kept = cache / f"server_{where}_{int(version['id'])}_{re.sub(r'[^0-9A-Za-z]', '', mark)}.html"
        if not kept.exists():
            page = self._get(f"/v/{int(version['id'])}")
            kept.parent.mkdir(parents=True, exist_ok=True)
            tmp = kept.with_suffix(f".{os.getpid()}.tmp")
            tmp.write_bytes(page)
            tmp.replace(kept)
        return kept.read_text(encoding="utf-8")
