---
name: run-extension-host
description: Launch and drive the edit-html-wysiwyg VS Code extension in a real Extension Development Host, and read the webview's live console/DOM. Use when asked to run this extension, screenshot its preview, or inspect the webview's console output or DOM state.
---

The "app" here is not a standalone process — it's a VS Code Extension
Development Host window (a real VS Code/Electron instance) hosting this
extension's WebviewPanel (the HTML preview) and WebviewView (the sidebar).
For agent/automated use, drive it via the Playwright-over-CDP REPL at
`.claude/skills/run-extension-host/driver.mjs`.

All paths are relative to the project root (`c:\Users\markm\edit-html-wysiwyg`).

**Platform note:** this has only been built and driven on Windows
(win32/arm64). The driver invokes `bin\code.cmd`, not `Code.exe` directly —
see Gotchas.

## Prerequisites

```powershell
npm install                # installs playwright-core (devDependency)
npm test                   # first run only — downloads the VS Code test
                            # archive into .vscode-test/, needed by the driver
```

## Run (agent path)

```powershell
node .claude/skills/run-extension-host/driver.mjs
```

This starts a REPL on stdin. Type `launch`, wait for `launched.`, then
drive it with the commands below. One `launch` gets you a live CDP
connection into the running Extension Development Host; subsequent
commands reuse it — no relaunching between commands.

Wrap in tmux for interactive/background use:

```bash
tmux new-session -d -s exthost -x 200 -y 50
tmux send-keys -t exthost 'node .claude/skills/run-extension-host/driver.mjs' Enter
timeout 20 bash -c 'until tmux capture-pane -t exthost -p | grep -q "driver>"; do sleep 0.2; done'
tmux send-keys -t exthost 'launch' Enter
timeout 30 bash -c 'until tmux capture-pane -t exthost -p | grep -q "launched"; do sleep 0.2; done'
tmux send-keys -t exthost 'command Start Webview Modifier Preview' Enter
tmux send-keys -t exthost 'webview' Enter
tmux send-keys -t exthost 'ss preview' Enter
tmux capture-pane -t exthost -p
```

Screenshots land in `C:\Windows\Temp\wysiwyg-shots\` (override:
`SCREENSHOT_DIR`). Then actually look at the screenshot — a blank or
onboarding-dialog frame means the flow didn't reach the real UI.

### Typical flow to reach the webview

```
launch
command Start Webview Modifier Preview
webview
eval document.title
dblclick-text <some leaf-node text in the page>
console
ss my-screenshot
quit
```

### Commands

| command | what it does |
|---|---|
| `launch [relPath]` | spawn a scratch Extension Development Host (default file: `demo/index.html`), connect over CDP, dismiss first-run onboarding |
| `ss [name]` | screenshot the main workbench window → `<SHOT_DIR>/<name>.png` |
| `command <name>` | run a Command Palette command (`Ctrl+Shift+P` → type → Enter) |
| `open <relPath>` | Quick Open a file (`Ctrl+P` → type → Enter); focuses that editor tab |
| `webview` | find this session's webview outer frame + content child frame (polls ~8s) |
| `eval <js>` | evaluate an expression inside the webview content frame, print JSON |
| `dblclick-text <substring>` | dispatch a real `dblclick` on the first leaf DOM node containing `<substring>`, inside the webview content frame |
| `frames` | list all frames currently attached to the main page |
| `console` | print captured `console.*` lines from every frame (main window + webview) since `launch` |
| `quit` | close the CDP connection and force-kill this run's scratch Code.exe process tree |
| `help` | list commands |

## Run (human path)

Press F5 in VS Code (or Run → Start Debugging) with this project open —
launches a normal (non-scratch, visible) Extension Development Host using
your own profile. Useful for eyeballing things; not scriptable.

[or, to manually use the skill]:
First start the REPL itself: node .claude/skills/run-extension-host/driver.mjs (run from the project root).
At the driver> prompt, type launch and press Enter — the [relPath] in the docs just means the argument is optional, not literal brackets to type. So:
launch by itself opens the default, demo/index.html.
launch demo/SACCprop07.htm opens that specific file instead.
Wait for it to print launched. workbench url: ... before typing your next command (command Start Webview Modifier Preview, webview, etc.).

## Gotchas

- **`Code.exe` directly rejects VS Code's own CLI flags.** Electron's own
  switch parser intercepts `--extensionDevelopmentPath` etc. and errors
  with "bad option" before VS Code's CLI logic ever sees them. Always
  launch via `.vscode-test\vscode-*-archive-*\bin\code.cmd`, which sets
  `ELECTRON_RUN_AS_NODE=1` and runs `Code.exe` against `out/cli.js`.
  `spawn(...)` needs `{ shell: true }` to run a `.cmd` file on Windows.

- **A fresh CDP connection can't see frames from a previous session.**
  `page.frames()` only returns frames created since you connected — even
  if a webview panel is still visibly open onscreen from an earlier
  `launch`. Always do `launch` → `command` → `webview` → `eval`/etc. in one
  continuous driver process; never expect to reconnect and rediscover a
  webview created before this connection existed.

- **The webview's real content is a *child* frame, not the outer one.**
  `page.frames()` finds a `vscode-webview://.../index.html` wrapper frame
  first; the actual instrumented HTML is in `webviewOuter.childFrames()[0]`.
  The `webview` command handles this split automatically — always use
  `webviewContent` (what `eval`/`dblclick-text` operate on), not the outer
  frame.

