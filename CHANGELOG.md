# Changelog

## 0.5.1

- **The server checks a program's GitHub token itself.** In 0.5.0 a token that another site got when
  a member signed in there with GitHub could read the server's atlases too: any such token where the
  server's own may see the organisation's members, otherwise one for the member's profile (`user`).
  Now the token has to be allowed to read the organisation or its repositories (`read:org` or
  `repo`; `gh auth login` asks for both), or as a fine-grained token the organisation's members.
  A server on 0.5.0 should be updated. Signing in on the page works as before.

## 0.5.0

- **An MCP server**, `boardatlas-mcp` (`pip install "boardatlas[mcp]"`), lets an AI assistant read
  atlases: parts and nets, search, a signal traced across mated boards, two versions compared, and
  PNGs of the schematic or the board with parts and a net marked. See [docs/mcp.md](docs/mcp.md).
- **The MCP server reads a BoardAtlas server too**, its versions and systems, with your login in
  GitHub's command line tool: the server lets members of its organisation read this way.
- **Parts an Altium project leaves unfitted:** the MCP server reads them from the project's
  variants, as an atlas of a converted design does not have them.
- **Tracing stops at parts that are not fitted** (DNP); it used to go through them.

## 0.4.2

- **The changes are the same every time:** where a net's pads had been spread evenly over several
  nets of the old version, one of them was picked at random, so the same two files could give
  different lists, and now and then a small net "was" a large one. Now it is the net of the same
  name, else one that no other net was, else the most alike. A net split in two goes on under its
  name, so its routing is compared with the right half.
- **The time and day an export was made** are no change of a drawing any more, where a title block
  prints them. The changed sheets are listed in the order of their pages.
- **Parts drawn as several units** are read from their first unit, wherever the file has it.

  A server compares two versions the new way at once. The changes inside an atlas and in release
  notes stay as they are until built again.

## 0.4.1

