"""Local integration suite. Uses a fake command line, never a model."""

import http.client
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from pathlib import Path
from unittest.mock import patch as mock_patch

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
    round_preview,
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
if task in ('extend','revert','fail-followup'):
    assert "git diff HEAD" in prompt
    assert Path('greet.py').read_bytes() == b'# updated\n'
    assert Path('a file.txt').read_bytes() == b'new\n'
    assert Path('data.bin').read_bytes() == b'\x00\xff'
    if task == 'fail-followup':
        sys.exit(13)
    Path('a file.txt').unlink()
    if task == 'revert':
        Path('greet.py').write_bytes(subprocess.check_output(['git','show','HEAD:greet.py']))
        Path('data.bin').unlink()
        subprocess.check_call(['git','add','-A'])
    else:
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
if task in ('patch','extend','revert'):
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

    def test_cancel_during_stalled_stdin_removes_snapshot(self):
        # Start a real child without reading the prompt. Even a full pipe
        # must not stop the relay from terminating its own command.
        script = Path(self.cmd[1])
        script.write_text(
            "from pathlib import Path\nimport time\n"
            "Path('greet.py').write_bytes(b'partial edit')\n"
            "Path(__file__).with_suffix('.started').write_text(str(Path.cwd()), encoding='utf8')\n"
            "time.sleep(15)\n",
            encoding="utf8",
        )
        marker = script.with_suffix(".started")
        stop = threading.Event()
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(
                execute,
                self.source,
                self.rev,
                "patch",
                "读" * 16000,
                self.cmd,
                stop=stop,
            )
            try:
                for _ in range(300):
                    if marker.exists() and marker.stat().st_size:
                        break
                    if future.done():
                        future.result()
                    time.sleep(0.025)
                root = Path(marker.read_text("utf8"))
                self.assertTrue(root.is_dir())
            finally:
                stop.set()
            with self.assertRaisesRegex(RunError, "cancelled"):
                future.result(timeout=8)
        self.assertFalse(root.parent.exists())
        self.assertEqual((self.source / "greet.py").read_bytes(), b"unsaved edits")
        self.assertEqual(git_head(self.source), self.rev)

    def test_timeout_and_pre_cancel(self):
        Path(self.cmd[1]).write_text("import time\ntime.sleep(10)\n", encoding="utf8")
        with (
            mock_patch("runner.TIMEOUT", 0.25),
            self.assertRaisesRegex(RunError, "time limit"),
        ):
            self.run_task("timeout")
        stop = threading.Event()
        stop.set()
        with (
            mock_patch("runner.snapshot") as clone,
            self.assertRaisesRegex(RunError, "cancelled"),
        ):
            execute(self.source, self.rev, "review", "skip", self.cmd, stop=stop)
        clone.assert_not_called()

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
        step = second["round"]
        self.assertFalse(step["shortened"])
        self.assertIn("-new\n", step["text"])
        self.assertIn("-# updated\n+# updated again", step["text"])
        self.assertNotIn("data.bin", step["text"])
        self.assertNotIn(b"a file.txt", second["patch"])
        other = self.root / "clean"
        snapshot(other, self.source, self.rev)
        git(other, "apply", "-", data=second["patch"])
        self.assertEqual((other / "greet.py").read_bytes(), b"# updated again\n")
        self.assertEqual((other / "data.bin").read_bytes(), b"\x00\xff")
        self.assertFalse((other / "a file.txt").exists())
        self.assertEqual((self.source / "greet.py").read_bytes(), b"unsaved edits")
        self.assertEqual(git_head(self.source), self.rev)
        self.assertFalse((self.source / "data.bin").exists())

    def test_followup_can_revert_everything_even_if_it_stages_changes(self):
        first = self.run_task("patch", "patch")["patch"]
        result = execute(
            self.source, self.rev, "patch", "revert", self.cmd, prior=first
        )
        self.assertEqual(result["patch"], b"")
        delta = result["round"]["text"]
        self.assertIn("deleted file mode", delta)
        self.assertIn("Binary files", delta)
        self.assertNotIn("GIT binary patch", delta)
        self.assertIn("+def greeting(name)", delta)
        self.assertEqual((self.source / "greet.py").read_bytes(), b"unsaved edits")

    def test_preview_is_bounded_by_lines_and_bytes(self):
        sample = self.root / "long"
        prepare_demo(sample)
        tree = git(sample, "write-tree").decode().strip()
        for content in (b"line\n" * 1800, b"abc" * 30000):
            (sample / "greet.py").write_bytes(content)
            result = round_preview(sample, tree)
            self.assertTrue(result["shortened"])
            self.assertLessEqual(len(result["text"].encode()), 80000)
            self.assertLessEqual(len(result["text"].split("\n")), 1600)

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
        self.assertNotIn("round", first)
        self.assertIn("a/test_greet.py", second["round"]["text"])
        self.assertNotIn("a/greet.py", second["round"]["text"])
        self.assertIn(b"a/greet.py", second["patch"])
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

    def test_stop_only_the_identified_worker_and_discard_late_output(self):
        cleanup = threading.Event()
        signalled = threading.Event()

        def slow(*args, stop):
            if stop.wait(timeout=5):
                signalled.set()
            cleanup.wait(timeout=5)
            return {"reply": "discard", "patch": b"discard", "base": "demo"}

        self.desk.executor = slow
        code, body = self.request("/run", self.valid)
        self.assertEqual(code, 202)
        job = json.loads(body)["id"]
        req = {"id": job}
        try:
            self.assertEqual(self.request("/cancel", req, Authorization="")[0], 401)
            self.assertEqual(
                self.request("/cancel", req, Origin="https://example.org")[0], 403
            )
            self.assertEqual(self.request("/cancel")[0], 404)
            for invalid in (
                [],
                {},
                {"id": 1},
                {"id": job, "extra": "test"},
                {"id": "latest"},
            ):
                self.assertEqual(self.request("/cancel", invalid)[0], 400)
            self.assertEqual(self.request("/cancel", {"id": "b" * 32})[0], 409)
            self.assertFalse(signalled.is_set())
            for _ in range(2):
                status, body = self.request("/cancel", req)
                self.assertEqual(status, 202)
                self.assertTrue(json.loads(body)["stopping"])
            self.assertTrue(signalled.wait(timeout=2))
            self.assertEqual(self.request("/run", self.valid)[0], 409)
        finally:
            cleanup.set()
        for _ in range(100):
            if self.desk.result(job)[0]["status"] == "cancelled":
                break
            time.sleep(0.01)
        record = json.loads(self.request("/result/" + job)[1])
        self.assertEqual(record["status"], "cancelled")
        for field in ("reply", "patchBytes", "error", "stopping"):
            self.assertNotIn(field, record)
        self.assertEqual(self.request("/patch/" + job)[0], 404)
        self.assertEqual(self.request("/cancel", req)[0], 409)

        self.desk.executor = execute
        code, body = self.request("/run", self.valid)
        self.assertEqual(code, 202)
        self.assertEqual(self.request("/cancel", req)[0], 409)
        next_job = json.loads(body)["id"]
        for _ in range(200):
            state = self.desk.result(next_job)[0]["status"]
            if state != "running":
                break
            time.sleep(0.025)
        self.assertEqual(state, "done")
        self.assertEqual(self.desk.result(job)[0]["status"], "cancelled")

    def test_one_job(self):
        stop = threading.Event()

        def wait(*args, **kwargs):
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
        def echo(_source, base, _mode, _text, *, prior, stop):
            return {"reply": "No change", "base": base, "patch": prior}

        self.desk.executor = echo
        self.desk.state = {"status": "running", "parent": "a" * 32}
        self.desk._run("demo", "patch", "finish", b"first patch")
        self.assertTrue(self.desk.result()[0]["samePatch"])

    def test_continue_uses_requested_run_even_if_it_is_being_evicted(self):
        job = "c" * 32
        received = []

        def executor(_source, _base, _mode, text, *, prior, stop):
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

    def test_failed_and_reverted_runs_keep_the_real_parent_patch_available(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        src = Path(tmp.name) / "sample"
        prepare_demo(src)
        cli = src.parent / "fixture.py"
        cli.write_text(FAKE_CLI, encoding="utf8")
        self.desk.source = src
        self.desk.executor = partial(execute, executable=[sys.executable, str(cli)])

        def submit(task, **extra):
            payload = dict(brief=task, mode="patch", base=git_head(src), **extra)
            code, body = self.request("/run", payload)
            self.assertEqual(code, 202)
            job = json.loads(body)["id"]
            for _ in range(200):
                code, raw = self.request("/result/" + job)
                self.assertEqual(code, 200)
                state = json.loads(raw)
                if state["status"] != "running":
                    return state
                time.sleep(0.05)
            self.fail("Fixture timed out")

        initial = submit("patch")
        first = initial["id"]
        patch = self.request("/patch/" + first)
        self.assertEqual(patch[0], 200)
        self.assertEqual(len(patch[1]), initial["patchBytes"])
        with mock_patch("builtins.print"):
            failed = submit("fail-followup", parent=first)
        reverted = submit("revert", parent=first)
        self.assertEqual(failed["status"], "failed")
        self.assertIn("status 13", failed["error"])
        self.assertEqual(reverted["status"], "done")
        self.assertEqual(reverted["patchBytes"], 0)
        for child in failed, reverted:
            self.assertEqual(child["parent"], first)
            self.assertEqual(self.request("/patch/" + child["id"])[0], 404)
        retry = submit("extend", parent=first)
        self.assertEqual(retry["status"], "done")
        self.assertEqual(retry["parent"], first)
        self.assertEqual(self.request("/patch/" + first), patch)
        self.assertNotEqual(self.request("/patch/" + retry["id"])[1], patch[1])
        self.assertEqual(git(src, "status", "--porcelain"), b"")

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
        def echo(_source, _base, _mode, text, *, stop):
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
