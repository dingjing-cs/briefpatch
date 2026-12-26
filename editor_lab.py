"""Optional browser test against a local Quill 2.0.3 distribution and plain controls."""

import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
QUILL = {
    "quill.js": "f6157c72ac9b3f51cdead426335688a027b12405d9d6a4daadd38a676b2d7ff2",
    "quill.core.css": "1ad491e90881eaae64cdbbc87e82613c98350907e89c00e77faa4316d92098e5",
}

HTML = """<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BriefPatch editor lab</title>
<link rel="stylesheet" href="/quill.core.css">
<style>
  body{max-width:960px;margin:28px auto;padding:0 18px;font:16px/1.5 system-ui;color:#12284a}
  h1{font-size:28px;margin:0 0 4px}
  p{margin:0 0 16px}
  #lab{padding:12px;background:#f0f5fc;height:84px;overflow:auto}
  rich-textarea,input-area-v2,textarea{display:block;width:98%}
  textarea{min-height:60px}
  .ql-editor{background:white}
  button{background:#1d4dbe;color:white;padding:9px 14px;border:0;border-radius:6px;
    font:inherit;cursor:pointer;margin:0 12px 16px 0}
  button:disabled{opacity:.55}
  #status{font-weight:600}
  .fail{background:#fff4d5}
  table{border-collapse:collapse;width:100%}
  td,th{text-align:left;padding:6px 10px;border-bottom:1px solid #d3dce5;overflow-wrap:anywhere}
</style>
<h1>BriefPatch editor checks</h1>
<p>Local fixtures with a simulated conversation URL. Keep this tab visible until the run ends.
The editor below resets between tests.</p>
<button id="again">Run again</button><span id="status" role="status">Loading…</span>
<form id="lab"></form>
<table>
<thead><tr><th>Case</th><th>Reported</th><th>Result</th><th>Value if different</th></tr></thead>
<tbody></tbody>
</table>
<script src="/quill.js"></script><script src="/test.js"></script></html>"""


def assets(folder):
    script = (ROOT / "test_editors.js").read_bytes()
    # Supply the URL as a lexical binding in the fixture. Chrome injects the
    # same function alone into an isolated world when using the extension.
    script = script.replace(b"/*DRAFT*/", (ROOT / "draft.js").read_bytes(), 1)
    files = {"/": ("text/html", HTML.encode()), "/test.js": ("text/javascript", script)}
    for name, expected in QUILL.items():
        content = (folder / name).read_bytes()
        if hashlib.sha256(content).hexdigest() != expected:
            raise ValueError(f"Expected the npm distribution of Quill 2.0.3 ({name}).")
        mime = "text/css" if name.endswith(".css") else "text/javascript"
        files["/" + name] = (mime, content)
    return files


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.headers.get("Host") != f"127.0.0.1:{self.server.server_port}":
            return self.send_error(403)
        if self.path not in self.server.files:
            return self.send_error(404)
        mime, body = self.server.files[self.path]
        self.send_response(200)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
        )
        self.end_headers()
        self.wfile.write(body)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "dist", type=Path, help="Local node_modules/quill/dist directory"
    )
    args = parser.parse_args()
    try:
        files = assets(args.dist)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.files = files
        print(
            f"Open http://127.0.0.1:{server.server_port}/ and keep it visible.",
            flush=True,
        )
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("Editor lab closed.")


if __name__ == "__main__":
    main()
