"""Run one reviewed brief in a fresh, local snapshot. No web-facing paths or flags."""

import os
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from pathlib import Path

TIMEOUT = 900
MAX_PATCH = 4_000_000
MAX_REPLY = 128_000
MAX_PREVIEW = 80_000
WINDOWS_SANDBOXES = ("mxc", "elevated", "unelevated")
DEMO_BRIEF = (
    "Make greeting(name) trim surrounding spaces and greet blank names as Guest."
)
DEMO_NEXT = "Keep the greeting fix and add tests for blank and padded names."
DEMO_TEST = """import unittest

from greet import greeting


class Greetings(unittest.TestCase):
    def test_blank(self):
        self.assertEqual(greeting("  "), "Hello, Guest")

    def test_padded(self):
        self.assertEqual(greeting("  Ada "), "Hello, Ada")
"""
SAMPLE = 'def greeting(name):\n    return "Hello, " + name\n'
FIX = 'def greeting(name):\n    return "Hello, " + (name.strip() or "Guest")\n'


class RunError(Exception):
    pass


def git(folder, *args, stdout=subprocess.PIPE, data=None):
    # Inherited repository overrides could redirect an operation to the user's index.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
    env.update(
        GIT_TERMINAL_PROMPT="0",
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_NO_REPLACE_OBJECTS="1",
    )
    result = subprocess.run(
        [
            "git",
            "-c",
            "core.autocrlf=false",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=" + os.devnull,
            *args,
        ],
        cwd=folder,
        stdin=subprocess.DEVNULL if data is None else None,
        input=data,
        env=env,
        stdout=stdout,
        stderr=subprocess.PIPE,
        timeout=120,
        check=False,
    )
    if result.returncode:
        raise RunError("Git failed. " + result.stderr.decode("utf-8", "replace")[-650:])
    return result.stdout


def git_head(folder):
    return git(folder, "rev-parse", "--verify", "HEAD^{commit}").decode("ascii").strip()


def check_patch(source, base, patch):
    """Read the worktree on request. Never pass paths or Git diagnostics to the desk."""
    if source is None:
        with tempfile.TemporaryDirectory(prefix="briefpatch-check-") as root:
            sample = Path(root) / "sample"
            prepare_demo(sample)
            return check_patch(sample, git_head(sample), patch)
    if git_head(source) != base:
        return "moved"
    dirty = git(
        source,
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=normal",
        "--ignore-submodules=all",
    )

    def applicable(*, crlf=False, reverse=False):
        # Per-command overrides only. Every invocation is a dry run.
        config = ["-c", "core.autocrlf=true"] if crlf else []
        direction = ["--reverse"] if reverse else []
        try:
            git(
                source,
                "--no-optional-locks",
                *config,
                "apply",
                "--check",
                *direction,
                "-",
                data=patch,
            )
            return True
        except RunError:
            return False

    if applicable():
        result = "dirty" if dirty else "clean"
    elif applicable(crlf=True):
        result = "crlf"
    elif applicable(reverse=True) or applicable(crlf=True, reverse=True):
        result = "reverse"
    else:
        result = "rejected"
    return result if git_head(source) == base else "moved"


def codex_command(executable, mode, output):
    if mode not in {"review", "patch"}:
        raise RunError("Unsupported run mode")
    sandbox = "read-only" if mode == "review" else "workspace-write"
    return [
        *executable,
        "exec",
        "--ignore-user-config",
        "--ephemeral",
        "--sandbox",
        sandbox,
        "--output-last-message",
        str(output),
        "-",
    ]


def installed_codex():
    # Batch launchers would cause a shell to parse arguments on Windows.
    path = shutil.which("codex.exe" if os.name == "nt" else "codex")
    if path:
        return [str(Path(path).absolute())]
    if os.name == "nt":
        shim = shutil.which("codex.cmd")
        node = shutil.which("node.exe")
        if shim and node:
            cli = Path(shim).parent / "node_modules/@openai/codex/bin/codex.js"
            if cli.is_file():
                return [node, str(cli.resolve())]
    raise RunError("Install the official Codex CLI and make it available on PATH.")


def configure_cli(executable, windows_sandbox=None):
    """No interactive approvals from a detached process. No implicit sandbox fallback."""
    command = [*executable, "-a", "never"]
    if windows_sandbox:
        if os.name != "nt" or windows_sandbox not in WINDOWS_SANDBOXES:
            raise RunError("Unsupported Windows sandbox.")
        command.extend(["-c", "windows.sandbox=" + windows_sandbox])
    return command


