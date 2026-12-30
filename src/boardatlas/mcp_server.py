"""An MCP server for BoardAtlas: lets an assistant read atlases, follow signals across boards,
compare versions and get marked pictures. Everything is read-only; see docs/mcp.md.

    boardatlas-mcp                   # speaks MCP on standard input and output
    boardatlas-mcp SYSTEM.json       # the same, with a system's boards and connections open
"""
from __future__ import annotations

import argparse
import functools
import json
import threading
from pathlib import Path
from typing import Annotated, Any, Callable, Literal

from mcp.server.mcpserver import Image, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from boardatlas import __version__
from boardatlas.atlases import Atlases
from boardatlas.system import parse_system

INSTRUCTIONS = """Reads BoardAtlas pages: the schematic and the board of an electronic design.
Load each board first (load_board), under a short name; two versions of a board are two names.
For signals that cross boards, connect the mating connectors (suggest_connections, connect_boards), then trace.
"fitted" is true, false or null; null means not known, so do not report such a part as fitted.
Positions are mm in the board's or sheet's own coordinates, y pointing down."""

Board = Annotated[str, Field(description="a loaded board's name")]
Limit = Annotated[int, Field(ge=1, le=2000, description="the most entries per list; \"total\" tells when there are more")]
Mark = Annotated[list[str] | dict[str, list[str]] | None, Field(
    description="part references to frame and label; or {group name: references} for a colour per group and a legend")]
Area = Annotated[list[float] | None, Field(description="[x1, y1, x2, y2] in mm; by default what is marked, with room around it")]
Width = Annotated[int, Field(ge=200, le=4000, description="pixels")]


