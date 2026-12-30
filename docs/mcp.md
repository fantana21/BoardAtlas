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
| `load_board` | opens a page from a file, a GitHub release (`owner/repo@tag`) or the server (`server:project@version`), under a short name |
| `list_server` | the projects, versions and systems on the BoardAtlas server |
| `load_system` | opens a system of the server: its boards and connections |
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

## The BoardAtlas server

A [BoardAtlas server](server.md) can be a source too: every version it has, also builds without a
release, and the systems people set up there, with their connections. Say where it is, in the
environment the MCP server starts in:

| Variable | |
| --- | --- |
| `BOARDATLAS_SERVER` | the server's address, `https://...` |
| `BOARDATLAS_SERVER_CA` | a file with your certificate authority, if the server's certificate is from one of your own |

There is nothing to set up on the server (it has to be newer than 0.4.2). Who you are it learns from
your login in GitHub's command line tool (`gh auth login`): your GitHub token is sent to the server,
only over HTTPS, and the server lets members of its organisation read ([server.md](server.md)). Name
only a server you trust with it.

Then `load_board` takes `server:project@version`: the version as in the server's links (a label, a tag
or a commit), or `latest`. The repository's owner may be left out of the project.

## How it is built

- `atlases.py`: the questions and answers, in plain Python; it builds on `system.py` (boards joined)
  and `compare.py`.
- `altium.py`: variants. `draw.py`: pictures (resvg for the page's own SVGs, Pillow for the marks).
- `portal.py`: reads the BoardAtlas server.
- `mcp_server.py`: the tools' names, descriptions and arguments, on top of `atlases.py`.
