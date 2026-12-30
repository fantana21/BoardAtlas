# The MCP server: atlases for AI assistants

`boardatlas-mcp` lets an AI assistant (any [MCP](https://modelcontextprotocol.io) client) read
atlases. It answers from the design data inside the pages, so nothing has to be read off a
picture, and it draws pictures where one is wanted. It runs on your computer, on demand, and
changes nothing: every tool only reads.

```sh
pip install "boardatlas[mcp] @ git+https://github.com/fantana21/BoardAtlas"
claude mcp add boardatlas -- boardatlas-mcp                 # Claude Code
claude mcp add boardatlas -- boardatlas-mcp SYSTEM.json     # with a system's boards open
```

A system file is the one `boardatlas-system` reads ([systems.md](systems.md)).

## Tools

| Tool | Answers |
| --- | --- |
| `load_board` | opens a page from a file or a GitHub release (`owner/repo@tag`), under a short name |
| `list_boards` | what is open, and which connectors are said to mate |
| `search` | parts and nets by a text in them (`*` stands for anything) |
| `get_part` | value, part numbers, side, position, fitted or not, sheets, the net on each pin |
| `get_net` | the parts and pins on a net, its sheets, its routed length |
| `suggest_connections` | connectors that look mated, by their net names |
| `connect_boards` | says that two connectors mate, and how well their net names agree |
| `trace` | where a pin, a ball or a net goes, across the connected boards |
| `compare_boards` | what changed between two versions |
| `render_schematic` | a PNG of a sheet or an area of it, with parts and a net marked |
| `render_board` | the same of a board side: copper and silkscreen, or the ray-traced look |

- **Two versions of a board** are two names: load `MAIN_v1` and `MAIN_v2`, then compare them.
- **Which connectors mate** is not in any design file. `suggest_connections` guesses from the net
  names. `connect_boards` picks the pin mapping only where the names clearly favour one, else it
  asks for it.
- **`trace`** stops at every part unless told to go on through some (`through: ["R", "FB"]`). It
  never goes on past a supply or ground, nor through a part that is not fitted.
- **Marks** are a list of references, or groups with a name each, which get a colour and a legend.
  What is marked but not in the picture (another sheet, the other side) is listed with it.
- **The back** of a board is drawn as seen from the back.

## Fitted, not fitted, not known

KiCad's "do not populate" is in the atlas. A design converted from Altium loses it: which parts are
left out is written only in the project's variants. So `load_board` takes the `.PrjPcb` as well; for
a release it finds the project in the repository at the same tag.

`fitted` has three values. `null` means not known: the atlas marks no part as unfitted and no
project was given, or the variant keeps the part but gives it a value like `DNI`. References that
the variant leaves out but the design no longer has are listed as `unknown` when loading.

## Releases

These are read with GitHub's command line tool (`gh auth login` once), so private repositories work.
Pages are kept in `~/.cache/boardatlas` (or `BOARDATLAS_CACHE`) by their number at GitHub, so a file
that was replaced under the same tag is fetched again.

## How it is built

- `atlases.py`: the questions and answers, in plain Python; it builds on `system.py` (boards joined)
  and `compare.py`.
- `altium.py`: variants. `draw.py`: pictures (resvg for the page's own SVGs, Pillow for the marks).
- `mcp_server.py`: the tools' names, descriptions and arguments, on top of `atlases.py`.