- **Part numbers on the chips:** ICs, transistors and diodes carry their part number in 3D and in
  the rendered look, as real ones do, in place of what their 3D model has there (makers' logos).
  It is the maker's part number, else the value, and runs the way pin 1 tells; the mark at pin 1
  stays. The **T** button in the board's header shows the models' own markings again. Atlases
  built before this version have it too when opened on a server; they need their 3D view for it.
- **KiCad's models for more packages:** SOT-89, SOT-143, SOT-343, SC-59, DPAK, D2PAK and the
  like are found too, and an outline drawn around the leads no longer keeps a package from being
  found.
- **Simple bodies look more like parts:** they have leads or terminals, a mark at pin 1, and a
  connector its opening.
- **Models made of clear glass** are drawn solid in the rendered look; they were invisible there.

  The last three need an atlas to be built again.

## 0.4.0

- **Standard 3D models for parts without one:** they get KiCad's model of the same package, in
  3D and in the rendered look, on the right way round: chips, moulded capacitors, diodes, SOT,
  SO, QFP, QFN, DFN, BGA, DIP and crystals. The package is found by its size, its pins and their
  spacing, never by the part number, so height and markings can differ from the real part. Where
  KiCad has none that fits, the simple body stays. **Generated** hides both. Without KiCad's
  library (as on a server) the models are fetched from its public library and kept, like those a
  board names. Atlases built before this version keep their simple bodies until built again.
- **The library of a KiCad installed for one user only** (Windows) is found.
- The balls hidden under a large BGA are drawn in fewer triangles, so that turning such a board
  stays smooth.

## 0.3.10

- **Opacity:** two sliders set how solid the parts and the board are drawn in 3D, down to
  hidden. Under see-through parts are their pads and tracks; in a see-through board a selected
  net stays lit, with its tracks and vias on the inner layers. The rendered look fades the
  parts too. Atlases built before this version have no inner layers and no picture without the
  parts: build them again to get both.
- **Nets and pins light up in 3D:** a selected net's copper on both sides and the leads on its
  pads, faintly also where parts or the board hide it. A click picks pins, tracks and pours too,
  by the **Select** menu.
- **Dim** fades what is not selected in 3D as much as the flat views do.
- **Generated** hides the simple bodies of parts without a 3D model.
- **These bodies are where they belong:** none on mounting holes, single pads and shields any
  more; they follow the outlines that boards from Altium have on their mechanical layers, a
  connector's housing without the latches drawn on to it; and they are drawn once, not twice
  where KiCad's export has them already.
- **Parts whose pads lie loose on the board** are put back together from the schematic, by pin
  number and net, and marked "loose pads".

## 0.3.9

- **Several tags on one commit are one version:** the server lists such a commit once, with all
  of its tags (`v1.0 / final`): on the project's page, in the version choices, in the viewer and
  in systems. Links and systems find it by any of the tags. A tag without a release of its own
  is shown too; if several of them have a release, the one released first stands for the commit.
  Before, each release was a version of its own, and tags without a release were only shown in
  the list of commits.

## 0.3.8

- **No consent at every sign-in:** 0.3.7 revoked the person's GitHub token after the sign-in;
  with its last token gone, GitHub forgot that the app was allowed and asked again at every
  sign-in, twice. The token is no longer revoked (it was never kept).
- **One trip through GitHub:** when the server's token cannot see the organisation's members,
  sign-ins ask for `read:org` at once for an hour, instead of asking GitHub twice each time.
- **Signing out stays signed out:** opening `/logout` when signed out already sent the person to
  sign in and then back to `/logout`, which signed them out again. It now shows that they are
  signed out.
- **After signing in, only this server's pages:** the page to return to could be another site
  (`//host`), or `/logout`.

## 0.3.7

- **Upload a board's design files:** where the server generates atlases and uploads are on
  (`BOARDATLAS_UPLOADS=1`), **Upload** and **Upload version** take a board's folder (dropped,
  or **Pick a folder**), a `.zip` of it, or its files, with an Altium `.PrjPcb` or a KiCad
  `.kicad_pro`. The page packs a folder into a zip (leaving out version control, Altium's
  history and outputs and KiCad's backups), the server converts and builds it like a commit,
  and the version appears on the project's page when ready; the page and the log follow the
  build. None of the uploaded files runs: the converter runs in the board's repository's newest
  files, or in an empty folder. Before, only finished atlas files could be uploaded.
- **The sign-in asks GitHub only who someone is:** no scope. The server's token confirms that
  the person is a member of the organisation, given the organisation's *Members: read*; where
  it cannot tell, GitHub is asked again for `read:org` as before. The person's GitHub token is
  revoked right after the sign-in. Before, everyone was asked for `read:org`.

## 0.3.6

- **Net names with a voltage after them agree:** checking a connection, `UART_RX` on one board
  and `UART_RX_18` (or `UART_RX_1V8`) on the other count as the same signal. Before, the extra
  word at the end made them disagree, so a connector whose other board marks its signals'
  voltage could score 0%.
- **Supplies are found by their words** too: `SYS_VIN_1` is a supply like `VIN`, and two
  supplies agree when one's words are all in the other's (`VIN` and `SYS_VIN_2`, `3V3` and
  `+3V3`). A name that is a signal about a supply (`EN_VDD_IO`, `VBUS_DET`, `3V3_PG`) stays a
  signal. Before, a supply whose name did not start like one counted as a signal that
  disagreed.
- **Supplies counted apart:** each mapping says how many supplies and grounds meet and agree,
  next to its share of signals (they do not count towards it, as they meet under most
  mappings). Only the signals were counted, so matching grounds did not show in the numbers.

## 0.3.5

- **A system's boards can change:** the Boards section of a system has Add board (a project
  and a board name, suggested and kept unique), and each board can be renamed (its
  connections follow; it keeps its place and colour) or removed (the page says how many of
  its connections go with it; the project and its atlases stay). Before, the boards were
  fixed when the system was made and only their versions could change.

## 0.3.4

- **Releases renamed or deleted on GitHub** are renamed or removed on the server too. It only
  ever added what it found: a release whose tag was renamed stayed under its old name, and one
  deleted, or whose viewer file was replaced, stayed as well. Each check now lists every
  release (all pages); the log says what changed (Changed on GitHub). CI builds stay.
