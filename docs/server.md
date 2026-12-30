# BoardAtlas server

An optional addition to the atlas files: one place inside your network with every version of
every project's atlas. The atlases are the same single HTML files the `boardatlas` command and
the GitHub Action write; nothing about how they are made changes.

- **Projects:** one per repository, shown by its newest release (else upload, else build), and
  marked by where it comes from: native (in the server's settings), added on the page (by whom),
  uploaded, or from the folder.
- **Log** (a tab of its own): what was pulled, and when: new releases and CI builds, atlases
  generated here, uploads, and repositories the server could not read; checks that found
  nothing are folded into one line.
- **A project's page:** its **releases** (and uploads), each with the changes since the one
  before, and its **commits**, collapsed at first: for a watched repository every commit of the
  branch with its tags, those with an atlas (built by CI or generated here) to open, the others with
  **Generate**, which makes that commit's atlas on the server (below). Several tags on one
  commit are one version, shown with all of them (`v1.0 / final`): its release is that of any of
  the tags, or the first one if several have a release. A release file built
  again replaces the one before. CI artifacts expire on GitHub after a while; the server keeps
  its copy.
- **Find boards in the organisation:** **Add project → Find in the organisation** looks through
  the repositories the server's token can read and lists those with atlases (in releases or CI
  runs) or a design (KiCad or Altium project), each one click from being watched. Once a day
  (unless switched off there) it looks again, and the projects page points out new ones.
- **Open** any version, on the server's own viewer whatever viewer the atlas was made with: a
  **Versions** button back to the project, a choice of the project's versions to switch to,
  and one **Changes** button.
- **Changes:** two versions compared (on the project page, or **Changes** in a version, which
  takes the version before it). A bar above the views has a choice of both versions and the
  **picture diff**, drawn in the schematic and board views themselves (so selecting, cross-probing
  and zooming work as always): both versions' sheets and board sides overlaid, grey in both, red
  only in the older, green only in the newer; parts added framed green, removed red, changed (a
  value, ...) yellow and moved blue. On a sheet, a part that only moved or changed a value is
  drawn as it is now, not in red and green, and so is a text or label that was only dragged
  elsewhere. Changed pages are marked Δ in the schematic's page list; the board shows the
  changes in its CAD look, with the layers chosen there. **Overlay**, or either version alone
  at the same place: Space flips between the two. Beside the views, the list: parts, connections, routing (also when only its shape, inner layers or
  vias changed), copper pours, and drawings (sheets and board
  layers whose drawing changed, e.g. text, silkscreen, drill sizes). Each change in the list
  shows where it is when clicked: a part or net selected, a removed part where it was, the spots
  where a drawing or pour changed framed in the views. The arrows above the list (or N and P)
  step from one change to the next, and through the spots of a drawing that changed in several
  places.
- **Generated on this server:** the server can make atlases itself from a repository's commits,
  without releases or GitHub Actions (below).
