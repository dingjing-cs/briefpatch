"""BriefPatch local desk. Python standard library and Git only."""

import argparse
import hmac
import json
import re
import secrets
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from runner import DEMO_BRIEF, RunError, check_patch, execute, git_head, installed_codex

PORT = 47291
RETAINED_RUNS = 4
MAX_BODY = 100_000
FILES = {
    "/": ("index.html", "text/html"),
    "/desk.css": ("desk.css", "text/css"),
    "/desk.js": ("desk.js", "text/javascript"),
    "/draft.js": ("draft.js", "text/javascript"),
    "/fold.svg": ("fold.svg", "image/svg+xml"),
}


class Desk:
    def __init__(self, source, allow_patch=False, executor=execute):
        self.source = source
        self.allow_patch = allow_patch or source is None
        self.key = secrets.token_urlsafe(24)
        self.lock = threading.Lock()
        self.checking = threading.Lock()
        self.executor = executor
        self.state = {"status": "idle"}
        self.patch = b""
        self.previous = {}

    def info(self):
        source = self.source
        return {
            "project": source.name if source else "sample-greeting",
            "base": git_head(source) if source else "demo",
            "demo": source is None,
            "example": DEMO_BRIEF if source is None else "",
            "allowPatch": self.allow_patch,
            "hasResult": "id" in self.state,
        }

    def result(self, job=None):
        """Give a paused tab its own result, even after a later run starts."""
        with self.lock:
            if job is None or self.state.get("id") == job:
                return dict(self.state), self.patch
            return self.previous.get(job, (None, b""))

    def start(self, data):
        if not isinstance(data, dict) or set(data) != {"brief", "mode", "base"}:
            return 400, {"error": "Expected a brief, mode and revision."}
        text = data["brief"]
        if (
            not isinstance(text, str)
            or not text.strip()
            or len(text) > 16000
            or any(0xD800 <= ord(ch) <= 0xDFFF for ch in text)
            or "\0" in text
        ):
            return 400, {"error": "Enter a brief of 1–16,000 characters."}
        mode = data["mode"]
        if mode != "review" and not (mode == "patch" and self.allow_patch):
            return 403, {"error": "This desk does not permit the requested mode."}
        with self.lock:
            if self.state["status"] == "running":
                return 409, {"error": "A run is already in progress."}
            base = self.info()["base"]
            if data["base"] != base:
                return 409, {
                    "error": "The revision changed. Refresh and check the new revision."
                }
            if "id" in self.state:
                self.previous[self.state["id"]] = (self.state, self.patch)
                if len(self.previous) >= RETAINED_RUNS:
                    del self.previous[next(iter(self.previous))]
            job = secrets.token_hex(16)
            self.patch = b""
            self.state = {"id": job, "status": "running", "mode": mode, "base": base}
            threading.Thread(
                target=self._run, args=(base, mode, text.strip()), daemon=False
            ).start()
            return 202, dict(self.state)

    def _run(self, base, mode, text):
        try:
            result = self.executor(self.source, base, mode, text)
            with self.lock:
                self.patch = result["patch"]
                self.state.update(
                    status="done",
                    reply=result["reply"],
                    base=result["base"],
                    patchBytes=len(self.patch),
                )
        except Exception as exc:  # noqa: BLE001 - end the job even on unexpected errors
            message = (
                str(exc) if isinstance(exc, RunError) else "Check the relay terminal."
            )
            print("Run failed:", type(exc).__name__, flush=True)
            with self.lock:
                self.state.update(status="failed", error=message)