- **The commits of any branch:** the projects page lists the repository's branches next to
  Commits, so a history moved aside to another branch can be looked at, with its tags and
  atlases, and its commits generated. It showed only the branch the server watches.

## 0.3.3

- **Each change shows where it is:** a click on a row of the list of changes selects the part
  or net, shows where a removed part was, or frames the spots where a drawing or copper pour
  changed and zooms to them, in the schematic and board views. A pour shows where its outline
  moved, not the whole pour. Since 0.3.0 a drawing or pour only switched the board side.
- **Stepping through the changes:** arrows above the list (or N and P) go from one change to
  the next; a drawing that changed in several places steps through its spots too. Also on
  release pages made with `--compare`, which have no overlay.
- **Where drawings and pours changed** is part of the comparison now (pages made from this
  version on; the server works it out for its own comparisons).

## 0.3.2

- **The server gives no number twice:** a version's or a build's number is no longer handed
  to the next one when the newest was removed. A project's card showed another board's
  picture (the browser keeps pictures by their address), and the log and builds linked to
  another project's version. An index from an earlier server is numbered on from the highest
  number it has seen, and its links into another project are dropped.
- **Card pictures by their atlas:** the server keeps each picture by its atlas and the cards
  ask for it by it, so a release whose file was replaced shows its own board at once.
- **The projects page after an update:** the browser asks for the page again on each visit,
  so a new server version shows at once instead of hours later.

## 0.3.1

- **3D, part labels:** the board pane's labels show the parts' references in 3D too, over the
  parts on the side turned to you; selected parts first, then the bigger ones, none over
  another.
- **3D, a third of the space:** the 3D data in the page is now a compact form of BoardAtlas's
  own (each piece of model stored once, positions as 16-bit steps, numbers stored as
  differences that compress well, normals worked out again in the browser). KiCad's Tiny
  Tapeout demo: 245 KB in the page instead of 774 KB. Pages made by 0.3.0 still show in 3D.
- **The bill of materials beside the views,** like Checks and Changes, instead of over the
  board; its "Zoom to parts" (was "Jump to part") with Auto zoom's icon.
- **Checks:** the Board and Schematic tabs show the errors, as the count in the top bar
  does, and then all findings; small groups start open.
- **The comparison bar** has no title and close button of its own beside the list of
  changes.
- **One look for the same thing:** one logo in the viewer and on the projects page; one noun
  per thing on the projects page (projects with versions; an atlas is the file); the same
  version groups everywhere (Releases, Commits, Uploads and files); one chip for versions,
  tags, commits, origins and log entries; one Open button, one Log link and one bin (always
  visible); layers and sides named as in the board pane; Ctrl K and / open search in both.

## 0.3.0

- **The board in 3D:** a third look of the board pane, next to CAD and Rendered: the board to
  turn, move and zoom, with the parts' 3D models, its surface in the board's own solder mask,
  silkscreen and finish colours. A click on a part selects it everywhere, a part selected
  elsewhere is turned to; Dim fades the rest; views from above and below, and Fit. The whole
  board is one draw for the graphics card, so it moves at the screen's frame rate; the wheel
  zooms smoothly. The model is carried in the page (about a tenth of it); `--no-3d`, or the
  Action's `view-3d: false`, leaves it out.
- **KiCad's 3D models fetched when they are not installed** (as on a server): the standard
  models a board names come from KiCad's public library, once, and are kept (on the server in
  its data folder); only their file names are sent. When gitlab.com allows no more requests,
  what is missing comes with a later build. `--no-model-download` or
  `BOARDATLAS_MODEL_DOWNLOAD=0` switches it off.
- **Pictures and 3D, the project's own models found again:** models kept in the project's
  folder (`${KIPRJMOD}`, relative paths) were missing from the ray-traced pictures, because
  the copy of the board with the stand-ins is made elsewhere.
