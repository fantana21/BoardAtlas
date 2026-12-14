# Systems: several boards joined by their connectors

A product is often several boards: a main board, a sensor board on a flat cable, a mezzanine
on board-to-board connectors. Each board has its own atlas. A **system** says which connectors
mate; BoardAtlas then follows a signal from one board to the next and checks the connections.

Which connectors mate, and how a cable maps the pins, is the one thing no design file says.
Everything else comes from the atlases: parts, pads and nets. So a system is a small file, and
BoardAtlas suggests its contents.

## The system file

```json
{
  "name": "Camera stack",
  "boards": {
    "MAIN":   {"atlas": "main_atlas.html"},
    "SENSOR": {"atlas": "sensor_atlas.html"}
  },
  "connections": [
    {"a": "MAIN.J3", "b": "SENSOR.J1"},
    {"a": "MAIN.J4", "b": "SENSOR.J2", "pins": "reverse"},
    {"a": "MAIN.J5", "b": "SENSOR.P1", "pins": {"1": "3", "2": "4"}}
  ],
  "through": ["R", "FB", "L"]
}
```

- **boards:** a short name for each board, and its atlas file (relative to the system file). On
  the server a board is a project instead: `{"project": "owner/name", "version": "latest"}`,
  where the version is `latest` (newest of any kind), `release` (newest release) or a label
  such as a tag.
- **connections:** `BOARD.REFERENCE` on both ends. `pins` says how the pins meet:
  - `direct` (the default): pin n to pin n, as mated board-to-board connectors and most flat
    cables do;
  - `reverse`: pin n to pin N+1−n, for a cable that turns the order around;
  - `{"1": "3", ...}`: pin by pin, for a harness.
- **through:** two-pad parts a trace follows through, by reference prefix (default resistors,
  ferrite beads and inductors), so a series resistor does not end the trace.

## Command line

```sh
boardatlas-system stack.json suggest           # connectors that look mated
boardatlas-system stack.json trace SENSOR:U1.A7   # a pin, or SENSOR:NET_NAME
boardatlas-system stack.json check             # exit code 1 if a pin is worth a look
boardatlas-system stack.json map SENSOR:U1 MAIN:U5   # every sensor pin and where it lands on U5
```

`trace` prints the nets a pin or net reaches, as a tree: each net with its pins, under the net
it was reached from, with the connector pins or the part in between. `--json` gives the same as
data for scripts.

**Map** lists every pin of one part and the pins of another part it reaches, across the boards:
for example each sensor pin and the FPGA ball it ends on, with the net on both ends and the way
between (connector pins, series parts). By default it shows the pins that get there; `--all`
also lists supplies, pins that end elsewhere and unconnected pins, and `--csv` writes a table.

**Suggest** pairs connectors on different boards with the same number of pins whose signal
names agree pin by pin, straight through or turned around. Names may differ between boards
(`FPGA_SPI.SCK` on one, `SPI_SCK` on the other): two names agree when they end in the same word
and the shorter one's words are all in the longer one. Supplies and grounds do not count.

**Check** lists, per connection:

- pins connected on one side only (for example a revision of one board that uses pins the
  other leaves open);
- differential pairs whose P and N cross over;
- a supply or ground meeting a signal (nets with made-up names are left out).

## On the server

The server's **Systems** page does the same in the browser: create a system from projects,
let it suggest the connections, change the pin mapping, and trace from a search box that finds
pins and nets on every board. Each net and pin in a trace links into that board's atlas. The
**Pin map** view shows the map above as a table you can filter and download; **Compare with**
reads one board at another version (e.g. an older sensor board) and marks the pins that land
differently. The checks are listed under the connections. Export and import the system as the same JSON file,
for review or to keep it in a repository.

The JSON API, for scripts: `GET /api/systems/<name>/trace?start=BOARD:PIN`, `.../check`,
`.../map?source=BOARD:REF&target=BOARD:REF`, `.../suggest`, and `GET`/`PUT /api/systems/<name>`
for the file. `trace`, `map` and `find` take `at=BOARD=label,...` to read boards at other
versions.
