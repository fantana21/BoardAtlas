# Changelog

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