- **Stand-ins only for parts that are placed:** no boxes on stitching vias, test points,
  mounting holes or logos (footprints marked board only, not in position files, or not
  fitted); boxes also for parts whose model is named but not found.
- **Changes in the schematic and board views:** the picture diff is drawn by the views
  themselves (the board in its CAD look, with the layers chosen there), so selecting,
  cross-probing, zooming and the inspector work while comparing. A bar above the views holds
  the versions, Overlay or one version alone (Space flips) and the legend; changed pages are
  marked Δ in the page list; a part in the list of changes that was removed is shown where it
  was.
- **Tags on commits** in a project's commit list.
- **Native or added projects:** the projects page tells the server's own projects (from its
  settings) from those added on the page, uploaded or found in the folder.
- **Board pane:** Front, Back and Both, the labels and a new mirror button sit in the pane's
  header, which drops its labels and wraps when the pane is narrow. The populated look is
  gone (the 3D view and the rendered pictures show the parts).
- **Fixes:** the cards' pictures of atlases with the board in 3D; a tidier header for atlases
  generated on the server; dark-mode colours of a few buttons.

## 0.2.8

- **Log tab:** what was pulled, and when moves from under the projects to a tab of its own
  (`/log`), next to Projects and Systems.

## 0.2.7

- **Lasting links:** a version opens at `/p/<project>/v/<label>` (a release's tag, an upload's
  name) or `/p/<project>/c/<commit>`, the newest release at `/p/<project>/latest`, and two
  compared at `/p/<project>/compare/<older>...<newer>`: addresses that name what they show and
  keep working when a release file is built again. The numbered ones still work; a page opened
  by one shows its lasting address.
- **The address follows what is shown:** besides the sheet and the selection, in the changes
  view the sheet or board side and layers, the overlay or one version, and the area; a link
  opens on all of that.
- **Picture diff, either version alone:** next to the overlay, a switch shows the older or the
  newer version alone, at the same place and zoom; Space flips between the two. The frames
  follow the version shown.
- **Picture diff, nothing cut in two:** what only moved, or only got another value, is now
  decided per piece (a label, a text, a symbol) as a whole, so no label is cut off at an edge
  and no line gets specks. Texts and drawings dragged elsewhere are matched anywhere on the
  sheet (bare lines and junction dots never, so rewiring shows); net labels put elsewhere also
  when their other place is off screen. Each version's sheet is drawn once per redraw.
- **Delete project:** a project added on the page (its repository watched there, or uploaded)
  can be deleted on its page, with its versions, the atlases generated for it and their logs;
  nothing on GitHub changes. Projects from the settings or the folder, and boards of a system,
  stay.

## 0.2.6

- **Picture diff, parts marked by what happened to them:** added framed green, removed red,
  changed (a value, ...) yellow, moved blue.
  - A part that only moved on its sheet, or only changed a value, is drawn as it is now, not in
    red and green; so is a text or label that was only dragged elsewhere (up to 25 mm). A part
    that took over another one's reference counts as drawn differently and keeps red and green.
  - A frame names what changed (e.g. `value: 220uF → 47uF`).
  - When no sheet changed, the arrows step through all of them, the bar says so, and the view
    opens on the board if that changed.
  - On the board, moved parts are framed blue (dashed where they were).
- The server makes its cached comparisons again when its viewer changes.
- README: what the server does, and how to start it.

## 0.2.5

- **Generating needs no setting up:** a board without a design in its settings uses its
  repository's design file nearest the top; an Altium design is converted with the server's
  `BOARDATLAS_CONVERT` when the board's settings name no command. The command gets `$NEWEST`,
  the files of the branch's newest commit, so commits from before the conversion script existed
  are converted with today's.
- **Release dates:** a release is shown at the time it was published, not when its viewer file
  was attached; releases fetched before are corrected by themselves.
- **Faster commit list:** it comes from the server's copy, renewed at each look, and loads with
  the board's page.
- **Uploads off at first:** uploading atlases on the page needs `BOARDATLAS_UPLOADS=1`.
- Finding boards in the organisation says how many repositories were private (given to the
  token) and how many public.

## 0.2.4

