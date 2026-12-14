# BoardAtlas server

An optional addition to the atlas files: one place inside your network with every version of
every project's atlas. The atlases are the same single HTML files the `boardatlas` command and
the GitHub Action write; nothing about how they are made changes.

- **Projects:** one per repository, with its versions, newest first.
- **Versions:** every release's viewer file and every viewer CI built on the watched branches.
  A release file built again replaces the one before. CI artifacts expire on GitHub after a
  while; the server keeps its copy.
- **Open** any version: the atlas as it is, with a link back to the versions.
- **Compare** any two versions of a project: the newer one opens with its **Changes** panel
  listing what changed since the older one (parts, connections, routing), as `--compare` does.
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
the settings cannot. **Add project → Upload an atlas** takes a viewer file as a version of a
new or existing project; uploaded versions can be removed on the project's page.

It looks every few minutes (`BOARDATLAS_POLL_MINUTES`); the projects page has a button to look
at once.

## Setting it up (Linux with Docker)

1. **A GitHub OAuth app** for the sign-in, in the organisation's settings: *Developer
   settings > OAuth Apps > New OAuth App*. Homepage URL: the server's address, e.g.
   `http://boardatlas.example.local:8000`. Authorization callback URL: the same plus
   `/auth/callback`. Note its client ID and create a client secret. The sign-in asks for the
   `read:org` scope, only to see that the person is a member.
2. **A read token** for fetching: a fine-grained personal access token (or a GitHub App's),
   resource owner the organisation, the repositories to watch, permissions *Contents: read*
   and *Actions: read*.
3. **Settings:** copy `server/env.example` to `server/.env` and fill it in.
4. **Start:** from the repository root, `docker compose -f server/compose.yaml up -d --build`.
   The atlases live in the `atlas-data` volume.
5. **HTTPS** (recommended): put the server behind your reverse proxy and set `BOARDATLAS_URL`
   to the `https://` address; the login cookie is then sent over HTTPS only.

Updating: pull the repository and run the same `docker compose ... up -d --build`.

Without Docker: `pip install "boardatlas[server]"`, set the same environment variables, and run
`boardatlas-server serve --host 0.0.0.0 --port 8000`.

For a quick local look without a sign-in, `BOARDATLAS_NO_AUTH=1` opens it to anyone who can
reach it: only on your own computer.

## Settings

| Variable | |
| --- | --- |
| `BOARDATLAS_REPOS` | repositories to fetch from, `owner/name,owner/name` (more can be added on the page) |
| `GITHUB_TOKEN` | token that reads them (Contents and Actions: read); without it, only folders and uploads |
| `BOARDATLAS_BRANCHES` | branches whose CI artifacts count (default `main`) |
| `BOARDATLAS_ARTIFACT` | the artifact's name (default `kicad-release-viewer`) |
| `BOARDATLAS_ASSET_SUFFIX` | release files to take (default `_viewer.html`) |
| `BOARDATLAS_FOLDER` | a folder of atlases to take as well |
| `BOARDATLAS_POLL_MINUTES` | minutes between fetches (default 5) |
| `BOARDATLAS_URL` | the address people open (for the sign-in) |
| `BOARDATLAS_ORG` | GitHub organisation whose members may sign in |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | the OAuth app |
| `BOARDATLAS_SECRET` | signs the login cookie, 32+ random characters |
| `BOARDATLAS_DATA` | where atlases and the index are kept (default `/data` in the image) |
| `BOARDATLAS_NO_AUTH` | `1`: no sign-in, for a local test only |
| `GITHUB_API`, `GITHUB_WEB` | for GitHub Enterprise Server |

Membership is checked when someone signs in; a sign-in lasts up to seven days.