- **Lasting links:** a version's address names it, so it can be shared and keeps working when a
  release file is built again: `/p/<owner>/<name>/v/<label>` (a release's tag or
  another tag on its commit, an upload's name), `/p/<owner>/<name>/c/<commit>` (CI's or the server's atlas of a commit),
  `/p/<owner>/<name>/latest` (the newest release) and `/p/<owner>/<name>/compare/<older>...<newer>`.
  The address follows what is shown (the sheet, the selected part or net, and whether the
  changes are shown, overlaid or one version), so copying it shares that view. Addresses with the server's numbers (`/v/12`, `/compare?a=..&b=..`) still work.
- **Sign in with GitHub:** only members of one GitHub organisation get in.
- **Systems:** several projects' boards joined by their connectors: trace a pin across the
  boards and check the connections ([systems.md](systems.md)).

## How versions get there

The server fetches them itself, so it needs no inbound access from the internet, only outbound
HTTPS to GitHub:

- **Release files** named `*_viewer.html` (`BOARDATLAS_ASSET_SUFFIX`).
- **CI artifacts** named `kicad-release-viewer` (`BOARDATLAS_ARTIFACT`) from workflow runs on
  the watched branches (`BOARDATLAS_BRANCHES`, default `main`). For a version on every push,
  build the atlas in a workflow that runs on push and upload it as that artifact.
- **A folder** (`BOARDATLAS_FOLDER`): `<folder>/<project>/<label>.html`.
- **By hand:** `boardatlas-server add atlas.html --project owner/name --label v2`.

The repositories are those in `BOARDATLAS_REPOS`, and those anyone signed in adds on the
projects page (**Add project → From GitHub**, `owner/name` or the repository's address). The
server checks that its token can read a repository before it watches it; repositories added on
the page are kept in the data folder (`repos.json`) and can be removed there again, those from
the settings cannot. With `BOARDATLAS_UPLOADS=1` (off at first), **Add project → Upload** (or
**Upload version** on a project's page) takes a viewer file as a version of a new or existing
project. Where the server can generate atlases (below), it also takes a board's design files: its
folder (dropped, or **Pick a folder**), a `.zip` of it, or the files themselves, with one Altium
`.PrjPcb` or KiCad `.kicad_pro` nearest their top. The page packs a folder into a zip, leaving out
version control, Altium's `History` and `Project Outputs` and KiCad's backups, and the server makes
the atlas as it would a commit's, a few minutes for an Altium design, shown on the page as it goes
and in the log. Uploaded versions can be removed on the project's page. A project added on the page (its repository watched there, or
uploaded) can be deleted on its page, **Delete project**: it is no longer watched, and its
versions, the atlases generated for it with their logs and its build settings are deleted from
the server (nothing on GitHub changes). Projects from the settings or the folder stay.

A release is shown at the time it was published on GitHub, not when its viewer file was
attached. The commit list comes from the server's copy, renewed at each look, so it opens at once.

Looking through the organisation covers the private repositories the token was given and all
public ones (any token can read those).

It looks every few minutes (`BOARDATLAS_POLL_MINUTES`); the projects page has a button to look
at once.

## Generated on this server

With the server image that has KiCad (`BOARDATLAS_TAG=latest-kicad`, a few GB), the server can make
the atlases itself, with no setting up: it uses the repository's design file nearest its top. Its
settings, on a watched repository's page under **Generated on this server**, change that:

- **Design:** the `.kicad_pro` to build, or an Altium `.PrjPcb`. The page lists the ones in the
  repository; empty, the one nearest the top (if two are as near, pick one).
- **Convert with** (Altium only): a command of the repository's own that converts the design to
  a KiCad project; empty, the server's `BOARDATLAS_CONVERT`, for every board. It runs in bash in
  the repository's folder, with `$DESIGN` (the Altium project), `$OUT` (where to write the
  KiCad project) and `$NEWEST` (the repository's files at the branch's newest commit, so that
  commits from before the script existed are converted with today's), on a virtual display for
  KiCad's schematic importer. For example
  `python3 "$NEWEST/tools/altium_to_kicad.py" "$DESIGN" --out "$OUT"`. A design found by itself
  that an older commit keeps elsewhere is looked for again in that commit.
- **Title**, **branches** (default `BOARDATLAS_BRANCHES`), **pictures** (KiCad's ray-traced
  pictures, a few minutes per build).

Every atlas has the board in 3D. KiCad's standard 3D models that a board names, and those of
the same package for its parts without a model, are fetched from KiCad's public library the first time they are needed (only their file names are sent)
and kept in the data folder (`3dmodels`) for all later builds; `BOARDATLAS_MODEL_DOWNLOAD=0`
switches that off, and these parts then show simple bodies.

Nothing is made by itself at first. **Generate** on a commit (in the project's commit list)
makes that commit's atlas; **Generate newest** the branch's newest. With **Each new commit** switched on (it starts off) the server makes each branch's newest commit when it
finds one, unless nothing changed in the design's folder since the last one, or CI built that
commit already. One runs at a time, at most `BOARDATLAS_BUILD_MINUTES`; each is listed with its
log, and in the projects page's log with who asked for it. A generated atlas can be removed on
the page; it is not made again by itself.

**What a build may do:** it runs the repository's own commands on the server, as the server's
user (not root, and without the server's secrets in its environment or reach of its memory). It
can still read and change the server's data folder. Watch and build only repositories whose
writers you trust.

**Uploaded design files** are built like a commit, with the board's own settings if its repository
is watched, else the server's `BOARDATLAS_CONVERT`. None of the uploaded files runs: the converter
runs in the repository's newest files (also `$NEWEST`), or in an empty folder for a board with no
watched repository, so `BOARDATLAS_CONVERT` names its script by a full path or by `$NEWEST` with a
fallback, e.g. `f="$NEWEST/tools/altium_to_kicad.py"; [ -f "$f" ] || f=/data/tools/altium_to_kicad.py; python3 "$f" ...`.
The files are kept until their build ends.

## Setting it up (Linux with Docker)

1. **A GitHub OAuth app** for the sign-in, in the organisation's settings: *Developer
   settings > OAuth Apps > New OAuth App*. Homepage URL: the server's address, e.g.
   `http://boardatlas.example.local:8000`. Authorization callback URL: the same plus
   `/auth/callback`. Note its client ID and create a client secret. The sign-in asks GitHub only
   who the person is (no scope); their GitHub token is used only while signing in, not kept.
2. **A read token** for fetching: a fine-grained personal access token (or a GitHub App's),
   resource owner the organisation, the repositories to watch, repository permissions
   *Contents: read* and *Actions: read*, and the organisation permission *Members: read*, with
   which the server checks that whoever signs in is a member. Without it (or for anyone the
   server cannot confirm) the sign-in asks GitHub a second time, for the `read:org` scope, and
   the person's own membership decides; once the server finds its token cannot see the
   members, sign-ins ask for `read:org` at once for an hour.
3. **Files:** a folder with `server/compose.yaml` and `server/env.example` from this repository
   (no checkout needed); copy `env.example` to `.env` and fill it in.
4. **Start:** `docker compose pull` and `docker compose up -d` in that folder (or with
   `-f path/compose.yaml`). It runs the published image (see Images); the atlases live in the
   `atlas-data` volume.
5. **HTTPS** (recommended): put the server behind your reverse proxy and set `BOARDATLAS_URL`
   to the `https://` address; the login cookie is then sent over HTTPS only.

Updating: `docker compose pull` and `docker compose up -d` again (with `latest` or
`latest-kicad`; a version tag stays on that version until you change it).

To build the image from a checkout instead (development, or a change of your own):
`docker compose -f server/compose.yaml -f server/compose.build.yaml up -d --build`, with
`BOARDATLAS_IMAGE=server` or `kicad` in `.env`.

Without Docker: `pip install "boardatlas[server]"`, set the same environment variables, and run
`boardatlas-server serve --host 0.0.0.0 --port 8000`.

For a quick local look without a sign-in, `BOARDATLAS_NO_AUTH=1` opens it to anyone who can
reach it: only on your own computer.

## Images

Every release publishes the server's images to the GitHub container registry:

| Image | |
| --- | --- |
| `ghcr.io/fantana21/boardatlas-server:0.5.0`, `:latest` | collects atlases |
| `ghcr.io/fantana21/boardatlas-server:0.5.0-kicad`, `:latest-kicad` | also builds them (KiCad 10, a few GB) |

`BOARDATLAS_TAG` in `.env` picks one (default `latest`); `compose.yaml` only ever pulls it.

## Settings

| Variable | |
| --- | --- |
| `BOARDATLAS_REPOS` | repositories to fetch from, `owner/name,owner/name` (more can be added on the page) |
| `GITHUB_TOKEN` | token that reads them (Contents and Actions: read) and confirms sign-ins (the organisation's Members: read); without it, only folders and uploads |
| `BOARDATLAS_BRANCHES` | branches whose CI artifacts count (default `main`) |
| `BOARDATLAS_ARTIFACT` | the artifact's name (default `kicad-release-viewer`) |
| `BOARDATLAS_ASSET_SUFFIX` | release files to take (default `_viewer.html`) |
| `BOARDATLAS_FOLDER` | a folder of atlases to take as well |
| `BOARDATLAS_TAG` | the published image to run: `latest` (default), `latest-kicad` (also builds atlases), or a version (`0.5.0`, `0.5.0-kicad`) |
| `BOARDATLAS_PORT` | the port on the host (default 8000) |
| `BOARDATLAS_IMAGE` | only for building from a checkout (`compose.build.yaml`): `server` (default) or `kicad` |
| `BOARDATLAS_BUILDS` | `0`: no builds, even in the image with KiCad |
| `BOARDATLAS_BUILD_MINUTES` | at most this long per build (default 60) |
| `BOARDATLAS_CONVERT` | the command that converts an Altium design to KiCad when a board's settings name none (`$DESIGN`, `$OUT`) |
| `BOARDATLAS_UPLOADS` | `1`: atlases, and design files where the server generates atlases, can be uploaded on the page (default off) |
| `BOARDATLAS_POLL_MINUTES` | minutes between fetches (default 5) |
| `BOARDATLAS_URL` | the address people open (for the sign-in) |
| `BOARDATLAS_ORG` | GitHub organisation whose members may sign in |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | the OAuth app |
| `BOARDATLAS_SECRET` | signs the login cookie, 32+ random characters |
| `BOARDATLAS_DATA` | where atlases and the index are kept (default `/data` in the image) |
| `BOARDATLAS_NO_AUTH` | `1`: no sign-in, for a local test only |
| `GITHUB_API`, `GITHUB_WEB` | for GitHub Enterprise Server |

Membership is checked when someone signs in; a sign-in lasts up to seven days.

**Programs** (the MCP server, [mcp.md](mcp.md)) can read without the page's sign-in: they show the
GitHub token of the person using them (`Authorization: Bearer ...`). With it the server asks GitHub
whether they are a member of the organisation, and remembers the answer for ten minutes by the
token's hash; the token itself is not kept. The token must be allowed to read that: the scope
`read:org` or `repo` (`gh auth login` asks for both), or for a fine-grained token the organisation's
*Members: read*. So a token that another site got when a member signed in there with GitHub does not
open the server. It opens the lists of versions and systems and the atlases, only for reading. Serve
the page over HTTPS for this.
