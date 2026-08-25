// REPL driver for the edit-html-wysiwyg VS Code extension's Extension
// Development Host. Run on Windows (this project has only been driven on
// win32/arm64 — see SKILL.md Gotchas for what's platform-specific).
//
// Designed for agents: wrap in tmux/background shell, send-keys commands,
// capture output. One `launch` gets you a live CDP connection into the
// running Extension Development Host; subsequent commands drive it and
// inspect the webview's console/DOM without relaunching.

import { chromium } from 'playwright-core';
import { spawn, execFileSync } from 'node:child_process';
import * as readline from 'node:readline';
import * as fs from 'node:fs';
import * as path from 'node:path';

const PROJECT_ROOT = path.resolve( import.meta.dirname, '../../..' );
const SHOT_DIR = process.env.SCREENSHOT_DIR || 'C:\\Windows\\Temp\\wysiwyg-shots';
fs.mkdirSync( SHOT_DIR, { recursive: true } );
const CDP_PORT = 9222;

let browser = null;
let page = null;       // the main workbench window
let webviewOuter = null;  // vscode-webview://.../index.html frame
let webviewContent = null; // its child frame — the actual instrumented HTML
let sidebarContent = null; // the "Text Options" sidebar webview's content frame (separate from the preview panel)
let scratchDir = null;    // this run's --user-data-dir, used to scope cleanup
const consoleLines = [];

/** Find the extracted VS Code test archive's code.cmd, whatever version got downloaded. */
function findCodeCmd () {
  const matches = fs.globSync( '.vscode-test/vscode-*-archive-*/bin/code.cmd', { cwd: PROJECT_ROOT } );
  if ( matches.length === 0 ) {
    throw new Error( 'No .vscode-test/vscode-*-archive-*/bin/code.cmd found — run `npm test` once first to download it.' );
  }
  return path.join( PROJECT_ROOT, matches[ 0 ] );
}

// GOTCHA: killing scratch Code.exe processes by shelling out a single
// PowerShell -Command string (via execSync, which itself goes through
// cmd.exe on Windows) requires escaping quotes/backslashes through TWO
// layers of shell parsing (cmd.exe, then PowerShell) — this silently
// produced a mangled filter that matched nothing, so `quit` looked like it
// succeeded but left the whole process tree running (confirmed via
// `Get-CimInstance Win32_Process`: the "killed" instance was still alive
// minutes later, still holding its user-data-dir files locked). A later
// `launch` would then have its CDP `waitForCdp()` immediately "succeed" by
// connecting to that stale leftover instance instead of the new one,
// producing bizarre failures (e.g. `webview` unable to find a frame,
// commands running against the wrong window). Fix: write the filter to a
// real .ps1 file and invoke it with execFileSync + an argument array — no
// shell involved, so no escaping to get wrong.
const KILL_SCRIPT = path.join( SHOT_DIR, '_kill-scratch.ps1' );
fs.writeFileSync( KILL_SCRIPT, [
  'param([string]$Marker)',
  'Get-CimInstance Win32_Process -Filter "Name=\'Code.exe\'" |',
  '  Where-Object { $_.CommandLine -like "*$Marker*" } |',
  '  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
].join( '\n' ) );

/** Force-kill any Code.exe whose command line contains `markerPath`. Best-effort. */
function killByMarker ( markerPath ) {
  try {
    execFileSync(
      'powershell.exe',
      [ '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', KILL_SCRIPT, '-Marker', markerPath ],
      { stdio: 'ignore' }
    );
  } catch { /* best effort */ }
}

async function waitForCdp ( timeoutMs = 20_000 ) {
  const deadline = Date.now() + timeoutMs;
  while ( Date.now() < deadline ) {
    try {
      const res = await fetch( `http://localhost:${ CDP_PORT }/json/version` );
      if ( res.ok ) return;
    } catch { /* not up yet */ }
    await new Promise( ( r ) => setTimeout( r, 300 ) );
  }
  throw new Error( `CDP endpoint on :${ CDP_PORT } never came up` );
}

