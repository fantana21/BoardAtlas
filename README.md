# BoardAtlas

One offline HTML file per KiCad project: schematic and board side by side, cross-probed,
with search, BOM and ray-traced renders. Use it as a command-line tool or as a GitHub
Action, and, if you like, collect every version of every board on a
[server](#server-optional) inside your network.

The file opens in any current browser with no server, no internet connection and no
KiCad, so it can travel with a release, a review or a production hand-over.

![BoardAtlas showing a schematic page and both board sides, with the net VSYS highlighted](docs/screenshot.png)

*The RoyalBlue54L Feather by Lord's Boards, one of KiCad's demo projects (CERN-OHL-P v2).
The net VSYS is selected: it is highlighted on its schematic page and on both board
sides, and the inspector (folded here) lists its pages and pads.*

## What is in the file

- **Schematic and board** side by side (or stacked), each with its own pan and zoom.
- **Cross-probing:** click a part, wire, label, power symbol, track, via or copper pour.
  It is highlighted in both views, and the other view jumps to it (**Auto zoom** turns the
  jumping off).
- **Search** (Ctrl+K) for references, values, part numbers and nets.
- **Outline:** the pages (named after their schematic files), all parts and all net
  labels. **Related** narrows these lists to the selected part or net.
- **Buses:** a click on a bus or bus entry selects the nets it carries, bus aliases
  included.
- **Inspector:** a part's fields, pins and nets, or a net's pins, pages, routed length,
  layers and vias. For a bus, each net's length and the spread between them.
- **Links:** the address keeps the page and the selection (`atlas.html#page=4&part=U3`),
  so a link opens the same view. The link button copies it.
- **BOM** grouped by value and part number, DNP parts on lines of their own. Clicking a
  line selects its parts; the BOM scrolls to whatever you select elsewhere. **CSV**
  downloads it for a spreadsheet.
- **Design checks:** KiCad's DRC and ERC findings by kind; a click shows the spot on the
  board or the page.
- **Changes** since an earlier version (with `--compare`): parts added, removed, changed
  and moved, nets that connect differently, and nets routed to another length.
- **Board front and back**, rotatable in 90° steps and mirrored if you like, in three looks:
  - **CAD:** KiCad's layer colours. **Layers** picks what is drawn: copper, solder
    mask, fabrication, silkscreen, courtyard and board edge (fabrication, courtyard and
    mask start hidden).
  - **Rendered:** KiCad's ray-traced picture of each side.
  - **3D:** the board to turn, move and zoom: the parts' 3D models on the board, its
    surface in the board's own solder mask, silkscreen and finish colours. A click on a
    part selects it everywhere; a part selected elsewhere is turned to; the labels show the
    parts' references over them.

  When KiCad's library of 3D models is not installed (as on a server), the standard models
  a board names are fetched from KiCad's public library and kept for the next time; only
  the models' file names are sent. Parts without any 3D model get KiCad's
  model of the same package, found by its size, pins and their spacing, not by the part number:
  chips, SOT, SO, QFP, QFN, BGA, DIP and more. It is the right shape but not the part's own
  model: height and markings can differ. Where KiCad has none that fits, a simple body stands
  in, sized by the IPC footprint name (`CAPC1005X06N` = 1.0 × 0.5 × 0.6 mm) or the fabrication
  outline; stitching vias, test points, holes and logos get none. **Generated** hides all these
  bodies in 3D.
- **Part numbers:** ICs, transistors and diodes carry their part number in the rendered look
  and in 3D, as real ones do, in place of what their 3D model has there (makers' logos). It
  comes from the fields `MPN` or `MANUFACTURER PART NUMBER 1`, else from the value, and runs
  the way pin 1 tells. The **T** button shows the models' own markings again.
- **Opacity:** how solid the parts are, in 3D and in the rendered look, down to hidden: see
  what is under them. In 3D also the board itself: a selected net stays lit, with its tracks
  and vias on the inner layers (their pours are not drawn).
- **Lock** front and back: same zoom, and panning one side moves the other, mirrored,
  as if looking through the board.
- **Dim** the board except what is highlighted.
- **HD:** draw a view as vectors (sharp at any zoom) or from bitmaps (smoother zooming
  on large boards).
- Dark and light theme; the version of the design (its git tag) next to the title.

![The Tiny Tapeout demo board in 3D beside its schematic, the 7-segment display selected](docs/board-3d.png)

*The board in 3D: KiCad's demo of the Tiny Tapeout demo board (Apache 2.0), its parts'
3D models fetched from KiCad's library. The 7-segment display U1 is selected, in 3D and
on the schematic.*

> **The file contains your whole design** (schematic, layout, BOM). Share it like you
> would share the KiCad files.

## Requirements

- KiCad 10 (`kicad-cli`), found on the PATH, through `KICAD_BIN`, `--kicad-bin`, or in
  the usual install folders.
- Python 3.9 or newer. No Python packages beyond the standard library.

## Command line

```sh
pipx install git+https://github.com/fantana21/boardatlas@v0.5.0
boardatlas path/to/board.kicad_pro -o board-atlas.html
```

The `.kicad_sch` and `.kicad_pcb` next to the `.kicad_pro` are used.

`python -m boardatlas.compare OLD.html NEW.html` prints the changes between two atlases
as Markdown, without KiCad.

| Option | |
| --- | --- |
| `-o, --output FILE` | HTML file to write (required) |
| `--title TEXT` | title in the page (default: the project name) |
| `--version-label TEXT` | shown next to the title (default: `git describe --tags` of the project folder) |
| `--no-render` | leave out the ray-traced pictures (faster, smaller file) |
| `--no-standins` | show only the 3D models the footprints have (none picked by package, no simple bodies) |
| `--no-3d` | leave out the 3D view (smaller file) |
| `--no-model-download` | do not fetch KiCad's standard 3D models when they are not installed (also `BOARDATLAS_MODEL_DOWNLOAD=0`) |
| `--render-size PX` | size of the ray-traced pictures (default 2400) |
| `--no-checks` | leave out KiCad's DRC and ERC |
| `--compare OLD.html` | an atlas of an earlier version: the page lists what changed since |
| `--changes FILE.md` | with `--compare`: also write the changes as Markdown, e.g. for release notes |
| `--kicad-bin DIR` | folder with `kicad-cli` |
| `--version` | BoardAtlas's own version |

## GitHub Action

```yaml
jobs:
  atlas:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0  # the tags, for the version label

      - id: atlas
        uses: fantana21/boardatlas@v0.5.0
        with:
          project: hardware/board.kicad_pro
          output: board-atlas.html

      - uses: actions/upload-artifact@v4
        with:
          name: board-atlas
          path: ${{ steps.atlas.outputs.file }}
```

The action runs in the `kicad/kicad:10.0.0` image; building it takes a few minutes the
first time in each job.

| Input | Default | |
| --- | --- | --- |
| `project` | | the `.kicad_pro` file (required) |
| `output` | `boardatlas.html` | HTML file to write |
| `title` | project name | title in the page |
| `version-label` | `git describe --tags` | shown next to the title |
| `render` | `true` | include the ray-traced pictures |
| `standins` | `true` | KiCad's model of the same package, or a simple body, for parts without a 3D model |
| `view-3d` | `true` | include the board in 3D |
| `checks` | `true` | include KiCad's DRC and ERC findings |
| `compare` | | an atlas of an earlier version, to list what changed since |
| `changes` | | with `compare`: a Markdown file to write the changes to |

Output: `file`, the path of the written HTML file.

For a private design, keep the atlas as a workflow artifact or a release asset of the
private repository, not on a public page.

## Systems: several boards

For a product made of several boards, a small file says which connectors mate (BoardAtlas
suggests them); `boardatlas-system` then traces a signal from one board to the next (through
connectors, cables and series resistors) and checks the connections: pins used on one side
only, swapped differential pairs, a supply meeting a signal. It finds which pin mapping fits a pair of
connectors (straight, turned around, mirrored) and lists every sensor pin with the FPGA ball it
lands on. The server does the same in the
browser. See [docs/systems.md](docs/systems.md).

**For AI assistants:** `boardatlas-mcp` is an MCP server that answers questions about atlases:
what is on a net, where an FPGA's ball ends up two boards further, what changed between two
versions, and pictures with parts marked. See [docs/mcp.md](docs/mcp.md).

## Server (optional)

Every version of every board's atlas in one place inside your network, in Docker. The atlas
files stay exactly as above; the server collects them, and can make them itself.

- **Fetches by itself:** release files and CI artifacts of the watched repositories, every few
  minutes, so it needs no inbound access. One fine-grained token reads the repositories.
- **Projects** with a log of what was pulled and when: new releases and CI builds, atlases
  generated on the server, and repositories it could not read.
- **Releases and commits:** a project's releases, each with the changes since the one before,
  and every commit of its branch. A commit without an atlas has **Generate**.
- **Generates on the server** (the image with KiCad): a commit's atlas from its KiCad project,
  or from an Altium project converted by a command of yours, with no release and no GitHub
  Actions. Nothing is made unless asked, or switched on per board for each new commit.
- **Open and compare:** any version on the server's own viewer; two versions compared, with
  the changes listed (parts, connections, routing, copper pours, drawings) and the schematic
  and board of both overlaid as a picture diff.
- **Finds boards:** looks through the organisation's repositories the token can read and lists
  those with atlases or a design, one click from being watched.
- **Systems:** several projects' boards joined by their connectors, traced and checked in the
  browser (above).
- **Sign in with GitHub:** members of one organisation only. Uploading atlases on the page can
  be switched on as well, and with KiCad on the server a board's design folder, made into an
  atlas there.

```sh
cp server/env.example server/.env   # fill in: repositories, token, sign-in
docker compose -f server/compose.yaml up -d
```

It runs the published image `ghcr.io/fantana21/boardatlas-server` (`latest`, or
`latest-kicad` to generate atlases too). Setup and settings in [docs/server.md](docs/server.md).

![The server's projects page with two boards and their pictures](docs/server-projects.png)

*The projects page, here with two of KiCad's demo projects.*

![Two versions of a board compared: the schematic sheets overlaid, a changed part framed yellow, a moved one blue, a removed one red](docs/server-compare.png)

*Two versions compared, drawn in the schematic and board views themselves: C1 got another
value (framed yellow), R4 moved (blue, drawn as it is now), and C6 was deleted from the
schematic (red) while its footprint stayed on the board. The list of changes is beside it.*

## How it works

`kicad-cli` exports every schematic sheet and both board sides as SVG, the netlist, and
optionally the ray-traced pictures and the board in 3D (glTF). BoardAtlas reads the `.kicad_sch` and `.kicad_pcb`
files for the geometry it needs to highlight and hit-test (symbols, pins, wires, labels,
footprints, pads, tracks, vias, poured copper). Parts match by reference. Nets match
through the pins they connect, because schematic and board name them differently
(`/MCU/SDA` and `SDA`).

All of it is compressed into the page: a React app built into a single HTML file
(`src/boardatlas/template/index.html`), which decompresses it in the browser.

## Development

- `src/boardatlas/`: the command (Python, standard library only).
- `app/`: the page (React, TypeScript, Tailwind CSS, Vite). The built page is committed
  as `src/boardatlas/template/index.html`, so neither the command nor the action needs
  Node.

```sh
cd app && npm ci && npm run build   # rebuilds src/boardatlas/template/index.html
cd .. && PYTHONPATH=src python -m boardatlas path/to/board.kicad_pro -o atlas.html
```

CI builds the app, checks that the committed page is current and that the versions in
`app/package.json` and `src/boardatlas/__init__.py` agree, and builds atlases of a KiCad
demo project with the command and with the action.

**Releasing:** raise the version in both files, rebuild the page, commit, and tag
`vX.Y.Z`.

## Author and licence

Made by [Fantana](https://github.com/fantana21). MIT licence, © 2026 Fantana GmbH, see
[LICENSE](LICENSE).