class Handler(BaseHTTPRequestHandler):
    server_version = "BriefPatch"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(10)
        self.body_read = False

    def log_message(self, *args):
        pass  # Never record request bodies, tokens or brief content.

    def send(self, status, data, mime="application/json"):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; "
            "object-src 'none'; form-action 'none'",
        )
        self.end_headers()
        self.wfile.write(data)
        # A POST can arrive in two packets. Closing with the body still in
        # transit can reset the connection on Windows and hide the error.
        if self.command == "POST" and not self.body_read:
            try:
                self.connection.settimeout(0.25)
                size = int(self.headers.get("Content-Length", "0"))
                if 0 < size <= MAX_BODY:
                    self.rfile.read(size)
            except (ValueError, OSError):
                pass

    def handle_route(self):
        host = f"127.0.0.1:{self.server.server_port}"
        origin = self.headers.get("Origin", "")
        if self.headers.get("Host") != host or (
            origin
            and origin != "http://" + host
            and not re.fullmatch(r"chrome-extension://[a-p]{32}", origin)
        ):
            return self.send(403, {"error": "Invalid host or origin."})
        if self.command == "GET" and self.path in FILES:
            name, mime = FILES[self.path]
            return self.send(200, Path(__file__).with_name(name).read_bytes(), mime)
        desk = self.server.desk
        token = self.headers.get("Authorization", "")
        if not token.isascii() or not hmac.compare_digest(token, "Bearer " + desk.key):
            return self.send(
                401, {"error": "Use the pairing key printed by this relay."}
            )
        if self.command == "GET":
            if self.path == "/info":
                return self.send(200, desk.info())
            if self.path == "/latest":
                return self.send(200, desk.result()[0])
            match = re.fullmatch(r"/(result|patch|check)/([0-9a-f]{32})", self.path)
            if match:
                kind, job = match.groups()
                state, patch = desk.result(job)
                if state and kind == "result":
                    return self.send(200, state)
                if patch and kind == "patch":
                    return self.send(200, patch, "text/plain")
                if patch and kind == "check":
                    if not desk.checking.acquire(blocking=False):
                        return self.send(
                            409, {"error": "A patch check is in progress."}
                        )
                    try:
                        outcome = check_patch(desk.source, state["base"], patch)
                    finally:
                        desk.checking.release()
                    return self.send(200, {"id": job, "check": outcome})
        if self.command == "POST" and self.path == "/run":
            if self.headers.get_content_type() != "application/json":
                return self.send(415, {"error": "JSON required."})
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= MAX_BODY:
                    return self.send(413, {"error": "Invalid request size."})
                body = self.rfile.read(size)
                self.body_read = True
                if len(body) != size:
                    return self.send(400, {"error": "Incomplete request."})
                data = json.loads(body.decode("utf-8"))
            except (ValueError, RecursionError):
                return self.send(400, {"error": "Invalid JSON."})
            return self.send(*desk.start(data))
        return self.send(
            404,
            {"error": "Result unavailable. The relay keeps the four most recent runs."},
        )

    def do_GET(self):
        try:
            self.handle_route()
        except (RunError, OSError, subprocess.SubprocessError) as exc:
            if not isinstance(exc, ConnectionError):
                self.send(500, {"error": "Check the local repository and relay."})

    do_POST = do_GET


def serve(desk, port=PORT):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.desk = desk
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument(
        "--repo", type=Path, help="Trusted local Git checkout, committed HEAD only"
    )
    target.add_argument(
        "--demo", action="store_true", help="Local fixed example. No Codex usage."
    )
    parser.add_argument(
        "--allow-patch",
        action="store_true",
        help="Permit edits in disposable snapshots",
    )
    args = parser.parse_args()
    repo = args.repo.resolve() if args.repo else None
    try:
        if repo:
            if not (repo / ".git").exists():
                parser.error("Use the root of a local Git checkout.")
            installed_codex()
        desk = Desk(repo, args.allow_patch)
        info = desk.info()
        server = serve(desk)
    except (RunError, OSError, subprocess.SubprocessError) as err:
        parser.error(str(err))
    print("BriefPatch  | ", info["project"], "@", info["base"][:10], flush=True)
    print(f"Open http://127.0.0.1:{PORT}/  |  Ctrl+C stops the desk", flush=True)
    print("Pairing key (keep private):", desk.key, flush=True)
    if repo:
        print(
            "Only use trusted repositories. Codex sends context to its configured provider."
        )
    with server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("Desk closed. Any running job will finish before exit.")


if __name__ == "__main__":
    main()
