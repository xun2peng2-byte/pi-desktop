#!/usr/bin/env python3
"""Serve a prepared PI Desktop release without external web-server dependencies."""

from __future__ import annotations

import argparse
import os
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class ReleaseHandler(SimpleHTTPRequestHandler):
    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/healthz":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"ok\n")
            return
        if path == "/api/v1/release": self.path = "/release.json"
        super().do_GET()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=16666)
    parser.add_argument("--directory", default=".")
    options = parser.parse_args()
    os.chdir(options.directory)
    ThreadingHTTPServer(("0.0.0.0", options.port), ReleaseHandler).serve_forever()


if __name__ == "__main__":
    main()