- **First-run onboarding blocks all keyboard input on a clean profile.**
  A fresh `--user-data-dir` triggers two separate first-run mechanisms:
  1. `workbench.startupEditor` defaults to `"welcomePage"` → an extra
     editor tab. `launch` pre-seeds `settings.json` with
     `{"workbench.startupEditor": "none"}` before ever spawning Code, so
     this tab never opens.
  2. A **separate** "Welcome to VS Code / Sign in to use GitHub Copilot"
     *modal dialog* (2–3 steps: sign-in prompt → "Build with AI Agents" →
     possibly more) — unaffected by `startupEditor`, renders
     asynchronously ~1–2s after connecting, and swallows all keyboard
     input (`Ctrl+Shift+P` silently does nothing) until dismissed. `launch`
     handles this with a bounded poll-and-click loop matching visible
     button text (`Continue without Signing In`, `Get Started`, etc.). If
     a future VS Code version adds a step with new button text, the wizard
     will get stuck — add its button text to `PROCEED_TEXTS` in `driver.mjs`.
     A screenshot (`ss`) immediately after `launch` is the fastest way to
     diagnose this if `webview` mysteriously can't find anything.

- **Killing scratch Code.exe processes via a single shelled-out
  PowerShell `-Command` string is fragile on Windows.** `execSync` goes
  through `cmd.exe`, so a quoted PowerShell filter has to survive *two*
  layers of shell parsing (cmd.exe, then PowerShell) — this silently
  mangled the filter so it matched nothing, `quit` claimed success while
  leaving the whole process tree running, and a later `launch`'s
  `waitForCdp()` would then attach to that stale leftover instance instead
  of the new one (symptom: `webview` or `command` behaving as if run
  against the wrong/old window). Fixed by writing the kill filter to a
  real `.ps1` file and invoking it via `execFileSync` with an argument
  array — no shell, no escaping. `launch` also defensively kills anything
  under `SHOT_DIR` before spawning, as a clean-slate guarantee.

- **`/dev/stdin` doesn't exist on Windows.** The Linux/xvfb Electron
  pattern of protecting the REPL's stdin via
  `fs.createReadStream(null, {fd: fs.openSync('/dev/stdin', 'r')})` throws
  `ENOENT` here. Not needed anyway: this driver never spawns Code.exe as
  a child with inherited stdio (`stdio: 'ignore'`), so nothing contends
  for `process.stdin` — the driver uses it directly.

- **Prefer `dispatchEvent` inside the frame over `page.mouse` coordinate
  clicks for webview content.** Coordinate math across an iframe boundary
  is fragile and requires screenshot pixel math to get right.
  `dblclick-text` instead finds the target element by `textContent` and
  calls `el.dispatchEvent(new MouseEvent('dblclick', ...))` directly —
  exact, and reliably triggers the extension's real event listeners.

- **`dblclick-text` only matches leaf DOM nodes** (`children.length === 0`)
  so it doesn't grab an ancestor `<p>` wrapping several inline elements.
  If your target text is inside a nested inline element (e.g. `<b>` inside
  a `<p>`), match a substring unique to that inner element, not the whole
  sentence.

- **`command` can pop a "Select HTML file(s) to preview" QuickPick** instead
  of opening the preview directly if a webview panel (not a text editor)
  currently has focus — e.g. re-running a command after a previous
  `webview` interaction. Either dismiss it (`Escape`) and run `open
  <relPath>` before `command`, or select the intended file(s) from the
  list.

## Troubleshooting

- **`No .vscode-test/vscode-*-archive-*/bin/code.cmd found`:** run
  `npm test` once first — it downloads the pinned VS Code build.
- **`CDP endpoint on :9222 never came up`:** check for a leftover Code.exe
  already holding port 9222 (`Get-CimInstance Win32_Process -Filter
  "Name='Code.exe'"`); `launch` should already defensively kill these, but
  a process that ignores `Stop-Process -Force` (rare) can still hold it.
- **`webview` finds nothing after polling:** take a screenshot (`ss`)
  immediately — almost always either (a) the first-run onboarding dialog
  is still up with an unrecognized button label, or (b) `command Start
  Webview Modifier Preview` popped the file picker instead of opening the
  preview directly (check the screenshot for a QuickPick and select the
  file, or `Escape` it and focus a text editor tab first).
- **Orphaned scratch processes/directories:** `quit` kills only this run's
  scratch instance; if a driver process is killed externally without
  calling `quit`, check for leftovers with `Get-Process Code` and clean
  `C:\Windows\Temp\wysiwyg-shots\vscode-scratch-*` manually.
