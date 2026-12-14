"""boardatlas-server: run the server, or put an atlas into its store by hand.

    boardatlas-server serve [--host 0.0.0.0] [--port 8000]
    boardatlas-server add ATLAS.html --project owner/name --label v2 [--kind release]
"""
from __future__ import annotations

import argparse
import logging
import sys
import time
from pathlib import Path


def main() -> None:
    ap = argparse.ArgumentParser(prog="boardatlas-server", description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    serve = sub.add_parser("serve", help="run the web server (settings from environment variables)")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8000)
    add = sub.add_parser("add", help="put an atlas file into the store")
    add.add_argument("atlas", type=Path)
    add.add_argument("--project", required=True, help="e.g. owner/name")
    add.add_argument("--label", required=True, help="what the version is called, e.g. a tag")
    add.add_argument("--kind", default="file", choices=["release", "commit", "file"])
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    from .config import Settings  # the server's own dependencies are only needed from here on
    if args.cmd == "add":
        from .store import Store
        st = args.atlas.stat()
        created = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime))
        try:
            v = Store(Settings().data).add(args.project, args.label, args.kind, args.label, "", created,
                                           f"added:{args.project}:{args.label}:{int(st.st_mtime)}:{st.st_size}",
                                           args.atlas.read_bytes())
        except ValueError as e:
            sys.exit(str(e))
        print(f"added {v.project} {v.label} as version {v.id}")
        return

    import uvicorn
    from .web import create_app
    uvicorn.run(create_app(), host=args.host, port=args.port, proxy_headers=True, log_level="info")


if __name__ == "__main__":
    main()