def build(atlases: Atlases | None = None) -> MCPServer:
    atlases = atlases or Atlases()
    server = MCPServer("boardatlas", version=__version__, instructions=INSTRUCTIONS, log_level="WARNING")
    lock = threading.Lock()  # tools run in threads

    def tool(title: str, web: bool = False) -> Callable:
        def register(f: Callable) -> Callable:
            @functools.wraps(f)
            def run(*args: Any, **kwargs: Any) -> Any:
                try:
                    with lock:
                        out = f(*args, **kwargs)
                except (ValueError, OSError) as e:
                    raise ToolError(str(e)) from e
                if isinstance(out, tuple):
                    return [json.dumps(out[0], ensure_ascii=False), Image(data=out[1], format="png")]
                return json.dumps(out, ensure_ascii=False)
            server.add_tool(run, title=title, structured_output=False, annotations=ToolAnnotations(
                read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=web))
            return f
        return register

    @tool("Load a board", web=True)
    def load_board(
        name: Annotated[str, Field(description="short name to use for it from now on, e.g. MAIN or MAIN_v2 (letters, digits, - and _)")],
        source: Annotated[str, Field(description="path of a BoardAtlas HTML page, a GitHub release (owner/repo@tag or owner/repo@latest), or a version on the BoardAtlas server (server:project@version or server:project@latest)")],
        altium_project: Annotated[str, Field(description="path of the design's .PrjPcb, which tells the parts that are not fitted; a release's own is found by itself")] = "",
        variant: Annotated[str, Field(description="which of the Altium project's variants, if it has several")] = "",
    ):
        """Open a board's atlas. Says what is in it, its schematic sheets, and how it knows which parts are fitted."""
        return atlases.load(name, source, altium_project, variant)

    @tool("What the server has", web=True)
    def list_server(
        project: Annotated[str, Field(description="only projects with this in their name")] = "",
        limit: Annotated[int, Field(ge=1, le=500, description="the most versions per project")] = 10,
    ):
        """The projects, versions and systems on the BoardAtlas server, if one is set up. Open them with load_board or load_system."""
        return atlases.on_server(project, limit)

    @tool("Load a system", web=True)
    def load_system(system: Annotated[str, Field(description="a system of the BoardAtlas server, by its name as list_server gives it")]):
        """Open all boards of a system on the BoardAtlas server with the connections people entered there, ready for trace."""
        return atlases.load_system(system)

    @tool("Loaded boards")
    def list_boards():
        """The boards that are open, and the connectors said to mate."""
        return atlases.overview()

    @tool("Search parts and nets")
    def search(
        text: Annotated[str, Field(description="in a reference, value, part number, any other field, or a net name; * stands for anything")],
        board: Annotated[str, Field(description="only this board; empty for all")] = "",
        kind: Literal["", "part", "net"] = "",
        limit: Limit = 40,
    ):
        """Find parts and nets by a text in them, exact matches first."""
        return atlases.search(text, board, kind, limit)

    @tool("Part details")
    def get_part(
        board: Board, ref: Annotated[str, Field(description="reference, e.g. R12")],
        pin: Annotated[str, Field(description="only this pin or ball")] = "", limit: Limit = 100,
    ):
        """A part's value, part numbers, side, position, whether it is fitted, its sheets, and the net on each pin."""
        return atlases.part(board, ref, pin, limit)

    @tool("Parts on a net")
    def get_net(board: Board, net: Annotated[str, Field(description="name on the board or in the schematic")], limit: Limit = 100):
        """The parts and pins on a net of one board, its sheets and its routed length."""
        return atlases.net(board, net, limit)

    @tool("Suggest connections")
    def suggest_connections():
        """Connectors of the loaded boards that look mated: as many pins, and net names that agree pin by pin.
        A suggestion, not a fact from the design; connect_boards takes it over."""
        return atlases.suggest()

    @tool("Connect two boards")
    def connect_boards(
        a: Annotated[str, Field(description="a connector as BOARD.REFERENCE, e.g. MAIN.J3")],
        b: Annotated[str, Field(description="the connector it mates with, on another board")],
        pins: Annotated[Literal["auto", "direct", "reverse", "swap", "reverse-swap"] | dict[str, str], Field(
            description="how the pins meet: direct n-n, reverse n-(N+1-n), swap 1-2 3-4, a {pin: pin} list, or auto: the one whose net names agree")] = "auto",
    ):
        """Say that two connectors mate, for trace. Kept until the server ends. Returns how well the net names on both sides agree."""
        return atlases.connect(a, b, pins)

    @tool("Trace a signal")
    def trace(
        start: Annotated[str, Field(description="BOARD:PART.PIN, BOARD:NET, or BOARD:BALL if one part alone has that ball, e.g. MAIN:AL13")],
        through: Annotated[list[str] | None, Field(
            description="go on through two-pin parts with these reference prefixes, e.g. [\"R\", \"FB\", \"L\"]; default: stop at every part")] = None,
        limit: Limit = 60,
    ):
        """Where a pin or net goes, across the connected boards: each net reached, how, and the pins it ends at.
        Does not go on past a supply or ground, nor through a part that is not fitted."""
        return atlases.trace(start, through, limit)

    @tool("Compare two versions")
    def compare_boards(
        old: Board, new: Board,
        routing: Annotated[bool, Field(description="also list the nets whose tracks changed")] = False, limit: Limit = 60,
    ):
        """What changed between two loaded versions of a board: parts added, removed, changed and moved; nets rewired and renamed."""
        return atlases.compare(old, new, routing, limit)

    @tool("Picture of the schematic")
    def render_schematic(
        board: Board, mark: Mark = None, net: Annotated[str, Field(description="a net to highlight")] = "",
        sheet: Annotated[str, Field(description="page number or name; by default the one with the most of what is marked")] = "",
        area: Area = None, whole: Annotated[bool, Field(description="the whole sheet")] = False, width: Width = 1600,
    ):
        """A PNG of a schematic sheet or an area of it, with parts and a net marked. Also says what is marked but on another sheet."""
        return atlases.draw_schematic(board, mark, net, sheet, area, whole, width)

    @tool("Picture of the board")
    def render_board(
        board: Board, mark: Mark = None, net: Annotated[str, Field(description="a net to highlight")] = "",
        side: Annotated[Literal["", "front", "back"], Field(description="by default the side with the most of what is marked")] = "",
        area: Area = None, whole: Annotated[bool, Field(description="the whole board")] = False,
        look: Annotated[Literal["cad", "photo"], Field(description="cad: copper and silkscreen; photo: ray-traced, with the parts")] = "cad",
        width: Width = 1600,
    ):
        """A PNG of a board side or an area of it, with parts and a net marked. The back is drawn as seen from the back.
        The photo look shows every part, also those not fitted; marked parts that are not fitted are labelled so."""
        return atlases.draw_board(board, mark, net, side, area, whole, look, width)

    return server


def open_system(atlases: Atlases, file: Path) -> None:
    """A system file's boards and connections (docs/systems.md); an atlas may also be a release."""
    system = parse_system(json.loads(file.read_text(encoding="utf-8")))
    for name, b in system.boards.items():
        if not b.get("atlas"):
            raise ValueError(f"board {name}: give \"atlas\", a file or a release (owner/repo@tag)")
        path = file.parent / b["atlas"]
        atlases.load(name, str(path) if path.is_file() else b["atlas"])
    for c in system.connections:
        atlases.connect(".".join(c.a), ".".join(c.b), c.pins)


def main() -> None:
    ap = argparse.ArgumentParser(prog="boardatlas-mcp", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("system", type=Path, nargs="?", help="system file (JSON) whose boards to open at the start")
    args = ap.parse_args()
    atlases = Atlases()
    if args.system:
        try:
            open_system(atlases, args.system)
        except (ValueError, OSError) as e:
            raise SystemExit(f"{args.system}: {e}") from e
    build(atlases).run()


if __name__ == "__main__":
    main()