- **Every commit, generated on request:** a project's page lists its releases, each with the
  changes since the one before, and its commits, collapsed at first. For a watched repository
  that is every commit of the branch: those with an atlas open it, the others have
  **Generate**, which makes that one commit's atlas on the server (the image with KiCad).
  Making each new commit by itself stays a separate switch, off at first.
- **What was pulled, and when:** the projects page shows the server's log: new releases and CI
  builds, atlases generated here (and who asked), uploads, repositories watched, and
  repositories it could not read. Checks that found nothing are folded into one line.
- **Find boards in the organisation:** **Add project** looks through the repositories the
  server's token can read and lists those with atlases or a KiCad or Altium design, one click
  from being watched; it looks again daily, and the projects page points out new ones.

## 0.2.3

- **Server images on every release:** CI publishes `ghcr.io/fantana21/boardatlas-server` for
  each release tag: `X.Y.Z` and `latest` (collects atlases), `X.Y.Z-kicad` and `latest-kicad`
  (also builds them). `server/compose.yaml` runs the published image by default, so a server
  needs only `compose.yaml` and `.env`; `server/compose.build.yaml` builds it from a checkout.
- **Quieter server log:** the HTTP client's lines, which carried GitHub's temporary signed
  download links, are left out, and sign-in codes are taken out of the access log.

## 0.2.2

- **Builds on the server:** in the server image with KiCad (`BOARDATLAS_IMAGE=kicad`), the
  server builds atlases itself from a watched repository's newest commits, without releases
  or GitHub Actions. An Altium design is converted first by a command of the repository's
  own. Set up per repository on its page; new commits are built by themselves only once that
  is switched on, else on request. Builds have logs and can be removed.
- **Changes, one view:** comparing two versions shows the list of changes and a picture diff
  of the two versions' schematic sheets and board sides (in both: grey, only in the older:
  red, only in the newer: green; the changed parts framed), with a choice of both versions
  and arrows through the changed sheets.
  On the server every atlas opens on the server's own viewer, with a **Versions** button
  back, a choice of the project's versions, and one **Changes** button.
- **Comparisons find more:** copper pours, routing laid differently at the same length (on
  the outer layers by its tracks, on inner layers by length per layer and vias), and
  drawings that changed (sheets and board layers: text, silkscreen, drill sizes, said in words
  where simple, e.g. "251 circles (holes) Ø0.35 → Ø0.375 mm"); also in `--compare`.
- **Connectors:** two more pin mappings, rows swapped and mirrored end to end. A check view
  per connection shows both connectors in the ray-traced pictures with pin 1 marked, how well
  each mapping fits, and the pins. `boardatlas-system mate` and `pins`; a pins CSV of every
  connection on the server.
- **Pin map:** every pin of one part and where it lands on another across the boards (e.g. a
  sensor on an FPGA). `boardatlas-system map`.
- **Projects on the page:** watch a GitHub repository or upload an atlas file; uploads can be
  removed. A system's boards can use any version the server has, chosen in one place at the
  top of its page; "latest" is the latest tag (a release, else an upload, else a build). Board
  cards and pages show a board by that version too.

## 0.2.1

- **Systems:** several boards joined by their connectors. A small file says which connectors
  mate (pin to pin, turned around, or pin by pin); `boardatlas-system` suggests the pairs,
  traces a pin or net across the boards (through connectors, cables and series resistors)
  and checks the connections: pins used on one side only, crossed differential pairs, a
  supply meeting a signal. The server has a Systems page for the same, with traces that link
  into each board's atlas. See `docs/systems.md`.

## 0.2.0

- **Server** (optional, `pip install "boardatlas[server]"` or the Docker image in `server/`):
  every version of every project's atlas in one place inside your network, behind a
  GitHub sign-in for members of one organisation. It fetches new versions itself from
  GitHub release files and CI artifacts (no inbound access needed), opens any version,
  and compares any two: the newer opens with what changed since the older. Its pages show
  each board's render, a version timeline and a compare bar, in light and dark. Setup in
  `docs/server.md`. The atlas files and how they are made stay as they are.

