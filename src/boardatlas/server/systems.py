"""Systems on the server: several projects' boards and how their connectors mate, kept as the
same JSON the boardatlas-system command reads (data/systems/<slug>.json)."""
from __future__ import annotations

import json
import re
import threading
from collections import OrderedDict
from pathlib import Path

from boardatlas.compare import page_data
from boardatlas.system import Board, Joined, System, parse_system

from .store import Store, Version, preferred


class Systems:
    def __init__(self, store: Store):
        self.store = store
        self.dir = store.dir / "systems"
        self.dir.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._boards: OrderedDict[tuple[int, str], Board] = OrderedDict()  # recently used boards

    # -------------------------------------------------------------- files
    def _path(self, slug: str) -> Path:
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", slug):
            raise KeyError(slug)
        return self.dir / f"{slug}.json"

    def list(self) -> list[tuple[str, System]]:
        out = []
        for f in sorted(self.dir.glob("*.json")):
            try:
                out.append((f.stem, parse_system(json.loads(f.read_text(encoding="utf-8")))))
            except (ValueError, json.JSONDecodeError):
                continue
        return sorted(out, key=lambda x: x[1].name.lower())

    def get(self, slug: str) -> System:
        path = self._path(slug)
        if not path.exists():
            raise KeyError(slug)
        return parse_system(json.loads(path.read_text(encoding="utf-8")))

    def save(self, slug: str | None, definition: object) -> str:
        """Store a system (ValueError if it is not one); a new one gets a slug from its name."""
        system = parse_system(definition)
        for name, b in system.boards.items():
            if not b.get("project"):
                raise ValueError(f"board {name}: on the server a board is a project (\"project\": \"owner/name\")")
        with self._lock:
            if slug is None:
                base = re.sub(r"[^a-z0-9]+", "-", system.name.lower()).strip("-")[:50] or "system"
                slug, n = base, 2
                while self._path(slug).exists():
                    slug, n = f"{base}-{n}", n + 1
            self._path(slug).write_text(json.dumps(system.to_json(), indent=2, ensure_ascii=False), encoding="utf-8")
        return slug

    def delete(self, slug: str) -> None:
        self._path(slug).unlink(missing_ok=True)

    # -------------------------------------------------------------- the boards' atlases
    def version_of(self, board: dict) -> Version | None:
        """The version a board names: "latest" (the latest tagged version: the newest release,
        else the newest upload or file, else the newest build), "newest" (builds included),
        "release" (the newest release only) or a label (e.g. a tag, or another tag on its commit)."""
        versions = self.store.versions(board["project"])
        wanted = board.get("version") or "latest"
        if wanted == "latest":
            return preferred(versions)
        if wanted == "newest":
            return versions[0] if versions else None
        if wanted == "release":
            return next((v for v in versions if v.kind == "release"), None)
        return next((v for v in versions if v.label == wanted), None) or next((v for v in versions if v.called(wanted)), None)

    def board(self, name: str, v: Version) -> Board:
        """A version's board, read once and kept while it is in use."""
        key = (v.id, name)
        with self._lock:
            if key in self._boards:
                self._boards.move_to_end(key)
                return self._boards[key]
        b = Board(name, page_data(self.store.page(v)) or {}, f"{v.project} {v.label}")
        with self._lock:
            self._boards[key] = b
            while len(self._boards) > 12:
                self._boards.popitem(last=False)
        return b

    @staticmethod
    def at(system: System, at: dict[str, str] | None) -> System:
        """The system with some boards at other versions (e.g. {"SENSOR": "v2"}), for comparing."""
        if not at:
            return system
        unknown = [n for n in at if n not in system.boards]
        if unknown:
            raise ValueError("no board " + ", ".join(unknown))
        boards = {n: {**b, "version": at.get(n) or b.get("version") or "latest"} for n, b in system.boards.items()}
        return System(system.name, boards, system.connections, system.through)

    def resolve(self, system: System) -> tuple[dict[str, Board], dict[str, Version | None]]:
        versions = {name: self.version_of(b) for name, b in system.boards.items()}
        boards = {name: self.board(name, v) for name, v in versions.items() if v is not None}
        return boards, versions

    def joined(self, system: System) -> tuple[Joined, dict[str, Version | None]]:
        boards, versions = self.resolve(system)
        missing = [n for n, v in versions.items() if v is None]
        if missing:
            raise ValueError("no version found for " + ", ".join(
                f"{n} ({system.boards[n]['project']} {system.boards[n].get('version') or 'latest'})" for n in missing))
        known = System(system.name, system.boards,
                       [c for c in system.connections if c.a[0] in boards and c.b[0] in boards], system.through)
        return Joined(known, boards), versions
