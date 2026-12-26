"""Optional offline compatibility check with an installed Codex CLI."""

import json
import os
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import runner

REPLY = "Local fixture OK · 完成"


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses" or "Authorization" in self.headers:
            self.send_error(400)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.prompts.append(str(body["input"]))
        item = {
            "type": "message",
            "id": "msg_demo",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": REPLY, "annotations": []}],
        }
        response = {
            "id": "resp_probe",
            "object": "response",
            "model": "gpt-5",
            "status": "completed",
            "output": [item],
            "created_at": 1770000000,
        }
        frames = [
            {
                "type": "response.created",
                "response": {**response, "status": "in_progress", "output": []},
            },
            {"type": "response.output_item.done", "output_index": 0, "item": item},
            {"type": "response.completed", "response": response},
        ]
        stream = "".join(
            "event: "
            + event["type"]
            + "\ndata: "
            + json.dumps(dict(event, sequence_number=i))
            + "\n\n"
            for i, event in enumerate(frames)
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(stream)))
        self.end_headers()
        self.wfile.write(stream)


def local_provider(port):
    options = [
        'model_provider="fixture"',
        'model="gpt-5"',
        'model_providers.fixture.name="BriefPatch test"',
        f'model_providers.fixture.base_url="http://127.0.0.1:{port}/v1"',
        'model_providers.fixture.wire_api="responses"',
        "model_providers.fixture.requires_openai_auth=false",
        "model_providers.fixture.request_max_retries=0",
        "model_providers.fixture.stream_max_retries=0",
        "analytics.enabled=false",
        "check_for_update_on_startup=false",
    ]
    return [arg for option in options for arg in ("-c", option)]


class CliSmoke(unittest.TestCase):
    def test_real_cli_with_local_responses(self):
        binary = runner.installed_codex()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            keys = (
                "PATH",
                "SystemRoot",
                "WINDIR",
                "TEMP",
                "TMP",
                "COMSPEC",
                "PATHEXT",
                "LANG",
                "LC_ALL",
            )
            env = {key: os.environ[key] for key in keys if key in os.environ}
            env.update(
                HOME=str(home),
                USERPROFILE=str(home),
                CODEX_HOME=str(home),
                NO_PROXY="127.0.0.1,localhost",
            )
            with (
                patch.dict(os.environ, env, clear=True),
                patch.object(runner, "TIMEOUT", 40),
            ):
                print(
                    subprocess.check_output([*binary, "--version"], timeout=10)
                    .decode()
                    .strip()
                )
                project = root / "source"
                runner.prepare_demo(project)
                with ThreadingHTTPServer(("127.0.0.1", 0), Responses) as server:
                    server.prompts = []
                    threading.Thread(target=server.serve_forever, daemon=True).start()
                    try:
                        self.check_modes(project, server, binary)
                    finally:
                        server.shutdown()

    def check_modes(self, project, server, binary):
        base = runner.git_head(project)
        for mode in ("review", "patch"):
            with self.subTest(mode=mode):
                marker = f"BRIEFPATCH-PROBE-{mode}"
                result = runner.execute(
                    project,
                    base,
                    mode,
                    marker,
                    [*binary, *local_provider(server.server_port)],
                )
                self.assertIn(marker, server.prompts[-1])
                self.assertEqual(result, {"reply": REPLY, "patch": b"", "base": base})
                self.assertEqual(runner.git(project, "status", "--porcelain"), b"")


if __name__ == "__main__":
    unittest.main()
