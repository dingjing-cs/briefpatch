"""Local integration suite. Uses a fake command line, never a model."""

import http.client
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from relay import Desk, serve
from runner import (
    DEMO_BRIEF,
    DEMO_NEXT,
    FIX,
    SAMPLE,
    RunError,
    check_patch,
    codex_command,
    configure_cli,
    execute,
    git,
    git_head,
    prepare_demo,
    snapshot,
)

FAKE_CLI = r"""
from pathlib import Path
import sys,subprocess
args = sys.argv[1:]
assert args[0] == 'exec' and args[-1] == '-'
assert '--ignore-user-config' in args and '--ephemeral' in args
assert not subprocess.check_output(['git','remote'])
assert not Path('uncommitted').exists()
prompt, task = sys.stdin.buffer.read().decode('utf8').split('Reviewed task:\n')
if task == 'extend':
    assert "git diff HEAD" in prompt
    assert Path('greet.py').read_bytes() == b'# updated\n'
    assert Path('a file.txt').read_bytes() == b'new\n'
    assert Path('data.bin').read_bytes() == b'\x00\xff'
    Path('a file.txt').unlink()
    Path('greet.py').write_bytes(b'# updated again\n')
else:
    assert Path('greet.py').read_bytes().startswith(b'def greeting')
if task == 'fail':
    sys.exit(13)
if task == 'missing':
    sys.exit()
if task in ['patch', 'unexpected']:
    Path('greet.py').write_bytes(b'# updated\n')
    Path('a file.txt').write_bytes(b'new\n')
    Path('data.bin').write_bytes(b'\x00\xff')
if task in ('patch','extend'):
    assert args[args.index('--sandbox')+1] == 'workspace-write'
else:
    assert args[args.index('--sandbox')+1] == 'read-only'
Path(args[args.index('--output-last-message')+1]).write_text(task, encoding='utf8')
"""


