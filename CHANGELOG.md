# Changelog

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
