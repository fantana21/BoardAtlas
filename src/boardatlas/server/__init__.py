"""BoardAtlas server: every version of every project's atlas in one place, behind a GitHub login.

The atlases themselves are the same single HTML files the boardatlas command writes; the server
collects them (from GitHub release files and CI artifacts, or a folder), opens any version, and
compares any two. Install with `pip install boardatlas[server]`; see docs/server.md.
"""
