// Hosts the "Text Options" sidebar webview: builds its CSP-locked HTML shell
// (the behavior lives in src/webview/sidebar.ts), performs the ready
// handshake, and buffers extension → sidebar messages until the webview's
// script is listening so no state push is ever lost.

import * as vscode from 'vscode';
import * as crypto from 'crypto';
import type { ExtToSidebar, SidebarToExt } from '../shared/protocol';
import { DEFAULT_INSERT_HREF } from '../session/sourceActions';

/** WebviewViewProvider for the formatting sidebar in the activity bar. */
export class FormattingSidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'webview-modifier.formattingControl';

  private view: vscode.WebviewView | undefined;
  private ready = false;
  private pending: ExtToSidebar[] = [];

  constructor (
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: ( message: SidebarToExt ) => void,
    private readonly onReady: () => void
  ) { }

  /** Called by VS Code whenever the view opens: install HTML and message wiring. */
  public resolveWebviewView ( webviewView: vscode.WebviewView ): void {
    this.view = webviewView;
    this.ready = false;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [ this.extensionUri ]
    };
    webviewView.webview.html = this.getHtml( webviewView.webview );
    webviewView.webview.onDidReceiveMessage( ( message: SidebarToExt ) => {
      if ( message.type === 'ready' ) {
        // The webview page (re)loaded and its listener now exists; anything
        // posted earlier would have been dropped, so flush the buffer here.
        this.ready = true;
        for ( const pending of this.pending.splice( 0 ) ) {
          void webviewView.webview.postMessage( pending );
        }
        this.onReady();
        return;
      }
      this.onMessage( message );
    } );

    webviewView.onDidDispose( () => {
      this.view = undefined;
      this.ready = false;
    } );
  }

  /** Send a message to the sidebar, buffering until its script has said ready. */
  public postMessage ( message: ExtToSidebar ): void {
    if ( this.view && this.ready ) {
      void this.view.webview.postMessage( message );
    } else {
      this.pending.push( message );
    }
  }

  /** Static HTML shell: sections and controls; behavior comes from sidebar.js. */
  private getHtml ( webview: vscode.Webview ): string {
    const nonce = crypto.randomBytes( 16 ).toString( 'base64' );
    const cssHref = webview.asWebviewUri(
      vscode.Uri.joinPath( this.extensionUri, 'media', 'sidebar.css' ) ).toString();
    const scriptSrc = webview.asWebviewUri(
      vscode.Uri.joinPath( this.extensionUri, 'out', 'webview-dist', 'webview', 'sidebar.js' ) ).toString();

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy"
        content="default-src 'none'; style-src ${ webview.cspSource }; script-src 'nonce-${ nonce }';">
  <link rel="stylesheet" href="${ cssHref }">
</head>
<body>
  <div id="no-session" class="hint">Run "Start Webview Modifier Preview" on an HTML file.</div>

  <div id="controls" hidden>
    <div id="idle-hint" class="hint">Select text or double-click an element in the preview to edit it. Alt+click selects the exact element (e.g. a table); Alt+click again to step out to its parent.</div>

    <nav id="breadcrumb" class="breadcrumb" hidden></nav>

<hr>
    <section id="text-section">
      <div class="sidebar-title">Text</div>
      <div class="btn-row">
        <button id="btn-bold" class="toolbar-btn fmt" title="Bold"><b>B</b></button>
        <button id="btn-italic" class="toolbar-btn fmt" title="Italic"><i>I</i></button>
        <button id="btn-underline" class="toolbar-btn fmt" title="Underline"><u>U</u></button>
      </div>
      <div class="btn-row">
        <button class="toolbar-btn align" data-align="left" title="Align left">⯇</button>
        <button class="toolbar-btn align" data-align="center" title="Center">≡</button>
        <button class="toolbar-btn align" data-align="right" title="Align right">⯈</button>
      </div>
      <div class="field-row dropdown-wrap size-field-row">
        <button id="text-size-btn" class="toolbar-btn dd-btn">Size <span class="dd-arrow">▾</span></button>
        <div id="text-size-menu" class="dd-menu" hidden></div>
      </div>
      <div class="field-row dropdown-wrap color-field-row">
        <button id="text-class-btn" class="toolbar-btn dd-btn">Color <span class="dd-arrow">▾</span></button>
        <div id="text-class-menu" class="dd-menu" hidden></div>
      </div>
      <input type="color" id="custom-color-input" class="visually-hidden" value="#000000" tabindex="-1">
      <button id="btn-delete" class="toolbar-btn delete-btn">Delete Element</button>
    </section>
<hr>
    <section id="class-section">
      <div class="sidebar-title">Classes</div>
      <div id="class-chips" class="chips"></div>
      <div class="field-row">
        <select id="class-select"></select>
        <button id="btn-apply-class" class="toolbar-btn small">Apply</button>
      </div>
      <div class="field-row">
        <input type="text" id="new-class-name" placeholder="new class name">
      </div>
      <div class="field-row" id="new-class-details" hidden>
        <input type="color" id="new-class-color" value="#000000" title="Color for the new class (leave untouched for no color)">
        <select id="new-class-category" title="Text color menu category">
          <option value="">(not in Text color menu)</option>
          <option value="top">top</option>
          <option value="status">status</option>
          <option value="ranks">ranks</option>
          <option value="proposals">proposals</option>
          <option value="other">other</option>
        </select>
      </div>
      <div class="field-row" id="new-class-target" hidden>
        <select id="class-file-select"></select>
        <select id="new-class-group" title="Add to an existing group's block in this file (optional)"></select>
        <button id="btn-new-class" class="toolbar-btn small">Create</button>
      </div>
    </section>
<hr>
    <section id="id-section">
      <div class="sidebar-title">Id</div>
      <div class="field-row"><span class="dim">Current:</span> <span id="current-id">(none)</span></div>
      <div class="field-row">
        <select id="id-select"></select>
        <button id="btn-apply-id" class="toolbar-btn small">Apply</button>
      </div>
      <div class="field-row">
        <input type="text" id="new-id-name" placeholder="new id name">
      </div>
      <div class="field-row" id="new-id-target" hidden>
        <select id="id-file-select"></select>
        <button id="btn-new-id" class="toolbar-btn small">Create</button>
      </div>
    </section>
<hr>
    <section id="insert-section">
      <div class="sidebar-title">Insert element</div>
      <div class="field-row insert-link-row" title="Insert a link">
        <span class="insert-link-label">a</span>
        <span class="dim">href=</span>
        <input type="text" id="insert-href-input" value="${ DEFAULT_INSERT_HREF }">
        <button id="btn-apply-href" class="toolbar-btn small">Apply</button>
      </div>
      <div class="btn-row wrap">
        <button class="toolbar-btn ins" data-tag="p">p</button>
        <button class="toolbar-btn ins" data-tag="div">div</button>
        <button class="toolbar-btn ins" data-tag="span">span</button>
        <button class="toolbar-btn ins" data-tag="ul">ul</button>
        <button class="toolbar-btn ins" data-tag="li" title="Insert a list item into the selected list">li</button>
        <button class="toolbar-btn ins" data-tag="table">table</button>
      </div>
      <div class="hint small-hint">Inserted after the selected element, or at the end of the page.</div>
    </section>
  </div>

  <script type="module" nonce="${ nonce }" src="${ scriptSrc }"></script>
</body>
</html>`;
  }
}