def scratch_parent():
    # A Windows service or remote shell may inherit the system's Windows\Temp.
    # Prefer the user's private temporary folder for the clone and reply.
    if os.name == "nt" and os.environ.get("LOCALAPPDATA"):
        temp = Path(os.environ["LOCALAPPDATA"]) / "Temp"
        if temp.is_absolute() and temp.is_dir():
            return temp
    return None


def check_stop(stop):
    if stop is not None and stop.is_set():
        raise RunError("Run cancelled.")


def stop_process(proc):
    """Best effort for children. Target only the CLI started by this worker."""
    if proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            taskkill = Path(os.environ["SystemRoot"]) / "System32" / "taskkill.exe"
            subprocess.run(
                [str(taskkill), "/PID", str(proc.pid), "/T", "/F"],
                capture_output=True,
                timeout=10,
                check=False,
            )
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.TimeoutExpired):
        pass
    finally:
        if proc.poll() is None:
            proc.kill()


def communicate(proc, prompt, stop):
    # A CLI may stall before reading a large prompt. Watch from another thread
    # so cancellation and the deadline also cover a blocked stdin write.
    finished = threading.Event()
    expired = threading.Event()
    deadline = time.monotonic() + TIMEOUT

    def watch():
        while not finished.wait(0.15):
            if stop is not None and stop.is_set():
                break
            if time.monotonic() >= deadline:
                expired.set()
                break
        else:
            return
        stop_process(proc)

    monitor = threading.Thread(target=watch)
    monitor.start()
    try:
        proc.communicate(prompt.encode("utf-8"))
    finally:
        finished.set()
        monitor.join()
        if proc.poll() is None:
            stop_process(proc)
        proc.wait()
    check_stop(stop)
    if expired.is_set():
        raise RunError("Codex exceeded its 15 minute time limit.")


def run_cli(executable, checkout, mode, brief, continuing=False, stop=None):
    prompt = (
        "Work in this temporary Git snapshot. "
        + (
            "Review only. Do not modify files. "
            if mode == "review"
            else "Make the requested edits and run relevant local checks. "
        )
        + (
            "A prior patch has been applied in this snapshot. Review git diff HEAD "
            "and keep those changes unless the task requests otherwise. "
            if continuing
            else ""
        )
        + "Do not commit, push, change Git settings, contact other services, "
        "read secrets or access files outside this snapshot. "
        "Summarize what you verified, tests and remaining issues, without secrets.\n\n"
        "Reviewed task:\n" + brief
    )
    output = checkout.parent / "reply.txt"
    env_names = (
        "PATH",
        "SystemRoot",
        "WINDIR",
        "USERPROFILE",
        "HOME",
        "TEMP",
        "TMP",
        "TMPDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "PATHEXT",
        "COMSPEC",
        "LANG",
        "LC_ALL",
        "CODEX_HOME",
        "OPENAI_API_KEY",
        "CODEX_API_KEY",
        "HTTPS_PROXY",
        "HTTP_PROXY",
        "NO_PROXY",
        "SSL_CERT_FILE",
    )
    env = {name: os.environ[name] for name in env_names if name in os.environ}
    scratch = checkout.parent / "scratch"
    scratch.mkdir()
    env.update(TEMP=str(scratch), TMP=str(scratch), TMPDIR=str(scratch))
    check_stop(stop)
    proc = subprocess.Popen(
        codex_command(executable, mode, output),
        cwd=checkout,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.name != "nt",
    )
    communicate(proc, prompt, stop)
    if proc.returncode:
        raise RunError(
            f"Codex exited with status {proc.returncode}. "
            "Check codex login status, CLI flags and sandbox support."
        )
    if output.is_symlink() or not output.is_file() or output.stat().st_size > MAX_REPLY:
        raise RunError("No valid final message. Limit is 128 KB.")
    return output.read_text(encoding="utf-8").strip()


def prepare_demo(folder):
    folder.mkdir()
    git(folder, "init", "-q")
    (folder / "greet.py").write_bytes(SAMPLE.encode())
    git(folder, "add", "greet.py")
    git(
        folder,
        "-c",
        "user.name=Demo",
        "-c",
        "user.email=demo@example.invalid",
        "commit",
        "-qm",
        "Starter",
    )