class Snapshots(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "repo with spaces"
        prepare_demo(self.source)
        self.rev = git_head(self.source)
        fake = self.root / "test executable.py"
        fake.write_text(FAKE_CLI, encoding="utf8")
        self.cmd = [sys.executable, str(fake)]
        (self.source / "uncommitted").write_bytes(b"private")
        (self.source / "greet.py").write_bytes(b"unsaved edits")

    def run_task(self, text, mode="review"):
        return execute(self.source, self.rev, mode, text, self.cmd)

    def test_input_is_data(self):
        text = "你好 $HOME && echo 'ok' | ;\n- second line"
        result = self.run_task(text)
        self.assertEqual(result["reply"], text)
        self.assertEqual(result["patch"], b"")

    def test_patch_roundtrip(self):
        result = self.run_task("patch", "patch")
        other = self.root / "clean"
        snapshot(other, self.source, self.rev)
        patch = self.root / "review.patch"
        patch.write_bytes(result["patch"])
        git(other, "apply", "--check", str(patch))
        git(other, "apply", str(patch))
        self.assertEqual((other / "data.bin").read_bytes(), b"\x00\xff")
        self.assertEqual((other / "a file.txt").read_bytes(), b"new\n")
        self.assertEqual((self.source / "greet.py").read_bytes(), b"unsaved edits")
        self.assertEqual(git_head(self.source), self.rev)

    def test_continue_replays_binary_and_combines_edits_without_source_changes(self):
        first = self.run_task("patch", "patch")["patch"]
        second = execute(
            self.source, self.rev, "patch", "extend", self.cmd, prior=first
        )
        other = self.root / "clean"
        snapshot(other, self.source, self.rev)
        git(other, "apply", "-", data=second["patch"])
        self.assertEqual((other / "greet.py").read_bytes(), b"# updated again\n")
        self.assertEqual((other / "data.bin").read_bytes(), b"\x00\xff")
        self.assertFalse((other / "a file.txt").exists())
        self.assertEqual((self.source / "greet.py").read_bytes(), b"unsaved edits")
        self.assertEqual(git_head(self.source), self.rev)
        self.assertFalse((self.source / "data.bin").exists())

    def test_bad_prior_or_wrong_mode_stops_before_cli(self):
        for mode, reason in (("review", "Only patch"), ("patch", "replayed")):
            with self.assertRaisesRegex(RunError, reason):
                execute(self.source, self.rev, mode, "fail", self.cmd, prior=b"invalid")

    def test_reject_moved_head(self):
        git(
            self.source,
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "moved",
        )
        with self.assertRaisesRegex(RunError, "HEAD moved"):
            self.run_task("review")
        self.assertEqual(check_patch(self.source, self.rev, b"unused"), "moved")

    def assert_check(self, tree, patch, expected):
        def state():
            files = [tree / ".git/index", tree / ".git/config"]
            files += [p for p in tree.iterdir() if p.is_file()]
            return git_head(tree), {
                p: (p.read_bytes(), p.stat().st_mtime_ns) for p in files
            }

        before = state()
        self.assertEqual(check_patch(tree, self.rev, patch), expected)
        self.assertEqual(state(), before)

    def test_check_is_read_only_for_clean_dirty_staged_and_conflicting_trees(self):
        patch = self.run_task("patch", "patch")["patch"]

        self.assert_check(self.source, patch, "rejected")
        (self.source / "greet.py").write_bytes(SAMPLE.encode())
        self.assert_check(self.source, patch, "dirty")
        git(self.source, "add", "uncommitted")
        self.assert_check(self.source, patch, "dirty")
        fresh = self.root / "fresh"
        snapshot(fresh, self.source, self.rev)
        self.assert_check(fresh, patch, "clean")
        (fresh / "a file.txt").write_bytes(b"do not overwrite")
        self.assert_check(fresh, patch, "rejected")

    def test_check_distinguishes_line_endings_replays_and_conflicts(self):
        patch = self.run_task("patch", "patch")["patch"]
        for mode in ("true", "false"):
            with self.subTest(autocrlf=mode):
                tree = self.root / ("临时 副本 " + mode)
                config = "core.autocrlf=" + mode
                git(
                    self.root,
                    "-c",
                    config,
                    "clone",
                    "--no-local",
                    str(self.source),
                    str(tree),
                )
                path = tree / "greet.py"
                self.assertEqual(b"\r\n" in path.read_bytes(), mode == "true")

                self.assert_check(tree, patch, "crlf" if mode == "true" else "clean")
                git(tree, "-c", config, "apply", "-", data=patch)
                self.assert_check(tree, patch, "reverse")
                path.write_bytes(b"independent edit\r\n")
                self.assert_check(tree, patch, "rejected")

    def test_fail_closed(self):
        for text, reason in [
            ("unexpected", "Unexpected"),
            ("fail", "status 13"),
            ("missing", "final message"),
        ]:
            with self.subTest(text=text), self.assertRaisesRegex(RunError, reason):
                self.run_task(text)
        with self.assertRaises(RunError):
            codex_command(["codex"], "full", self.root / "output")
        with self.assertRaises(RunError):
            configure_cli(["codex"], "unknown")
        self.assertEqual(configure_cli(["codex"]), ["codex", "-a", "never"])

    def test_demo(self):
        sample = self.root / "test"
        prepare_demo(sample)
        result = execute(None, "demo", "patch", DEMO_BRIEF)
        patch = self.root / "demo.patch"
        patch.write_bytes(result["patch"])
        self.assertEqual((sample / "greet.py").read_text(), SAMPLE)
        git(sample, "apply", str(patch))
        self.assertEqual((sample / "greet.py").read_text(), FIX)
        with self.assertRaises(RunError):
            execute(None, "demo", "patch", "arbitrary task")

    def test_two_round_demo_applies_once_and_passes_both_tests(self):
        first = execute(None, "demo", "patch", DEMO_BRIEF)
        second = execute(None, "demo", "patch", DEMO_NEXT, prior=first["patch"])
        self.assertEqual(first["base"], "demo")
        self.assertEqual(second["base"], first["base"])
        sample = self.root / "test"
        prepare_demo(sample)
        git(sample, "apply", "-", data=second["patch"])
        completed = subprocess.run(
            [sys.executable, "-B", "-m", "unittest", "-q"],
            cwd=sample,
            check=True,
            capture_output=True,
        )
        self.assertIn(b"Ran 2 tests", completed.stderr)


class HTTP(unittest.TestCase):
    def setUp(self):
        self.desk = Desk(None)
        self.server = serve(self.desk, 0)
        threading.Thread(
            target=self.server.serve_forever, args=(0.01,), daemon=True
        ).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.valid = {"brief": DEMO_BRIEF, "base": "demo", "mode": "patch"}

    def request(self, path, data=None, **headers):
        conn = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_port, timeout=5
        )
        opts = {
            "Authorization": "Bearer " + self.desk.key,
            "Content-Type": "application/json",
        }
        opts.update(headers)
        body = json.dumps(data).encode() if data is not None else None
        conn.request("POST" if body else "GET", path, body=body, headers=opts)
        res = conn.getresponse()
        content = res.read()
        conn.close()
        return res.status, content

    def test_static_allowlist(self):
        for path in ("/", "/desk.js", "/draft.js", "/desk.css", "/fold.svg"):
            code, body = self.request(path, Authorization="")
            self.assertEqual(code, 200)
            self.assertNotIn(self.desk.key.encode(), body)
        for path in ["/.git/config", "/runner.py", "/../index.html"]:
            self.assertEqual(self.request(path)[0], 404)

    def test_authorization(self):
        self.assertEqual(self.request("/latest", Authorization="")[0], 401)
        self.assertEqual(
            self.request("/run", self.valid, Origin="https://example.org")[0], 403
        )
        self.assertEqual(self.request("/info", Host="example.org")[0], 403)
        self.assertEqual(
            self.request("/info", Origin="chrome-extension://" + "a" * 32)[0], 200
        )
        self.assertEqual(
            self.request("/run", self.valid, **{"Content-Type": "text/plain"})[0], 415
        )

    def test_server_guards(self):
        for override, status in [
            ({"parent": None}, 400),
            ({"parent": {}}, 400),
            ({"parent": "../file"}, 400),
            ({"parent": "d" * 32, "mode": "review"}, 400),
            ({"parent": "d" * 32}, 409),
            ({"patch": "data"}, 400),
            ({"brief": " "}, 400),
            ({"brief": "a" * 16001}, 400),
            ({"brief": "a" + " " * 16000}, 400),
            ({"brief": "bad\ud800"}, 400),
            ({"mode": "full"}, 403),
            ({"base": "old"}, 409),
            ({"path": ".."}, 400),
            ({"brief": "\0"}, 400),
        ]:
            self.assertEqual(
                self.request("/run", {**self.valid, **override})[0], status
            )
        self.desk.allow_patch = False
        self.assertEqual(self.request("/run", self.valid)[0], 403)

    def test_rejection_does_not_wait_for_brief(self):
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_port, timeout=2
        )
        self.addCleanup(connection.close)
        connection.putrequest("POST", "/run")
        connection.putheader("Content-Length", "100")
        connection.endheaders()
        response = connection.getresponse()
        self.assertEqual(response.status, 401)
        self.assertIn(b"pairing key", response.read())
        self.assertEqual(self.desk.state["status"], "idle")

    def test_one_job(self):
        stop = threading.Event()

        def wait(*args):
            stop.wait(timeout=5)
            return {"reply": "finished", "patch": b"mock patch", "base": "test"}

        self.desk.executor = wait
        try:
            code, content = self.request("/run", self.valid)
            self.assertEqual(code, 202)
            self.assertEqual(self.request("/run", self.valid)[0], 409)
            self.assertNotIn(b"brief", self.request("/latest")[1])
        finally:
            stop.set()
        for _ in range(100):
            if json.loads(self.request("/latest")[1])["status"] == "done":
                break
            time.sleep(0.01)
        self.assertEqual(
            self.request("/patch/" + json.loads(content)["id"]), (200, b"mock patch")
        )
        self.assertEqual(self.request("/patch/previous")[0], 404)

    def test_identical_followup_is_reported(self):
        def echo(_source, base, _mode, _text, *, prior):
            return {"reply": "No change", "base": base, "patch": prior}

        self.desk.executor = echo
        self.desk.state = {"status": "running", "parent": "a" * 32}
        self.desk._run("demo", "patch", "finish", b"first patch")
        self.assertTrue(self.desk.result()[0]["samePatch"])

    def test_continue_uses_requested_run_even_if_it_is_being_evicted(self):
        job = "c" * 32
        received = []

        def executor(_source, _base, _mode, text, *, prior):
            received.append((prior, text))
            return {"reply": "done", "patch": b"combined", "base": "demo"}

        self.desk.executor = executor

        def state(identity):
            return {"id": identity, "mode": "patch", "status": "done", "base": "demo"}

        for key in [job, "d" * 32, "e" * 32]:
            self.desk.previous[key] = (state(key), key.encode())
        self.desk.state, self.desk.patch = state("f" * 32), b"wrong"
        data = dict(self.valid, parent=job, brief=DEMO_NEXT)
        code, response = self.request("/run", data)
        self.assertEqual(code, 202)
        current = json.loads(response)
        self.assertEqual(current["parent"], job)
        for _ in range(100):
            if self.desk.result()[0]["status"] == "done":
                break
            time.sleep(0.01)
        self.assertEqual(received, [(job.encode(), DEMO_NEXT)])
        self.assertEqual(self.request("/patch/" + current["id"]), (200, b"combined"))
        self.assertEqual(self.request("/run", data)[0], 409)
        self.assertEqual(len(received), 1)

    def test_continue_rejects_commit_mismatch_and_read_only_relay(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        source = Path(tmp.name) / "repo"
        prepare_demo(source)
        self.desk.source = source
        job = "b" * 32
        self.desk.state = {"id": job, "mode": "patch", "status": "done", "base": "old"}
        self.desk.patch = b"wrong base"
        data = dict(self.valid, parent=job, base=git_head(source))
        self.assertEqual(self.request("/run", data)[0], 409)
        self.desk.allow_patch = False
        self.assertEqual(self.request("/run", data)[0], 403)
        self.assertEqual(self.desk.result()[1], b"wrong base")

    def test_paused_tabs_get_the_matching_reply_and_patch(self):
        def echo(_source, _base, _mode, text):
            return {"reply": text.upper(), "patch": text.encode(), "base": "demo"}

        self.desk.executor = echo
        jobs = []
        for i in range(5):
            code, response = self.request("/run", {**self.valid, "brief": f"edit-{i}"})
            self.assertEqual(code, 202)
            job = json.loads(response)["id"]
            jobs.append(job)
            for _ in range(100):
                code, res = self.request("/result/" + job)
                self.assertEqual(code, 200)
                if json.loads(res)["status"] == "done":
                    break
                time.sleep(0.01)
            else:
                self.fail("worker did not complete")
        self.assertEqual(json.loads(self.request("/latest")[1])["id"], jobs[-1])
        for i, job in enumerate(jobs[1:], 1):
            state = json.loads(self.request("/result/" + job)[1])
            self.assertEqual(state["reply"], f"EDIT-{i}")
            self.assertEqual(self.request("/patch/" + job), (200, f"edit-{i}".encode()))
            self.assertNotIn("brief", state)
        for prefix in ("/result/", "/patch/", "/check/"):
            self.assertEqual(self.request(prefix + jobs[0])[0], 404)
            self.assertEqual(self.request(prefix + jobs[1], Authorization="")[0], 401)

    def test_patch_check_returns_only_a_summary_for_the_requested_job(self):
        job = "c" * 32
        self.desk.state = {"id": job, "base": "demo", "status": "done"}
        self.desk.patch = execute(None, "demo", "patch", DEMO_BRIEF)["patch"]
        route = "/check/" + job
        with self.desk.checking:
            self.assertEqual(self.request(route)[0], 409)
        status, content = self.request(route)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(content), {"id": job, "check": "clean"})
        self.assertEqual(self.request(route, {"patch": "ignore"})[0], 404)
        self.desk.patch = b""
        self.assertEqual(self.request(route)[0], 404)


if __name__ == "__main__":
    unittest.main()
