"""Server settings, from environment variables (see docs/server.md)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _list(name: str, default: str = "") -> list[str]:
    return [x.strip() for x in os.environ.get(name, default).split(",") if x.strip()]


@dataclass
class Settings:
    data: Path = field(default_factory=lambda: Path(os.environ.get("BOARDATLAS_DATA", "data")))
    # where atlases come from
    repos: list[str] = field(default_factory=lambda: _list("BOARDATLAS_REPOS"))  # owner/name, ...
    branches: list[str] = field(default_factory=lambda: _list("BOARDATLAS_BRANCHES", "main"))
    artifact: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_ARTIFACT", "kicad-release-viewer"))
    asset_suffix: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_ASSET_SUFFIX", "_viewer.html"))
    folder: Path | None = field(default_factory=lambda: Path(os.environ["BOARDATLAS_FOLDER"])
                                if os.environ.get("BOARDATLAS_FOLDER") else None)
    uploads: bool = field(default_factory=lambda: os.environ.get("BOARDATLAS_UPLOADS", "").lower() in ("1", "true", "yes"))
    poll_minutes: float = field(default_factory=lambda: float(os.environ.get("BOARDATLAS_POLL_MINUTES", "5")))
    github_token: str = field(default_factory=lambda: os.environ.get("GITHUB_TOKEN", ""))
    github_api: str = field(default_factory=lambda: os.environ.get("GITHUB_API", "https://api.github.com"))
    # building atlases on the server (needs KiCad: the server image with KiCad)
    builds: bool = field(default_factory=lambda: os.environ.get("BOARDATLAS_BUILDS", "1") != "0")
    build_minutes: float = field(default_factory=lambda: float(os.environ.get("BOARDATLAS_BUILD_MINUTES", "60")))
    # converts an Altium design to KiCad when a board's settings name no command ($DESIGN, $OUT)
    convert: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_CONVERT", ""))
    # who may open it: members of a GitHub organisation, signed in through a GitHub OAuth app
    org: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_ORG", ""))
    client_id: str = field(default_factory=lambda: os.environ.get("GITHUB_CLIENT_ID", ""))
    client_secret: str = field(default_factory=lambda: os.environ.get("GITHUB_CLIENT_SECRET", ""))
    secret: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_SECRET", ""))  # signs the login cookie
    public_url: str = field(default_factory=lambda: os.environ.get("BOARDATLAS_URL", "").rstrip("/"))
    no_auth: bool = field(default_factory=lambda: os.environ.get("BOARDATLAS_NO_AUTH", "") == "1")

    def check(self) -> list[str]:
        """What is missing for the server to start."""
        problems = []
        if not self.no_auth:
            for name, value in (("GITHUB_CLIENT_ID", self.client_id), ("GITHUB_CLIENT_SECRET", self.client_secret),
                                ("BOARDATLAS_ORG", self.org), ("BOARDATLAS_SECRET", self.secret),
                                ("BOARDATLAS_URL", self.public_url)):
                if not value:
                    problems.append(f"{name} is not set (or set BOARDATLAS_NO_AUTH=1 to run without a login,"
                                    " for a local test only)")
            if self.secret and len(self.secret) < 32:
                problems.append("BOARDATLAS_SECRET should be at least 32 characters")
        if self.repos and not self.github_token:
            problems.append("GITHUB_TOKEN is not set: needed to read the repositories' releases and artifacts")
        return problems
