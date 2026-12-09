"""Finding and running kicad-cli, and reading KiCad's s-expression files."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

IS_WIN = sys.platform == "win32"
EXE = ".exe" if IS_WIN else ""


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# --------------------------------------------------------------------------
# kicad-cli
# --------------------------------------------------------------------------
def _version_key(name: str) -> tuple:
    return tuple(int(x) for x in re.findall(r"\d+", name)) or (0,)


def find_kicad_bin(explicit: str | None) -> Path:
    """The folder with kicad-cli: --kicad-bin, $KICAD_BIN, the PATH, then the usual install places
    (on Windows the newest installed version)."""
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    if os.environ.get("KICAD_BIN"):
        candidates.append(Path(os.environ["KICAD_BIN"]))
    on_path = shutil.which("kicad-cli")
    if on_path:
        candidates.append(Path(on_path).parent)
    roots = []
    if IS_WIN:
        roots += [
            Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "KiCad",
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "KiCad",
        ]
    found = []
    for root in roots:
        if root.is_dir():
            for d in root.iterdir():
                if (d / "bin" / f"kicad-cli{EXE}").exists():
                    found.append(d / "bin")
    found.sort(key=lambda p: _version_key(p.parent.name), reverse=True)  # newest first
    candidates += found
    if not IS_WIN:
        candidates += [Path("/usr/bin"), Path("/usr/local/bin"),
                       Path("/Applications/KiCad/KiCad.app/Contents/MacOS")]
    for c in candidates:
        if (c / f"kicad-cli{EXE}").exists():
            return c
    sys.exit("KiCad not found. Pass --kicad-bin <folder containing kicad-cli> or set KICAD_BIN.")


class KiCadCli:
    def __init__(self, bin_dir: Path):
        self.exe = str(bin_dir / f"kicad-cli{EXE}")

    def __call__(self, *args: str, quiet: bool = False) -> str:
        cmd = [self.exe, *args]
        log("kicad-cli " + subprocess.list2cmdline(args))
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
        out = (r.stdout + r.stderr).strip()
        if out and not quiet:
            print("    " + out.replace("\n", "\n    "))
        if r.returncode != 0:
            if quiet and out:
                print(out)
            sys.exit(f"kicad-cli failed with exit code {r.returncode}")
        return out


# --------------------------------------------------------------------------
# S-expression reading (KiCad files)
# --------------------------------------------------------------------------
_TOKENS = re.compile(r'\(|\)|"(?:[^"\\]|\\.)*"|[^\s()"]+')


def parse_sexpr(text: str) -> list:
    stack: list[list] = [[]]
    for tok in _TOKENS.findall(text):
        if tok == "(":
            stack.append([])
        elif tok == ")":
            node = stack.pop()
            stack[-1].append(node)
        elif tok[0] == '"':
            stack[-1].append(tok[1:-1].replace('\\"', '"').replace("\\\\", "\\"))
        else:
            stack[-1].append(tok)
    return stack[0][0]


def children(node: list, key: str):
    return (c for c in node[1:] if isinstance(c, list) and c and c[0] == key)


def child(node: list, key: str):
    return next(children(node, key), None)