## 0.1.6

- BoardAtlas is made by Fantana: the licence (© Fantana GmbH), the README, the package
  and action metadata and the page's footer name Fantana.

## 0.1.5

- Changes since an earlier version: footprints without a reference of their own (an
  empty or "?" reference, as logos and test pads may have, or one used twice) were
  matched by that reference, so the same parts in another order showed up as moved and
  their pads could look rewired. They are now compared as a group, by place.

## 0.1.4

- Pages are named after their schematic file (the name in the title block), not the
  sheet symbol; pages that share a file add the sheet name.
- Links: the address keeps the page and the selection (`#page=4&part=U3&net=GND`), so a
  link opens the same view; a header button copies it.
- Buses named by a bus alias (`{ALIAS}`, `NAME{ALIAS}`) can be clicked; the command
  passes the project's bus aliases to the page.
- Inspector: a net's routed length, its layers and vias; for a bus, each net's length
  and the spread between the shortest and the longest.
- Design checks: KiCad's DRC and ERC findings in a panel beside the views; a click shows
  the spot on the board or the page (`--no-checks` leaves them out).
- BOM: CSV download; DNP parts on lines of their own; parts not in the BOM left out.
- Changes since an earlier version: `--compare OLD.html` lists parts added, removed,
  changed and moved, nets that connect differently (matched by their pads, so renames
  are not rewiring) and nets routed to another length; `--changes FILE.md` writes them
  as Markdown for release notes, and `python -m boardatlas.compare` compares two atlases.
- The action takes `checks`, `compare` and `changes`.

## 0.1.3

- Inspector: smaller, and it no longer covers what is selected. Long pin lists scroll on
  their own with a filter, and a part's pins are grouped by net. The card folds to one
  line (fold button or double-click on its header) and can be dragged anywhere over the
  schematic and the board. Auto zoom places the selection beside the card.
- Schematic: buses can be clicked. A bus label, a bus line or a bus entry selects the
  nets it carries (vector buses like `D[0..7]`, group buses like `NAME{A B}`); a bus
  label also reacts along its text, not only at its anchor.
- Board view: a click on a track or via selects its net instead of the part around it.
  A new **Select** menu chooses what clicks pick: pads, tracks and vias, parts, pours.
- Board view, CAD look: the **Layers** filter shows each layer's colour. **Combine**
  draws the front with the back faint underneath, as seen through the board (a part
  under a BGA can be picked), and a flip button looks at it from the back.

## 0.1.2

- CAD look: boards whose layers carry their own names showed only the board edge. An
  Altium import, for example, calls F.Cu "TOP". Copper, solder mask and silkscreen are
  now found on such boards too.

## 0.1.1

- Boards saved by KiCad 9 and older: tracks, vias and copper pours now highlight with
  their net. Those versions refer to nets by number outside pads, so before only the pads
  lit up.
- Boards with the teardrop settings some KiCad versions saved without a "(" now load, as
  in KiCad (one of KiCad's own demos is such a file). A malformed file stops with a
  message naming the line.
- CAD look: **Layers** filter for copper, solder mask, fabrication, silkscreen, courtyard
  and board edge. Fabrication starts hidden, so part values no longer cover the
  silkscreen.
- Front and back are arranged to suit the board's shape (a wide board stacks), and a view
  still showing its overview refits when it is resized.
- README: screenshot.

## 0.1.0

First release.

- Command `boardatlas` and GitHub Action: one offline HTML file with a KiCad 10
  project's schematic and board, cross-probed.
- Schematic: all sheets with their hierarchy, highlighting of parts and nets, outline of
  pages, parts and net labels with a **Related** filter, inspector.
- Board: front and back, rotation, **Lock** (synced, mirrored zoom and pan), **Dim**,
  looks **CAD**, **Populated** and **Rendered** (KiCad ray-traced, stand-in bodies for parts
  without a 3D model), poured copper highlighted with its real fill.
- Search, BOM that follows the selection, **Auto zoom**, **HD** (vector) drawing, dark and
  light theme, design version from `git describe`.