const COMMANDS = {
  // launch [fileToOpen] — fileToOpen defaults to demo/index.html.
  async launch ( fileToOpen ) {
    if ( browser ) return console.log( 'already launched — quit first' );
    const codeCmd = findCodeCmd();

    // Defensive clean slate: a stale Code.exe left running from a previous
    // (possibly crashed or improperly-quit) run would still be listening on
    // CDP_PORT, causing the connectOverCDP() below to silently attach to
    // THAT old instance instead of the one we're about to spawn. Killing
    // everything under our own scratch tree first (never anything outside
    // SHOT_DIR — see killByMarker) guarantees the port is free.
    killByMarker( SHOT_DIR );
    await new Promise( ( r ) => setTimeout( r, 1000 ) );

    const runId = Date.now();
    scratchDir = path.join( SHOT_DIR, `vscode-scratch-${ runId }` );
    const userDataDir = path.join( scratchDir, 'user-data' );
    fs.mkdirSync( path.join( userDataDir, 'User' ), { recursive: true } );
    fs.mkdirSync( path.join( scratchDir, 'extensions' ), { recursive: true } );

    // GOTCHA: a clean --user-data-dir defaults `workbench.startupEditor` to
    // "welcomePage", which opens VS Code's first-run onboarding — a
    // multi-step wizard ("Sign in to use GitHub Copilot" → "Make It Yours"
    // theme picker → possibly more) that eats all keyboard input
    // (Ctrl+Shift+P etc. silently do nothing) until dismissed. Rather than
    // clicking through it after the fact (fragile — its buttons proved hard
    // to hit reliably via automation), pre-seed the setting that turns it
    // off entirely before the first launch ever happens.
    fs.writeFileSync(
      path.join( userDataDir, 'User', 'settings.json' ),
      JSON.stringify( { 'workbench.startupEditor': 'none' }, null, 2 )
    );

    const target = fileToOpen
      ? path.join( PROJECT_ROOT, fileToOpen )
      : path.join( PROJECT_ROOT, 'demo', 'index.html' );

    const args = [
      `--extensionDevelopmentPath=${ PROJECT_ROOT }`,
      `--remote-debugging-port=${ CDP_PORT }`,
      `--user-data-dir=${ userDataDir }`,
      `--extensions-dir=${ path.join( scratchDir, 'extensions' ) }`,
      '--disable-workspace-trust',
      '--new-window',
      target,
    ];
    console.log( 'spawning:', codeCmd, args.join( ' ' ) );
    // shell:true is required on Windows to run a .cmd file via spawn.
    const child = spawn( codeCmd, args, { shell: true, detached: true, stdio: 'ignore' } );
    child.unref();

    await waitForCdp();
    browser = await chromium.connectOverCDP( `http://localhost:${ CDP_PORT }` );
    // GOTCHA: right after connectOverCDP, the workbench window's page hasn't
    // always registered with CDP yet — contexts()[0].pages() can still be
    // empty for a beat, making a single immediate read flaky. Poll briefly.
    // (If this never resolves, check for another already-running instance of
    // the same VS Code build — its single-instance lock can silently steal
    // the --new-window request, leaving our scratch process with a debug
    // port open but no real window behind it.)
    const pageDeadline = Date.now() + 10_000;
    while ( !page && Date.now() < pageDeadline ) {
      page = browser.contexts()[ 0 ]?.pages()[ 0 ];
      if ( !page ) await new Promise( ( r ) => setTimeout( r, 300 ) );
    }
    if ( !page ) throw new Error( 'workbench page never appeared on the CDP connection' );
    await page.bringToFront();
    page.on( 'console', ( msg ) => consoleLines.push( `[${ msg.type() }] ${ msg.text() }` ) );

    // GOTCHA: `workbench.startupEditor: none` above suppresses the Welcome
    // *editor tab*, but NOT this separate first-run modal — "Welcome to VS
    // Code / Sign in to use GitHub Copilot" — which is a distinct account
    // onboarding dialog that renders asynchronously (~1-2s after connect)
    // and eats all keyboard input until dismissed (Ctrl+Shift+P etc. do
    // nothing while it's up). Text-matching its visible "proceed" button
    // and clicking it via plain DOM search works reliably.
    //
    // Previous bug: an exit condition of "N consecutive polls with nothing
    // to click" doesn't distinguish "dialog hasn't rendered yet" from
    // "dialog is gone for good" — both look identical (nothing found), so
    // the loop could exit within ~1.4s, before the dialog ever appeared,
    // leaving it stuck onscreen for the rest of the run. Fix: only start
    // counting clear polls toward the exit condition AFTER a click has
    // actually landed at least once; before that, give up early only if
    // nothing has appeared within a short grace window (assume it's not
    // coming — e.g. a future VS Code version drops this dialog too).
    const PROCEED_TEXTS = [ 'Continue without Signing In', 'Get Started', 'Continue', 'Skip', 'Done', 'Close' ];
    const dismissStart = Date.now();
    const dismissDeadline = dismissStart + 12000;
    const noDialogGraceMs = 3000;
    let dismissedOnce = false;
    let clearChecks = 0;
    while ( Date.now() < dismissDeadline ) {
      const clicked = await page.evaluate( ( texts ) => {
        const candidates = [ ...document.querySelectorAll( 'a, button' ) ];
        for ( const wanted of texts ) {
          const el = candidates.find( ( e ) => e.textContent?.trim() === wanted );
          if ( el ) { el.click(); return wanted; }
        }
        return null;
      }, PROCEED_TEXTS ).catch( () => null );

      if ( clicked ) {
        dismissedOnce = true;
        clearChecks = 0;
      } else if ( dismissedOnce ) {
        clearChecks++;
        if ( clearChecks >= 2 ) break;
      } else if ( Date.now() - dismissStart > noDialogGraceMs ) {
        break; // never appeared within the grace window — assume it won't
      }
      await new Promise( ( r ) => setTimeout( r, 600 ) );
    }

    console.log( 'launched. workbench url:', page.url() );
  },

  async ss ( name ) {
    if ( !page ) return console.log( 'ERROR: launch first' );
    const f = path.join( SHOT_DIR, ( name || `ss-${ Date.now() }` ) + '.png' );
    await page.screenshot( { path: f } );
    console.log( 'screenshot:', f );
  },

  // command <name> — runs a command via the Command Palette (Ctrl+Shift+P).
  async command ( name ) {
    if ( !page ) return console.log( 'ERROR: launch first' );
    await page.keyboard.press( 'Control+Shift+P' );
    await new Promise( ( r ) => setTimeout( r, 600 ) );
    await page.keyboard.type( name, { delay: 40 } );
    await new Promise( ( r ) => setTimeout( r, 900 ) );
    await page.keyboard.press( 'Enter' );
    await new Promise( ( r ) => setTimeout( r, 2500 ) );
    console.log( 'ran command:', name );
  },

  // open <relative-path> — Quick Open (Ctrl+P) a file by (partial) name.
  // NOTE: focuses whichever editor tab this opens; run this and let the
  // editor settle before `command`, or `command` may fail with "please open
  // a file first" if a webview panel (not a text editor) has focus instead.
  async open ( relPath ) {
    if ( !page ) return console.log( 'ERROR: launch first' );
    await page.keyboard.press( 'Control+P' );
    await new Promise( ( r ) => setTimeout( r, 500 ) );
    await page.keyboard.type( relPath, { delay: 30 } );
    await new Promise( ( r ) => setTimeout( r, 700 ) );
    await page.keyboard.press( 'Enter' );
    await new Promise( ( r ) => setTimeout( r, 1200 ) );
    console.log( 'opened:', relPath );
  },

  // find <text> — Ctrl+F in the focused text editor, type text, Enter to jump
  // to the first match (places the cursor there), Escape to close the find
  // widget. Used to exercise cursor-driven (not preview-click-driven)
  // selection reporting without a dedicated goto-line command.
  async find ( text ) {
    if ( !page ) return console.log( 'ERROR: launch first' );
    await page.keyboard.press( 'Control+F' );
    await new Promise( ( r ) => setTimeout( r, 400 ) );
    await page.keyboard.type( text, { delay: 30 } );
    await new Promise( ( r ) => setTimeout( r, 500 ) );
    await page.keyboard.press( 'Enter' );
    await new Promise( ( r ) => setTimeout( r, 300 ) );
    await page.keyboard.press( 'Escape' );
    await new Promise( ( r ) => setTimeout( r, 600 ) );
    console.log( 'found:', text );
  },

  // key <name> — press a single key in the focused editor (e.g. "Right").
  // Needed after `find`: VS Code reports the find-widget's jump-to-match as
  // TextEditorSelectionChangeKind.Command, which editorSession.ts's
  // selection listener deliberately ignores (only Mouse/Keyboard count, to
  // avoid a feedback loop with the extension's own programmatic reveals) —
  // so a real keypress is needed to actually exercise that listener.
  async key ( name ) {
    if ( !page ) return console.log( 'ERROR: launch first' );
    await page.keyboard.press( name );
    await new Promise( ( r ) => setTimeout( r, 400 ) );
    console.log( 'pressed:', name );
  },

  // webview — locate the extension's webview frame + its content child frame.
  // Only finds frames created THIS session (see Gotchas) — run `command
  // "Start Webview Modifier Preview"` first, in this same driver process.
  // Polls for a few seconds: the webview frame attaches asynchronously after
  // the command returns, so a single immediate check is flaky.
  async webview () {
    if ( !page ) return console.log( 'ERROR: launch first' );
    const deadline = Date.now() + 8000;
    while ( !webviewOuter && Date.now() < deadline ) {
      webviewOuter = page.frames().find(
        ( f ) => f.url().includes( 'vscode-webview://' ) && f.url().includes( 'index.html' )
      );
      if ( !webviewOuter ) await new Promise( ( r ) => setTimeout( r, 400 ) );
    }
    if ( !webviewOuter ) {
      console.log( 'NOT FOUND after polling. All frames:' );
      for ( const f of page.frames() ) console.log( '  ', f.url() );
      return;
    }
    const kids = webviewOuter.childFrames();
    webviewContent = kids[ 0 ] ?? webviewOuter;
    console.log( 'outer:', webviewOuter.url() );
    console.log( 'content:', webviewContent.url() );
  },

  // eval <js> — evaluate an expression inside the webview's content frame.
  async eval ( expr ) {
    if ( !webviewContent ) return console.log( 'ERROR: run `webview` first' );
    try {
      console.log( JSON.stringify( await webviewContent.evaluate( expr ) ) );
    } catch ( e ) {
      console.log( 'ERROR:', e.message );
    }
  },

  // dblclick-text <substring> — dispatch a real dblclick on the first element
  // whose textContent includes <substring>, inside the webview content frame.
  // Prefer this over page.mouse coordinates for webview content: coordinates
  // are fragile (require screenshot pixel math) and can miscalculate across
  // the iframe boundary; dispatchEvent inside the frame is exact and reliably
  // triggers the extension's real event listeners.
  async 'dblclick-text' ( text ) {
    if ( !webviewContent ) return console.log( 'ERROR: run `webview` first' );
    const result = await webviewContent.evaluate( ( t ) => {
      const el = [ ...document.querySelectorAll( 'body *' ) ].find(
        ( e ) => e.children.length === 0 && e.textContent?.includes( t )
      );
      if ( !el ) return 'NOT_FOUND';
      el.dispatchEvent( new MouseEvent( 'dblclick', { bubbles: true, cancelable: true, view: window } ) );
      return 'OK: ' + el.outerHTML.slice( 0, 80 );
    }, text );
    console.log( 'dblclick-text', JSON.stringify( text ), '→', result );
  },

  // sidebar — locate the "Text Options" sidebar webview's content frame,
  // distinct from the preview panel frame `webview` grabs. Both show up as
  // vscode-webview://.../index.html, so this disambiguates by probing each
  // candidate for the #breadcrumb element that only exists in the sidebar's
  // HTML (see src/sidebar/sidebarProvider.ts). Run
  // `command workbench.view.extension.webview-modifier-explorer` first so
  // the view container is visible and its webview actually resolves.
  async sidebar () {
    if ( !page ) return console.log( 'ERROR: launch first' );
    const deadline = Date.now() + 8000;
    while ( !sidebarContent && Date.now() < deadline ) {
      const outers = page.frames().filter(
        ( f ) => f.url().includes( 'vscode-webview://' ) && f.url().includes( 'index.html' )
      );
      for ( const outer of outers ) {
        const kid = outer.childFrames()[ 0 ] ?? outer;
        const hasBreadcrumb = await kid.evaluate( () => !!document.getElementById( 'breadcrumb' ) ).catch( () => false );
        if ( hasBreadcrumb ) { sidebarContent = kid; break; }
      }
      if ( !sidebarContent ) await new Promise( ( r ) => setTimeout( r, 400 ) );
    }
    console.log( sidebarContent ? 'sidebar content frame found' : 'sidebar NOT FOUND after polling' );
  },

  // sidebareval <js> — like `eval`, but against the sidebar's content frame.
  async sidebareval ( expr ) {
    if ( !sidebarContent ) return console.log( 'ERROR: run `sidebar` first' );
    try {
      console.log( JSON.stringify( await sidebarContent.evaluate( expr ) ) );
    } catch ( e ) {
      console.log( 'ERROR:', e.message );
    }
  },

  async frames () {
    if ( !page ) return console.log( 'ERROR: launch first' );
    for ( const f of page.frames() ) console.log( ' ', f.url() );
  },

  console () {
    for ( const line of consoleLines ) console.log( line );
    console.log( `(${ consoleLines.length } total)` );
  },

  async quit () {
    if ( browser ) await browser.close().catch( () => {} );
    browser = null; page = null; webviewOuter = null; webviewContent = null; sidebarContent = null;
    if ( scratchDir ) {
      // Kill only the Code.exe process(es) using THIS run's scratch
      // user-data-dir — never kill by process name alone, which would also
      // kill a real VS Code window the user has open.
      killByMarker( path.join( scratchDir, 'user-data' ) );
    }
    console.log( 'quit.' );
  },

  help () {
    console.log( 'commands:', Object.keys( COMMANDS ).join( ', ' ) );
  },
};

