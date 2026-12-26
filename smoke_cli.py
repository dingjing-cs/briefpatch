"""Optional offline compatibility check with an installed Codex CLI."""

import argparse
import json
import os
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from functools import partial
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import relay
import runner

REPLY = "Local fixture OK · 完成"
COMMANDS = {
    "review": "Get-Content -LiteralPath greet.py"
    if os.name == "nt"
    else "cat greet.py",
    "patch": "echo briefpatch > sample-change.txt",
    "follow": "echo follow >> sample-change.txt",
}


class Responses(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/responses" or "Authorization" in self.headers:
            self.send_error(400)
            return
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = str(body["input"])
        self.server.prompts.append(prompt)
        if "BRIEFPATCH-PROBE-stop" in prompt:
            self.server.arrived.set()
            self.server.release.wait(30)
            return
        item = {
            "type": "message",
            "id": "msg_demo",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": REPLY, "annotations": []}],
        }
        if self.server.check_tools:
            phase = self.server.phase
            call = "call_sample_" + phase
            output = next(
                (
                    entry.get("output", "")
                    for entry in body["input"]
                    if entry.get("call_id") == call
                    and entry["type"] == "function_call_output"
                ),
                None,
            )
            if output is not None:
                self.server.observed[phase] = str(output)
            elif phase not in self.server.issued:
                self.server.issued.add(phase)
                names = {tool.get("name") for tool in body.get("tools", [])}
                tool = "exec_command" if "exec_command" in names else "shell_command"
                if tool in names:
                    arg = "cmd" if tool == "exec_command" else "command"
                    item = {
                        "type": "function_call",
                        "id": "fc_sample_" + phase,
                        "call_id": call,
                        "name": tool,
                        "status": "completed",
                        "arguments": json.dumps({arg: COMMANDS[phase], "login": False}),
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


@contextmanager
def running(server):
    with server:
        thread = threading.Thread(
            target=server.serve_forever, args=(0.05,), daemon=True
        )
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def request(api, path, payload=None):
    conn = HTTPConnection("127.0.0.1", api.server_port, timeout=20)
    try:
        headers = {
            "Origin": f"http://127.0.0.1:{api.server_port}",
            "Authorization": "Bearer " + api.desk.key,
            "Content-Type": "application/json",
        }
        body = json.dumps(payload).encode() if payload else None
        conn.request("POST" if body else "GET", path, body, headers)
        response = conn.getresponse()
        data = response.read()
        if response.status != (202 if body else 200):
            raise RuntimeError(f"Local desk returned HTTP {response.status} for {path}")
        return data if path.startswith("/patch/") else json.loads(data)
    finally:
        conn.close()


class CliSmoke(unittest.TestCase):
    check_tools = False
    check_stop = False
    windows_sandbox = None

    def test_real_cli_with_local_responses(self):
        binary = runner.installed_codex()
        with tempfile.TemporaryDirectory(dir=runner.scratch_parent()) as tmp:
            root = Path(tmp)
            home = root / "home"
            home.mkdir()
            (home / "Temp").mkdir()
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
                LOCALAPPDATA=str(home),
                TEMP=str(home / "Temp"),
                TMP=str(home / "Temp"),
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
                with running(
                    ThreadingHTTPServer(("127.0.0.1", 0), Responses)
                ) as server:
                    server.prompts = []
                    server.observed = {}
                    server.issued = set()
                    server.arrived = threading.Event()
                    server.release = threading.Event()
                    server.check_tools = self.check_tools
                    cli = runner.configure_cli(binary, self.windows_sandbox)
                    executor = partial(
                        runner.execute,
                        executable=[*cli, *local_provider(server.server_port)],
                    )
                    desk = relay.Desk(project, allow_patch=True, executor=executor)
                    with running(relay.serve(desk, 0)) as api:
                        if self.check_stop:
                            self.stop_waiting_cli(project, server, api)
                        self.check_modes(project, server, api)

    def stop_waiting_cli(self, project, server, api):
        # Hold a local model response until the relay confirms the CLI exited.
        base = runner.git_head(project)
        self.assertTrue(request(api, "/info")["canCancel"])
        payload = {"mode": "review", "base": base, "brief": "BRIEFPATCH-PROBE-stop"}
        job = request(api, "/run", payload)["id"]
        try:
            self.assertTrue(
                server.arrived.wait(20), "Local CLI did not reach the fixture."
            )
            start = time.monotonic()
            reply = request(api, "/cancel", {"id": job})
            self.assertEqual((reply["id"], reply["stopping"]), (job, True))
            while True:
                status = request(api, "/result/" + job)
                if status["status"] != "running" or time.monotonic() - start > 12:
                    break
                time.sleep(0.1)
            self.assertEqual(
                status,
                {"status": "cancelled", "id": job, "mode": "review", "base": base},
            )
            self.assertEqual(runner.git(project, "status", "--porcelain"), b"")
            if os.name == "nt":
                self.assertFalse(list(runner.scratch_parent().glob("briefpatch-*")))
            print(
                "HTTP -> Codex -> desk stop OK",
                round(time.monotonic() - start, 2),
                "seconds",
            )
        finally:
            server.release.set()

    def check_modes(self, project, server, api):
        base = runner.git_head(project)
        self.assertEqual(request(api, "/info")["base"], base)
        prior = None
        phases = tuple(COMMANDS) if self.check_tools else ("review", "patch")
        for phase in phases:
            if phase == "follow" and not prior:
                print("Follow-up skipped because no initial patch was verified.")
                return
            with self.subTest(phase=phase):
                marker = f"BRIEFPATCH-PROBE-{phase}"
                server.phase = phase
                mode = "patch" if phase == "follow" else phase
                payload = {"mode": mode, "base": base, "brief": marker}
                if prior:
                    payload["parent"] = prior
                job = request(api, "/run", payload)["id"]
                deadline = time.monotonic() + 65
                result = request(api, "/result/" + job)
                while result["status"] == "running" and time.monotonic() < deadline:
                    time.sleep(0.15)
                    result = request(api, "/result/" + job)
                self.assertEqual(result["status"], "done", result.get("error"))
                self.assertEqual((result["id"], result.get("parent")), (job, prior))
                self.assertIn(marker, server.prompts[-1])
                self.assertEqual(result["reply"], REPLY)
                self.assertEqual(result["base"], base)
                self.assertEqual(runner.git(project, "status", "--porcelain"), b"")
                diff = request(api, "/patch/" + job) if result["patchBytes"] else b""
                self.assertEqual(len(diff), result["patchBytes"])
                if self.check_tools:
                    self.assertIn(
                        phase, server.observed, "Expected a supported CLI shell tool"
                    )
                    if mode == "review":
                        self.assertIn("def greeting", server.observed[phase])
                    else:
                        self.assertTrue(diff, server.observed[phase][:350])
                        self.assertEqual(
                            request(api, "/check/" + job), {"id": job, "check": "clean"}
                        )
                        target = project.parent / phase
                        runner.snapshot(target, project, base)
                        runner.git(target, "apply", "-", data=diff)
                        raw = (target / "sample-change.txt").read_bytes()
                        text = raw.decode(
                            "utf-16" if raw.startswith(b"\xff\xfe") else "utf8"
                        )
                        lines = ["briefpatch"] + (
                            ["follow"] if phase == "follow" else []
                        )
                        self.assertEqual(text.splitlines(), lines)
                        prior = job
                if mode == "review" or not self.check_tools:
                    self.assertEqual(diff, b"")
                print("HTTP -> Codex -> desk", phase, "OK", len(diff), "patch bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check-tools",
        action="store_true",
        help="Also request one fixed read and two fixed writes in scratch copies.",
    )
    parser.add_argument("--windows-sandbox", choices=runner.WINDOWS_SANDBOXES)
    parser.add_argument(
        "--check-stop",
        action="store_true",
        help="Stop a separate CLI while it waits for a local reply. Then check a fresh run.",
    )
    options = parser.parse_args()
    CliSmoke.check_tools = options.check_tools
    CliSmoke.check_stop = options.check_stop
    CliSmoke.windows_sandbox = options.windows_sandbox
    unittest.main(argv=["smoke_cli.py"])