def snapshot(folder, source, base):
    # A local file transport, with no shared refs or hard links. No upstream is kept.
    git(
        folder.parent,
        "-c",
        "protocol.file.allow=always",
        "clone",
        "--no-local",
        "--no-checkout",
        "--single-branch",
        "--depth=1",
        "--no-tags",
        "--",
        str(source),
        str(folder),
    )
    if git_head(folder) != base:
        raise RunError("HEAD moved. Reload the desk before reviewing the next run.")
    git(folder, "remote", "remove", "origin")
    git(folder, "checkout", "-q", "--detach", base)


def changes(folder, base):
    # Intent-to-add includes untracked, non-ignored files, without staging contents.
    git(folder, "add", "-N", "--", ".")
    with tempfile.TemporaryFile() as out:
        git(
            folder,
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--binary",
            base,
            "--",
            ".",
            stdout=out,
        )
        if out.tell() > MAX_PATCH:
            raise RunError("Patch exceeds 4 MB. Narrow the brief and retry.")
        out.seek(0)
        return out.read()


def round_preview(folder, before):
    """Show what happened to the replayed tree. Never offer this as a patch."""
    with tempfile.TemporaryFile() as out:
        git(
            folder,
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            before,
            "--",
            ".",
            stdout=out,
        )
        out.seek(0)
        raw = out.read(MAX_PREVIEW + 1)
    lines = raw[:MAX_PREVIEW].split(b"\n")
    return {
        "text": b"\n".join(lines[:1600]).decode("utf-8", "replace"),
        "shortened": len(raw) > MAX_PREVIEW or len(lines) > 1600,
    }


def execute(source, base, mode, brief, executable=None, *, prior=b"", stop=None):
    check_stop(stop)
    if prior and mode != "patch":
        raise RunError("Only patch mode can continue from a patch.")
    with tempfile.TemporaryDirectory(
        prefix="briefpatch-", dir=scratch_parent()
    ) as root:
        folder = Path(root) / "snapshot"
        if source is None:
            if brief != (DEMO_NEXT if prior else DEMO_BRIEF):
                raise RunError("Demo uses fixed tasks. Restore the example brief.")
            prepare_demo(folder)
            base = git_head(folder)
        else:
            snapshot(folder, source, base)
        check_stop(stop)
        if prior:
            # Only replay bytes from the relay's retained job. Staging also
            # preserves new files if a later edit changes .gitignore.
            try:
                git(folder, "apply", "--index", "-", data=prior)
                # Capture staged bytes before the model can change the index.
                # This writes a tree object in the disposable clone only.
                before = git(folder, "write-tree").decode("ascii").strip()
            except RunError:
                raise RunError(
                    "Prior patch could not be replayed. No task ran."
                ) from None
        if source is None:
            if prior:
                if (folder / "greet.py").read_bytes() != FIX.encode():
                    raise RunError("Missing sample greeting fix.")
                (folder / "test_greet.py").write_bytes(DEMO_TEST.encode())
                reply = "Demo · Kept the greeting fix and added two tests in test_greet.py. Save just the combined patch and run python -m unittest."
            elif mode == "patch":
                (folder / "greet.py").write_bytes(FIX.encode())
                reply = "Demo · Updated greeting() in greet.py. Names are trimmed and empty input becomes Guest. Review the patch before applying it."
            else:
                reply = "Demo · greeting() uses the raw name. Blank input produces an empty greeting. Trim the name and fall back to Guest."
        else:
            reply = run_cli(
                executable or configure_cli(installed_codex()),
                folder,
                mode,
                brief,
                continuing=bool(prior),
                stop=stop,
            )
        check_stop(stop)
        patch = changes(folder, base)
        check_stop(stop)
        if mode == "review" and patch:
            raise RunError("Unexpected edits during review. Snapshot discarded.")
        # The fixture commit is created anew on each run and its timestamp varies.
        result = {
            "reply": reply,
            "base": base if source is not None else "demo",
            "patch": patch,
        }
        if prior:
            try:
                result["round"] = round_preview(folder, before)
            except (RunError, OSError, subprocess.TimeoutExpired):
                # Losing this optional view must not discard a valid combined patch.
                result["round"] = None
            check_stop(stop)
        return result