/** Parse and run one command line. Shared by REPL mode and batch mode so both stay in sync. */
async function runLine ( line ) {
  const spaceIdx = line.trim().indexOf( ' ' );
  const cmd = spaceIdx === -1 ? line.trim() : line.trim().slice( 0, spaceIdx );
  const rest = spaceIdx === -1 ? '' : line.trim().slice( spaceIdx + 1 );
  if ( !cmd ) return;
  const fn = COMMANDS[ cmd ];
  if ( !fn ) return console.log( 'unknown:', cmd, '— try: help' );
  try { await fn( rest ); } catch ( e ) { console.log( 'ERROR:', e.message ); }
}

// GOTCHA: piping a whole script via `node driver.mjs < commands.txt` looks
// like it should serialize one command at a time (the REPL branch below
// calls rl.pause()/resume() around each async command specifically to
// guard against this) — but it doesn't, for piped/non-TTY stdin. Node's
// readline reads the whole (small) file in one 'data' chunk and dispatches
// every buffered line's 'line' event back-to-back, synchronously, in the
// same tick — pause() only stops the *source stream* from emitting more
// data, it does not stop a dispatch loop already iterating a buffered
// chunk. Symptom actually observed: every command after `launch` printed
// "ERROR: launch first" instantly (because `launch`'s async body was still
// asleep on its first `await`, before `browser`/`page` were ever set), and
// then `quit` reached `process.exit(0)` within that same synchronous burst
// — killing the whole process (and the mid-spawn Code.exe launch attempt)
// before `launch` had gotten anywhere. Fix: a real batch mode
// (`--batch <file>`) that awaits each `runLine()` in an explicit for-loop,
// guaranteeing the next command never starts until the previous one's
// promise has actually resolved.
const batchIdx = process.argv.indexOf( '--batch' );
if ( batchIdx !== -1 ) {
  const file = process.argv[ batchIdx + 1 ];
  if ( !file ) {
    console.log( 'usage: node driver.mjs --batch <commands-file>' );
    process.exit( 1 );
  }
  const lines = fs.readFileSync( file, 'utf8' ).split( /\r?\n/ );
  for ( const line of lines ) {
    if ( !line.trim() ) continue;
    console.log( 'driver>', line );
    await runLine( line );
  }
  if ( browser ) await COMMANDS.quit();
  process.exit( 0 );
} else {
  // Unlike the Linux/xvfb case, no raw-fd trick is needed here: we only ever
  // connect to VS Code over CDP (never spawn it as this process's child with
  // inherited stdio), so nothing on Windows contends for stdin.
  const rl = readline.createInterface( { input: process.stdin, output: process.stdout, prompt: 'driver> ' } );

  // Pause while a command runs so rapid input (e.g. tmux send-keys faster
  // than a command completes) can't start a second command before the
  // first finishes — commands share mutable state (browser/page/webview*).
  // NOTE: this does NOT protect piped/non-TTY stdin — see the batch-mode
  // comment above. Use `--batch <file>` for non-interactive scripted runs.
  rl.on( 'line', async ( line ) => {
    rl.pause();
    const cmd = line.trim().split( ' ' )[ 0 ];
    await runLine( line );
    if ( cmd === 'quit' ) { rl.close(); process.exit( 0 ); }
    rl.resume();
    rl.prompt();
  } );
  rl.on( 'close', async () => { await COMMANDS.quit(); process.exit( 0 ); } );

  console.log( 'edit-html-wysiwyg Extension Development Host driver — "help" for commands, "launch" to start' );
  rl.prompt();
}
