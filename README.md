# BriefPatch

Send a selected Gemini plan to Codex, inspect a Git patch, and edit the reply before bringing it back to your chat. Works with a browser selection or text pasted from a desktop app.

A fresh shallow clone of the current commit keeps the experiment separate from your working tree. Review is the default. Patch generation requires a switch on the local relay and a choice in the desk.

[中文使用说明](GUIDE.zh-CN.md) · [How the runner works](runner.py) · [Protocol and limits](#protocol-and-limits)

![Two rounds in the demo. Fix greeting, add tests, save one combined patch and review the text before sending it back.](rounds.svg)

## Try the offline example

You need Git and Python 3.9 or newer. No pip packages or model account are needed for the demo.

```sh
git clone https://github.com/dingjing-cs/briefpatch.git
cd briefpatch
python relay.py --demo
```

Open [the local desk](http://127.0.0.1:47291/), paste the pairing key from your terminal, and select **Run example → Changes**. The fixed demo edits a temporary Python function and generates a real patch with Git.

```diff
 def greeting(name):
-    return "Hello, " + name
+    return "Hello, " + (name.strip() or "Guest")
```

Choose **Check against sample** to try the patch in a fresh copy. Then click **Continue from this patch → Run second example**. Open **This round** to see the new tests in `test_greet.py`. Switch to **Changes** to see both `greet.py` and `test_greet.py` in one patch. Switch languages in the header at any time. Stop the relay with Ctrl+C before switching to a real project.

## Work on a project

Install the [Codex CLI](https://developers.openai.com/codex/cli/) and authenticate locally. Confirm that `codex exec --help` supports `--ignore-user-config`, `--ephemeral`, `--sandbox` and `--output-last-message`. Try [the command check](#check-the-cli-before-a-live-run) first, especially on Windows. A live run uses your Codex account or API quota. The relay needs the root directory of a trusted Git checkout with a commit.

```sh
python relay.py --repo "/path/to/project" --allow-patch
```

Omit `--allow-patch` to enforce review-only runs. If your system uses `python3`, substitute that command.

1. In Gemini, ask for a plan and acceptance criteria. Paste the relevant part into the desk, or use the optional extension below.
2. Verify the repository and revision displayed at the top. Remove anything you do not want sent to Codex. Choose **Review only** or **Generate a patch**, then **Send to Codex**.
3. Inspect **Codex reply** and **Changes**. Edit the reply, then copy it to your chat. The extension can also insert an unsent draft in the original Gemini tab. Neither path posts a message.
4. Under **Changes**, select **Check against checkout**. The relay checks the current revision and working tree. It distinguishes a clean check from local edits, a moved HEAD and a failed check. It also flags possible line-ending differences and changes that may already be present.
5. Save the patch if you want it. Inspect the full file, especially binary changes. From a clean checkout at the displayed revision, check it again before applying.

```sh
git apply --stat /path/to/briefpatch.patch
git apply --check /path/to/briefpatch.patch
git apply /path/to/briefpatch.patch
```

Substitute the downloaded filename, which includes a short run ID. Demo patches apply only to the sample.

The optional check runs [git status with optional locks disabled](https://git-scm.com/docs/git-status#_background_refresh) and [git apply --check](https://git-scm.com/docs/git-apply) on the relay machine. Local changes include unrelated staged, unstaged or visible untracked files. Ignored files and submodule status are excluded from that indicator. The relay disables global Git configuration and hooks.

The first check disables automatic line-ending conversion. If that fails, a second dry run enables [core.autocrlf](https://git-scm.com/docs/git-config) for that command only. When both fail, the relay tests the reverse direction with and without conversion. A reverse match is a clue that the patch may already be present. Inspect the files before trying again. Neither diagnostic is a clean result. These checks leave your files, Git index and saved configuration untouched. Your own Git settings may differ. Results can become stale, and a successful check says nothing about whether the code works.

### Review one file in a large patch

Open **Changes** after the second demo run. Select `test_greet.py` in **Preview**. You can read just the tests while keeping the function fix in the same patch. Switch back to **Combined patch** to see both files. **Check**, **Save patch** and **Continue from this patch** always operate on the entire combined patch.

The desk finds file headers in the full download before limiting each view to 80,000 characters and 1,600 lines. This lets you inspect later files when the combined preview stops early. Binary payloads are hidden in the preview and kept in the download. A warning stays visible when a different file includes binary data. The menu lists up to 500 Git diff sections and can show quoted paths or both sides of a rename. It is a reading aid. Check the full patch locally before using it.

## Continue a patch

Suppose the first run fixes a bug and Gemini suggests one more test. Review the full patch, downloading it if the preview is shortened. Only reuse changes you trust, especially new scripts, configuration and repository instructions.

1. In the **same desk**, choose **Changes → Continue from this patch**. Check the short run ID above the brief. Paste the new instruction. Use **Remove patch** to go back to a fresh task.
2. Confirm the follow-up. The relay replays the selected patch in a fresh copy of the same commit, then asks Codex to work there. The old conversation, shell session and edited reply are left behind. A new tab opened from Gemini always starts independently.
3. Check **This round** for edits since the selected parent. For example, if the first run added a file and the second deleted it, the deletion appears here. The combined patch omits that file entirely.
4. Go to **Changes** to check and save the combined diff against the original commit. Apply just the last patch once. **No net changes** means Git sees none of the prior edits left in the final diff. **Unchanged** means the patch bytes match the previous run.

For a follow-up, the relay records the Git tree immediately after replaying the parent in the disposable clone. It compares the final files against that tree, even if the CLI has staged changes. This round's preview is read-only. It can show removed text, reports binary changes without binary payloads and may be shortened. If there is no difference, the tab stays hidden. If the comparison fails after generating the combined patch, the desk reports it separately and the patch remains available.

Only a retained patch from this relay can be used. A missing run, moved commit or failed replay stops the follow-up before Codex starts. Keep copies of any results you need.

### Go back to a working patch

If a follow-up failed or you stopped it, use **Recover this tab’s run** to request the earlier patch. Check the short ID. If the follow-up completed, even if it removed every change, choose **Previous run** below the result. In the two-round demo, this takes you back to just the function fix. **Newer run** brings back the result with tests.

Switching runs fetches the named result and its patch from the relay. It starts no job, inserts no Gemini draft and asks before discarding edits to a reply. An expired result leaves your current view available. The brief on the left stays editable for real projects. Check it before starting a task. The relay does not restore the old instructions.

To try a different approach, open **Changes** on the earlier run and choose **Continue from this patch**. The desk hides history while a patch is attached. Use **Remove patch** to navigate again. Starting a job clears the path forward, as does refreshing or disconnecting. These links follow just the current chain. Other tabs also use the four shared slots and can cause an earlier result to expire.

## Optional Chrome extension

In Chrome 109+ open `chrome://extensions`, enable Developer mode and choose **Load unpacked**. Pick this repository folder, which contains [manifest.json](manifest.json). Select text on `https://gemini.google.com/`, right-click, and choose **Review in BriefPatch**. The extension opens the desk with that selection. The toolbar icon opens a blank desk.

### Bring a second selection to an open patch

1. In a desk opened from an existing Gemini conversation, review **Changes → Continue from this patch**. Leave the new brief empty and choose **Receive next Gemini selection**.
2. In the original Gemini tab and conversation, select the next instruction. Choose **Review in BriefPatch** again. The waiting desk fills the brief once and keeps the prior patch and editable reply on screen. Check the short patch ID and selected text.
3. Edit the brief as needed. **Send follow-up to Codex** still requires your confirmation.

Only the most recent waiting desk can receive a selection. It checks both the tab ID and full conversation URL. Typing, detaching, disconnecting or waiting ten minutes cancels the request. A selection with no matching receiver opens an independent desk. You can always paste instead.

The extension uses [internal messages](https://developer.chrome.com/docs/extensions/develop/concepts/messaging) and a temporary session entry containing a random request ID, a tab number and an expiry time. No Gemini page is monitored. The menu rejects selections over 16,000 UTF-16 code units. A longer manual paste stays editable with sending disabled. Some editors or browser selection menus may change formatting, so inspect code blocks and line breaks before sending.

### Return a draft

After a run started from a selection in an existing Gemini thread, edit the reply and click **Insert draft**. Confirm to share the visible text with that page. Gemini can read it as soon as it is inserted. Check the text, formatting and recipient in Gemini before you press Send. The extension does not attach the patch.

This is experimental. It checks the original tab and full URL, then looks for one visible, empty editor. It stops if you switched threads, started typing, or the page layout is unfamiliar. Use **Copy reply** for manual paste if needed. Check the editor first if insertion could not be verified. New chats, pasted tasks, restored results and the demo support copy only.

The helper checks the editor again after focusing it. Multiple blank paragraphs count as an existing draft. Hidden or disabled fields and replies above a textarea's character limit also stop insertion. If the page replaces the field or changes the text during insertion, the helper asks you to inspect the page. It never retries. A page can still change later.

The extension uses [context menus](https://developer.chrome.com/docs/extensions/reference/api/contextMenus) for selected text, [session storage](https://developer.chrome.com/docs/extensions/reference/api/storage) for the pending selection, tab reference and current key, and a loopback host permission for relay requests to port 47291. The context menu grants temporary [activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) access. Only the confirmed return step uses [scripting](https://developer.chrome.com/docs/extensions/reference/api/scripting) to run [the editor helper](draft.js) once. No permanent Gemini host permission, transcript watcher or cookie access is needed.

## Stop a run

While the CLI is running, choose **Stop run** and check the short run ID in the confirmation. Wait for **Stopped**. A stop request applies only to that run. A second job cannot start while the relay waits for the first worker to exit. If the result was already saved before the request arrived, the desk shows the completed result.

Stopping discards this round's reply and patch. When you stop a follow-up, the earlier patch can still be recovered if it remains in the relay. Closing a tab or disconnecting leaves a job running. A paired desk can load the latest run, check its ID and request a stop.

The relay asks the local CLI process tree to exit. A Git operation in progress may finish first. Detached processes can outlive the CLI. Stopping cannot recall context already sent, undo provider usage or guarantee a remote request has ended. Use `python -B smoke_cli.py --check-stop` to exercise a stop during a simulated local response, then verify that a fresh run works. This starts and terminates a dedicated test CLI in an isolated sample.

## Recover interrupted work

If polling stops after the relay accepts a job, click **Recover this tab’s run**. Recovery only reads the saved result. It will not start Codex again. A fresh desk can also **Load latest run from this relay**. Check the run ID, mode and commit before using any output. Replies you edited locally cannot be restored from the relay.

Each paired tab can read results on that relay. A new Gemini selection does not load an unrelated response. Recovered patches at the current commit can be used for follow-ups, with draft insertion disabled. If a submission was interrupted before a run ID appeared, check the latest result in a fresh desk before submitting again.

## Protocol and limits

The stop endpoint requires the same pairing key as other job requests. If `GET /info` advertises `canCancel`, send only the active run's 32-character hexadecimal `id` as a JSON object to `POST /cancel`. A 202 response means stop requested. Keep polling the same result until its status is `cancelled`. A stale or finished run returns 409. Multiple paired desks share the ability to stop that run.

- The Python server binds to IPv4 loopback. Its static files are public locally. API requests need the random pairing key as a bearer token. Do not port-forward this service or share the key. Restart to rotate it. Disconnect clears the key in the current page and extension session, but cannot revoke other open tabs.
- The desk fetches `GET /info`, then posts `brief`, `mode` and `base` to `POST /run`. Only patch mode accepts an optional `parent` run ID. No path, patch contents or CLI flags can be supplied by the page. One job runs at a time. The desk polls `GET /result/{id}` and retrieves raw patch bytes from `GET /patch/{id}`. `GET /latest` retrieves the latest run on request. Keep the relay and extension on the same version.
- The relay holds the four most recent runs in memory, including any active run. Starting a fifth evicts the oldest. Each desk saves a recovery ID in tab session storage when available. Disconnect clears that tab's reference. Closing a tab does not cancel a task. Stop the relay to clear its in-memory results. Save patches and local edits separately.
- On request, `GET /check/{id}` checks the retained patch for that run. It only accepts the run ID and returns that ID plus a short status. File contents, paths and Git diagnostics from the working tree stay off the page. A check does not start Codex.
- A follow-up result may contain `round` with a UTF-8 text preview and a `shortened` flag. The relay takes at most 80,000 bytes and 1,600 lines for this preview. It is retained with that run and can be read by paired desks. Only the cumulative patch is downloadable or reusable.
- [Codex exec](https://developers.openai.com/codex/noninteractive/) receives the brief via standard input and writes its last message to a temporary file. Review requests the read-only sandbox. Patch mode requests workspace-write. The relay does not load user config or enable full access. It removes the clone's remote and never applies a patch to your original checkout.
- **Use trusted inputs.** A clone is a working copy, not a virtual machine. Codex can process committed content, including repository instructions, and send context to its provider. Never use a repository containing secrets. The CLI sandbox, filesystem permissions and host environment still matter. Keep the relay on a single-user machine.
- The snapshot omits uncommitted changes, submodule contents, initialized LFS assets and build dependencies. Git ignores new ignored files. The CLI timeout is 15 minutes. Results are held in memory with limits of 16,000 brief characters, 128 KB of response and 4 MB of patch. The browser previews at most 80,000 characters and 1,600 lines.
- If pairing fails, check the terminal and use the new key after a restart. For a failed Codex process check `codex login status`, supported flags and sandbox availability. A custom provider set only in the user config will not be loaded.

## Check the CLI before a live run

```sh
python -B smoke_cli.py
python -B smoke_cli.py --check-tools
```

Both tests start a temporary HTTP desk and a local Responses server. The installed Codex CLI runs with a temporary home. The desk receives a task and returns its result using the same routes as the browser. No online model or Gemini session is involved.

The first test checks prompt transport and replies. Both rows should say `0 patch bytes`. The second asks the CLI to read a fixture, create a text file and append a line in a follow-up run. It requires a supported shell tool. Look for three successful rows. The review should have zero bytes. The patch and follow-up should both have nonzero counts. The test checks each download against its base and applies it in a fresh temporary copy.

On Windows, check the [official sandbox guide](https://learn.chatgpt.com/docs/windows/windows-sandbox). The relay skips saved user configuration and requests no interactive approvals. You can explicitly select a supported Windows sandbox implementation for a run with `--windows-sandbox` on **both** commands below. Use a backend already available and permitted on your device. There is no automatic fallback.

```powershell
python -B smoke_cli.py --check-tools --windows-sandbox mxc
python relay.py --repo "D:\work\example" --allow-patch --windows-sandbox mxc
```

The other choices are `elevated` for provisioned systems and `unelevated` for the legacy restricted token. The latter has weaker network isolation and cannot enforce denied read paths. Use only trusted inputs. On one Windows test host with CLI 0.180.0-alpha.5.1, the default transport passed but commands reported approval errors. The explicit restricted-token check passed all three steps. This is a local compatibility result. If the check fails, resolve the sandbox or CLI issue before using real files.

## Development

```sh
python -B -m unittest -v
node --test test_selection.cjs test_desk.cjs
```

The Python suite runs real temporary Git operations and a stand-in CLI. The optional Node 20+ suite checks the extension against a fake Chrome API and simulated editors. It also covers two waiting desks, competing selections, expiry, interrupted polling, mismatched IDs and late replies after disconnect. It cannot check the current Gemini layout.

For a live test, start with a tiny repository and ask for one documented change. Confirm that the original working tree is untouched and that the downloaded patch passes `git apply --check`.

### Try the editor checks in Chrome

[The optional lab](editor_lab.py) runs the draft helper inside a local test page. It uses real textareas and [Quill](https://quilljs.com/docs/quickstart) with a simulated conversation URL. No Gemini login, extension or Codex account is needed. Use a fresh directory outside this repository for the test dependency.

```sh
npm install --prefix ../briefpatch-editor-check --ignore-scripts --no-save --no-audit --no-fund quill@2.0.3
python -B editor_lab.py ../briefpatch-editor-check/node_modules/quill/dist
```

Open the printed loopback URL. Keep the tab visible while the editor cycles through [40 fixtures](test_editors.js). Look for **40 / 40** and **submissions 0**. Stop the lab with Ctrl+C. Quill is only a test dependency. The extension itself bundles no editor.

The examples include indented code, empty paragraphs, a field that disappears during input, and a page that adds another editor on focus. The lab waits two animation frames and compares editor values, treating CRLF as LF and nonbreaking spaces as spaces. A **check** result means one write was attempted but the page changed. A passing case verifies that the helper reported uncertainty. These checks do not exercise Gemini's current DOM, Chrome extension permissions or server-side draft storage.

Issues with a minimal reproduction are welcome. Include the OS and CLI versions and remove any keys, proprietary files and private conversations.

MIT licensed. Independent project, unaffiliated with Google or OpenAI.
