// One EditorSession per previewed HTML document: owns the webview panel, the
// current SourceMapData (wid ↔ source-offset map), the edit pipeline that
// turns mutations into minimal WorkspaceEdits, CSS watching, cursor-follow in
// both directions, and — in source mode — executing sidebar actions directly
// against the source editor's selection.

import * as vscode from 'vscode';
import * as path from 'path';
import * as crypto from 'crypto';
import { ancestorsOf, buildSourceMap, innermostRecordAt, sourceOffsetForTextOffset, SourceMapData } from '../sync/sourceMap';
import { instrument } from '../sync/instrument';
import { mutationsToEdits, MutationError, OffsetEdit } from '../sync/mutations';
import { buildCssIndex, resolveCssHref } from '../css/cssIndex';
import {
  classMutation, insertLinkAtCaret, insertMutation, PURE_FORMAT_TAGS, SourceActionResult, styleMutation,
  toggleFormat, WrapGuard, wrapEntireElementInSpan, wrapWithAnchor, wrapWithSpan
} from './sourceActions';
import type { CssIndexData, ExtToPanel, Mutation, PanelToExt, SelectionState, SidebarToExt } from '../shared/protocol';

const RELOAD_DEBOUNCE_MS = 250;

const EMPTY_DOC_SCAFFOLD = `<!DOCTYPE html>
<html>
<head>
  <title>New page</title>
</head>
<body>
  <h1>Double click me to edit</h1>
</body>
</html>
`;

export interface SessionEvents {
  onSelection: ( session: EditorSession, state: SelectionState ) => void;
  onCssIndex: ( session: EditorSession, index: CssIndexData ) => void;
  onDisposed: ( session: EditorSession ) => void;
}

/**
 * Per-panel state: one open HTML document, its webview panel, the current
 * SourceMapData, and the edit pipeline. Every committed edit (ours or external)
 * flows through the same debounced reload path, so the rendered page and the
 * wid map are always rebuilt from the real source.
 */
export class EditorSession {
  private map: SourceMapData | undefined;
  private mapVersion = 0;
  /** Document version the current map was built from; mutations against other versions are stale. */
  private mappedDocVersion = -1;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private scrollSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private cssIndexTimer: ReturnType<typeof setTimeout> | undefined;
  private editQueue: Promise<void> = Promise.resolve();
  private readonly disposables: vscode.Disposable[] = [];
  private cssWatchers: vscode.Disposable[] = [];
  private watchedCssFiles: string[] = [];
  /** Watchers/hrefs for transitively-@imported CSS files — kept separate from
   *  watchedCssFiles so linkedCssFiles() (new-rule-target validation) never
   *  sees them, while they still live-refresh the preview/sidebar on change. */
  private importCssWatchers: vscode.Disposable[] = [];
  private watchedImportedFiles: string[] = [];

  public cssIndex: CssIndexData | null = null;
  public lastSelection: SelectionState | null = null;
  /** Which selection the sidebar currently operates on: the preview's editing session or the source editor's. */
  public targetMode: 'preview' | 'source' = 'preview';
  /** True from the moment a live preview edit first differs from the saved
   *  source, even before it's committed to the document - drives the panel
   *  title dot the same way `document.isDirty` does once a commit lands. */
  private hasPendingPreviewEdit = false;
  /** Resolves the in-flight `flushPendingEdit()` call, if any, once the panel acks a `commitNow`. */
  private commitAck: ( () => void ) | undefined;
  /** Whether the first load has already tried to seed the sidebar from a pre-existing source selection. */
  private hasSeededInitialSelection = false;
  /** wid to scroll the panel to once it confirms (via 'ready') that its just-reset webview.html has finished loading. */
  private pendingScrollWid: number | undefined;
  /** Paired with pendingScrollWid: where that element should land in the panel's viewport. */
  private pendingScrollFraction: number | undefined;

  constructor (
    public document: vscode.TextDocument,
    public readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly events: SessionEvents
  ) {
    const uri = document.uri.toString();

    this.disposables.push(
      panel.webview.onDidReceiveMessage( ( message: PanelToExt ) => this.handleMessage( message ) ),
      vscode.workspace.onDidChangeTextDocument( ( event ) => {
        if ( event.document.uri.toString() === uri ) {
          this.document = event.document;
          this.updatePanelTitle();
          this.scheduleReload();
        } else if ( this.isTrackedCssDocument( event.document ) ) {
          // Unsaved CSS edits should still update the sidebar's dropdowns.
          this.scheduleCssIndexRefresh();
        }
      } ),
      // Closing the source tab must not kill the preview - the panel and
      // the source document have independent lifecycles. A closed
      // TextDocument won't be reused when the resource reopens, so once
      // that happens we need a fresh reference (below) or edits computed
      // from the stale frozen snapshot would land on the wrong object.
      vscode.workspace.onDidOpenTextDocument( ( opened ) => {
        if ( opened.uri.toString() !== uri || opened === this.document ) return;
        this.document = opened;
        this.updatePanelTitle();
        this.scheduleReload();
      } ),
      // Editing via the preview can leave the source dirty with no visible
      // editor to show VS Code's own unsaved-changes dot - reflect it on the
      // panel's own tab instead, in both directions.
      vscode.workspace.onDidSaveTextDocument( ( saved ) => {
        if ( saved.uri.toString() === uri ) {
          this.updatePanelTitle();
        }
      } ),
      vscode.workspace.onDidCloseTextDocument( ( closed ) => {
        if ( closed.uri.toString() !== uri ) return;
        if ( this.targetMode === 'source' ) {
          // No more source selection to drive the sidebar - hand control
          // back to the preview instead of leaving it stuck on stale state.
          this.targetMode = 'preview';
          const idleState: SelectionState = { editing: false, formats: { bold: false, italic: false, underline: false } };
          this.lastSelection = idleState;
          this.events.onSelection( this, idleState );
        }
      } ),
      vscode.window.onDidChangeTextEditorSelection( ( event ) => {
        // Only user-driven cursor moves; programmatic reveals (our own
        // preview→source follow) report no kind, which avoids a feedback loop.
        if ( event.textEditor.document.uri.toString() !== uri ) return;
        if ( event.kind !== vscode.TextEditorSelectionChangeKind.Mouse &&
          event.kind !== vscode.TextEditorSelectionChangeKind.Keyboard ) return;
        if ( this.targetMode === 'preview' ) {
          this.targetMode = 'source';
          // Commit pending preview edits so source-mode edits can't clobber them.
          this.postToPanel( { type: 'commitNow' } );
        }
        this.scheduleSelectionSync( event.textEditor );
      } )
    );

    panel.onDidDispose( () => this.dispose(), null, this.disposables );

    this.updatePanelTitle();
    void this.load();
  }

  /** Directory of the HTML document; hrefs and resource roots resolve against it. */
  public get baseDir (): string {
    return path.dirname( this.document.fileName );
  }

  /** Reflect the document's dirty state in the panel's tab title, mirroring
   *  VS Code's own unsaved-changes indicator - there's no editor tab of our
   *  own to show it on once the source editor is closed. */
  private updatePanelTitle (): void {
    // Prefixed, not suffixed: VS Code truncates long tab titles from the
    // right, which would hide a trailing marker on any but the shortest
    // filenames. U+25CF (BLACK CIRCLE) is the same visual language as VS
    // Code's own dirty dot, built via fromCharCode so this file stays ASCII.
    const dot = String.fromCharCode( 0x25CF );
    const dirty = ( this.document.isDirty || this.hasPendingPreviewEdit ) ? `${ dot } ` : '';
    this.panel.title = `${ dirty }Edit: ${ path.basename( this.document.fileName ) }`;
  }

  /** Bring this session's panel to the foreground. */
  public reveal (): void {
    this.panel.reveal();
  }

  /** Send a message to this session's preview webview. */
  public postToPanel ( message: ExtToPanel ): void {
    void this.panel.webview.postMessage( message );
  }

  /**
   * Ask the panel to commit any in-progress preview edit (the user may still
   * have an element selected/being edited) and wait for its ack - whether or
   * not that produced a real mutation - before resolving. Bounded so a
   * lost/late message (e.g. the panel mid-reload) can't hang `save()` forever.
   */
  private flushPendingEdit (): Promise<void> {
    return new Promise<void>( ( resolve ) => {
      let settled = false;
      const settle = () => {
        if ( settled ) return;
        settled = true;
        clearTimeout( timer );
        this.commitAck = undefined;
        resolve();
      };
      const timer = setTimeout( settle, 1000 );
      this.commitAck = settle;
      this.postToPanel( { type: 'commitNow' } );
    } );
  }

  /** Save the source document, first flushing any in-progress preview edit
   *  (the edited element may still be selected) so Ctrl+S never drops it. */
  public async save (): Promise<void> {
    await this.flushPendingEdit();
    await this.editQueue;
    await this.document.save();
  }

  /** Absolute URIs of the CSS files currently linked from the document. */
  public linkedCssFiles (): { href: string; uri: vscode.Uri; }[] {
    return this.watchedCssFiles.map( ( href ) => ( {
      href,
      uri: vscode.Uri.file( resolveCssHref( this.baseDir, href ) )
    } ) );
  }

  // -------------------------------------------------------------------------

  /**
   * (Re)load the preview from the current source: rebuild the SourceMapData,
   * widen resource roots to cover linked CSS directories, instrument the raw
   * text, and hand the result to the webview. Runs on first open and after
   * every committed edit (reload-on-commit keeps map and DOM consistent).
   */
  private async load (): Promise<void> {
    const text = this.document.getText();

    if ( !text.trim() ) {
      // A real scaffold in the source file, so the preview edits something genuine.
      const edit = new vscode.WorkspaceEdit();
      edit.insert( this.document.uri, new vscode.Position( 0, 0 ), EMPTY_DOC_SCAFFOLD );
      await vscode.workspace.applyEdit( edit );
      vscode.window.showInformationMessage( 'Inserted a minimal HTML scaffold into the empty file.' );
      return; // The document change event triggers the reload.
    }

    this.map = buildSourceMap( text );
    this.mapVersion++;
    this.mappedDocVersion = this.document.version;

    if ( this.map.parseErrorCount > 0 ) {
      vscode.window.setStatusBarMessage(
        `$(warning) HTML Modifier: ${ this.map.parseErrorCount } parse error(s) — edits may land unexpectedly`,
        5000
      );
    }

    // Build/publish the CSS index up front (before resourceRoots below) so
    // transitively-@imported stylesheets' directories can be widened too.
    this.refreshCssIndex();

    const webview = this.panel.webview;

    // Stylesheets may live outside the document's folder (e.g. ../../css/x.css);
    // widen the resource roots so they render in the preview. Covers both
    // directly-linked hrefs and anything reached only via @import.
    const resourceRoots = [ vscode.Uri.file( this.baseDir ), this.extensionUri ];
    for ( const href of this.map.cssHrefs ) {
      resourceRoots.push( vscode.Uri.file( path.dirname( resolveCssHref( this.baseDir, href ) ) ) );
    }
    for ( const href of this.cssIndex?.importedFiles ?? [] ) {
      resourceRoots.push( vscode.Uri.file( path.dirname( resolveCssHref( this.baseDir, href ) ) ) );
    }
    webview.options = { enableScripts: true, localResourceRoots: resourceRoots };

    const nonce = crypto.randomBytes( 16 ).toString( 'base64' );
    const csp = [
      `default-src 'none'`,
      `img-src ${ webview.cspSource } https: data:`,
      `style-src ${ webview.cspSource } 'unsafe-inline'`,
      `font-src ${ webview.cspSource } https: data:`,
      `script-src 'nonce-${ nonce }'`
    ].join( '; ' );

    const baseHref = webview.asWebviewUri( vscode.Uri.file( this.baseDir ) ).toString() + '/';
    const bridgeCssHref = webview.asWebviewUri(
      vscode.Uri.joinPath( this.extensionUri, 'media', 'bridge.css' ) ).toString();
    const bridgeScriptSrc = webview.asWebviewUri(
      vscode.Uri.joinPath( this.extensionUri, 'out', 'webview-dist', 'webview', 'bridge.js' ) ).toString();

    webview.html = instrument( text, this.map, {
      nonce,
      csp,
      baseHref,
      bridgeCssHref,
      bridgeScriptSrc,
      mapVersion: this.mapVersion
    } );

    this.watchCssFiles( this.map.cssHrefs );

    // In source mode the sidebar state is derived from the (fresh) map — re-emit it.
    // Also do this once on the very first load even though targetMode hasn't
    // flipped yet - the source editor may already have a selection sitting in
    // some element before the preview was ever opened.
    if ( this.targetMode === 'source' || !this.hasSeededInitialSelection ) {
      this.hasSeededInitialSelection = true;
      const editor = vscode.window.visibleTextEditors.find(
        ( e ) => e.document.uri.toString() === this.document.uri.toString()
      );
      if ( editor ) {
        this.targetMode = 'source';
        this.emitSourceSelectionState( editor );
        // The webview.html assignment above just reset the panel, so it isn't
        // ready to receive messages yet - queue the scroll and send it once
        // the panel's own 'ready' message confirms it (see case 'ready' below).
        if ( vscode.workspace.getConfiguration( 'editHtmlWysiwyg' ).get( 'followCursor', true ) ) {
          const offset = this.document.offsetAt( editor.selection.active );
          this.pendingScrollWid = innermostRecordAt( this.map, offset )?.wid;
          this.pendingScrollFraction = this.viewportFractionAt( editor, editor.selection.active.line );
        }
      }
    }
  }

  /** Debounced reload after any document change (ours or external). */
  private scheduleReload (): void {
    if ( this.reloadTimer ) {
      clearTimeout( this.reloadTimer );
    }
    this.reloadTimer = setTimeout( () => {
      this.reloadTimer = undefined;
      void this.load();
    }, RELOAD_DEBOUNCE_MS );
  }

  /** Dispatch a message from the preview webview (mutations, selection, reveal). */
  private handleMessage ( message: PanelToExt ): void {
    switch ( message.type ) {
      case 'mutations':
        if ( message.mapVersion !== this.mapVersion ) {
          console.warn( 'edit-html-wysiwyg: dropping stale mutations (map version mismatch)' );
          return;
        }
        // The only reset path for a *silent* commit (commitNow -> endEdit(true, true)),
        // which never posts an idle 'selection' message on its own.
        if ( this.hasPendingPreviewEdit ) {
          this.hasPendingPreviewEdit = false;
          this.updatePanelTitle();
        }
        this.editQueue = this.editQueue.then( () => this.applyMutations( message.mutations ) );
        return;
      case 'selection': {
        // Checked before the targetMode branch below so it stays in sync
        // regardless of which branch runs (including the source-mode early return).
        const pending = !!message.state.pending;
        if ( pending !== this.hasPendingPreviewEdit ) {
          this.hasPendingPreviewEdit = pending;
          this.updatePanelTitle();
        }
        if ( message.state.editing ) {
          this.targetMode = 'preview';
        } else if ( this.targetMode === 'source' ) {
          // Ignore preview idle notifications while the source selection drives the sidebar.
          return;
        }
        this.lastSelection = message.state;
        this.events.onSelection( this, message.state );
        return;
      }
      case 'deselect': {
        // The user deliberately clicked away in the preview with nothing
        // left selected - unlike the idle 'selection' case above, this
        // always gets through regardless of targetMode, and also collapses
        // any leftover expanded source-editor selection (e.g. left over from
        // an earlier Alt+click's "select whole element" reveal). Bypasses
        // the 'selection' case entirely, so the pending flag needs its own reset here.
        this.targetMode = 'preview';
        if ( this.hasPendingPreviewEdit ) {
          this.hasPendingPreviewEdit = false;
          this.updatePanelTitle();
        }
        const idleState: SelectionState = { editing: false, formats: { bold: false, italic: false, underline: false } };
        this.lastSelection = idleState;
        this.events.onSelection( this, idleState );

        if ( vscode.workspace.getConfiguration( 'editHtmlWysiwyg' ).get( 'followCursor', true ) ) {
          const editor = vscode.window.visibleTextEditors.find(
            ( e ) => e.document.uri.toString() === this.document.uri.toString()
          );
          if ( editor ) {
            editor.selection = new vscode.Selection( editor.selection.active, editor.selection.active );
          }
        }
        return;
      }
      case 'reveal':
        this.revealInSourceEditor( message.wid, message.textOffset, message.selectContent, message.viewportFraction );
        return;
      case 'ready':
        if ( this.pendingScrollWid !== undefined ) {
          this.postToPanel( { type: 'scrollTo', wid: this.pendingScrollWid, viewportFraction: this.pendingScrollFraction } );
          this.pendingScrollWid = undefined;
          this.pendingScrollFraction = undefined;
        }
        return;
      case 'committed':
        this.commitAck?.();
        this.commitAck = undefined;
        return;
    }
  }

  /**
   * Turn one commit's mutations into a single atomic WorkspaceEdit of minimal
   * ranges. Dropped if the document changed since the current map was built
   * (a reload is already pending in that case).
   */
  private async applyMutations ( mutations: Mutation[] ): Promise<void> {
    if ( !this.map ) return;
    if ( this.document.version !== this.mappedDocVersion ) {
      console.warn( 'edit-html-wysiwyg: dropping mutations, document changed since map was built' );
      return;
    }

    try {
      const text = this.document.getText();
      const offsetEdits = mutationsToEdits( mutations, this.map, text );
      if ( offsetEdits.length === 0 ) return;

      const edit = new vscode.WorkspaceEdit();
      for ( const { start, end, text: newText } of offsetEdits ) {
        edit.replace(
          this.document.uri,
          new vscode.Range( this.document.positionAt( start ), this.document.positionAt( end ) ),
          newText
        );
      }
      const applied = await vscode.workspace.applyEdit( edit );
      if ( !applied ) {
        vscode.window.showWarningMessage( 'HTML Modifier: could not apply the edit to the source file.' );
      } else {
        this.remindAboutDefaultHref( offsetEdits );
      }
    } catch ( error ) {
      if ( error instanceof MutationError ) {
        vscode.window.showWarningMessage( `HTML Modifier: ${ error.message }` );
      } else {
        throw error;
      }
    }
  }

  /** Source cursor moved: scroll the preview to follow and refresh the sidebar state. */
  private scheduleSelectionSync ( editor: vscode.TextEditor ): void {
    if ( this.scrollSyncTimer ) {
      clearTimeout( this.scrollSyncTimer );
    }
    this.scrollSyncTimer = setTimeout( () => {
      this.scrollSyncTimer = undefined;
      if ( !this.map || this.document.version !== this.mappedDocVersion ) return;

      if ( vscode.workspace.getConfiguration( 'editHtmlWysiwyg' ).get( 'followCursor', true ) ) {
        const line = editor.selection.active.line;
        const offset = this.document.offsetAt( editor.selection.active );
        const best = innermostRecordAt( this.map, offset );
        if ( best ) {
          this.postToPanel( { type: 'scrollTo', wid: best.wid, viewportFraction: this.viewportFractionAt( editor, line ) } );
        }
      }

      this.emitSourceSelectionState( editor );
    }, 100 );
  }

  /** Build a SelectionState from the source-editor selection and push it to the sidebar. */
  private emitSourceSelectionState ( editor: vscode.TextEditor ): void {
    if ( !this.map || this.document.version !== this.mappedDocVersion ) return;

    const selStart = this.document.offsetAt( editor.selection.start );
    const selEnd = this.document.offsetAt( editor.selection.end );
    const record = innermostRecordAt( this.map, this.document.offsetAt( editor.selection.active ) );

    let state: SelectionState;
    if ( !record ) {
      state = { editing: false, formats: { bold: false, italic: false, underline: false } };
    } else {
      const chain = [ ...ancestorsOf( this.map, record ), record ];
      const hasWrapper = ( tags: string[] ) => chain.some( ( r ) =>
        tags.includes( r.tagName ) && r.innerRange !== null &&
        r.innerRange[ 0 ] <= selStart && selEnd <= r.innerRange[ 1 ] );
      // Nearest id from the current element outward - a nested id "wins" over an enclosing one.
      const currentId = [ ...chain ].reverse().map( ( r ) => r.attrValues.get( 'id' ) ).find( ( v ) => v );
      state = {
        editing: true,
        wid: record.wid,
        tagName: record.tagName,
        formats: {
          bold: hasWrapper( [ 'b', 'strong' ] ),
          italic: hasWrapper( [ 'i', 'em' ] ),
          underline: hasWrapper( [ 'u' ] )
        },
        classList: ( record.attrValues.get( 'class' ) ?? '' ).split( /\s+/ ).filter( ( c ) => c ),
        id: currentId,
        collapsed: editor.selection.isEmpty,
        path: chain.map( ( r ) => {
          const classList = ( r.attrValues.get( 'class' ) ?? '' ).split( /\s+/ ).filter( ( c ) => c );
          return {
            wid: r.wid, tagName: r.tagName,
            classList: classList.length ? classList : undefined,
            id: r.attrValues.get( 'id' ) || undefined
          };
        } )
      };
    }
    this.lastSelection = state;
    this.events.onSelection( this, state );
  }

  /** Execute a sidebar action against the source-editor selection. */
  public applySourceAction ( message: SidebarToExt ): void {
    if ( !this.map || this.document.version !== this.mappedDocVersion ) {
      vscode.window.setStatusBarMessage( 'HTML Modifier: still parsing the document, try again', 2000 );
      return;
    }
    const editor = vscode.window.visibleTextEditors.find(
      ( e ) => e.document.uri.toString() === this.document.uri.toString()
    );
    if ( !editor ) return;

    const text = this.document.getText();
    const selStart = this.document.offsetAt( editor.selection.start );
    const selEnd = this.document.offsetAt( editor.selection.end );
    const record = innermostRecordAt( this.map, this.document.offsetAt( editor.selection.active ) );

    let result: SourceActionResult = { kind: 'none' };
    switch ( message.type ) {
      case 'action':
        if ( message.action === 'delete' ) {
          result = record
            ? { kind: 'mutations', mutations: [ { kind: 'removeElement', wid: record.wid } ] }
            : { kind: 'none', reason: 'Place the cursor inside an element first' };
        } else {
          result = toggleFormat( this.map, text, selStart, selEnd, message.action );
        }
        break;

      case 'selectTarget': {
        const target = this.map.records.get( message.wid );
        if ( target ) {
          const position = this.document.positionAt( target.elementRange[ 0 ] );
          editor.selection = new vscode.Selection( position, position );
          editor.revealRange( new vscode.Range( position, position ), vscode.TextEditorRevealType.InCenter );
          this.postToPanel( { type: 'scrollTo', wid: message.wid } );
          this.emitSourceSelectionState( editor );
        }
        return;
      }

      case 'applyClass':
        if ( message.op === 'add' && selStart < selEnd ) {
          result = wrapWithSpan( this.map, text, selStart, selEnd, `class="${ message.className }"` );
        } else if ( record && message.op === 'add' && PURE_FORMAT_TAGS.has( record.tagName ) ) {
          result = wrapEntireElementInSpan( record, text, `class="${ message.className }"` );
        } else if ( record ) {
          result = classMutation( record, message.className, message.op );
        }
        break;

      case 'applyId':
        if ( record && message.id && PURE_FORMAT_TAGS.has( record.tagName ) ) {
          result = wrapEntireElementInSpan( record, text, `id="${ message.id }"` );
        } else if ( record ) {
          result = {
            kind: 'mutations',
            mutations: [ { kind: 'setAttribute', wid: record.wid, name: 'id', value: message.id } ]
          };
        }
        break;

      case 'wrapClass':
        if ( selStart < selEnd ) {
          result = wrapWithSpan( this.map, text, selStart, selEnd, `class="${ message.className }"` );
        } else if ( record && PURE_FORMAT_TAGS.has( record.tagName ) ) {
          result = wrapEntireElementInSpan( record, text, `class="${ message.className }"` );
        } else if ( record ) {
          result = classMutation( record, message.className, 'add' );
        }
        break;

      case 'textStyle': {
        const cssProp = { color: 'color', align: 'text-align', size: 'font-size' }[ message.prop ];
        if ( message.prop === 'color' && selStart < selEnd ) {
          result = wrapWithSpan( this.map, text, selStart, selEnd, `style="color: ${ message.value }"` );
        } else if ( record && PURE_FORMAT_TAGS.has( record.tagName ) ) {
          result = wrapEntireElementInSpan( record, text, `style="${ cssProp }: ${ message.value }"` );
        } else if ( record ) {
          result = styleMutation( record, cssProp, message.value );
        }
        break;
      }

      case 'insert':
        if ( message.tag === 'a' ) {
          // A link anchors to the live caret/selection, not the enclosing
          // element: wrap selected text, or insert a fresh link at the caret.
          const href = message.href || '#';
          if ( selStart < selEnd ) {
            result = wrapWithAnchor( this.map, text, selStart, selEnd, href );
          } else if ( record ) {
            result = insertLinkAtCaret( text, selStart, href );
          } else {
            result = { kind: 'none', reason: 'Place the cursor inside the document body first' };
          }
        } else {
          result = record
            ? insertMutation( this.map, record, message.tag )
            : { kind: 'none', reason: 'Place the cursor inside the document body first' };
        }
        break;

      default:
        return; // ready / newClass / newId are handled elsewhere
    }

    if ( result.kind === 'none' ) {
      if ( result.reason ) {
        vscode.window.setStatusBarMessage( `HTML Modifier: ${ result.reason }`, 3000 );
      }
      return;
    }
    if ( result.kind === 'mutations' ) {
      const mutations = result.mutations;
      this.editQueue = this.editQueue.then( () => this.applyMutations( mutations ) );
    } else {
      const edits = result.edits;
      const guard = result.guard;
      this.editQueue = this.editQueue.then( () => this.applyOffsetEdits( edits, guard ) );
    }
  }

  /** Apply raw offset edits (text-run wraps/unwraps) computed against the current map. */
  private async applyOffsetEdits ( edits: OffsetEdit[], guard?: WrapGuard ): Promise<void> {
    if ( this.document.version !== this.mappedDocVersion ) return;
    console.log( '[html-modifier] applying source edits', JSON.stringify( edits ) );
    const sorted = [ ...edits ].sort( ( a, b ) => b.start - a.start || b.end - a.end );
    const edit = new vscode.WorkspaceEdit();
    for ( const { start, end, text: newText } of sorted ) {
      edit.replace(
        this.document.uri,
        new vscode.Range( this.document.positionAt( start ), this.document.positionAt( end ) ),
        newText
      );
    }
    const cleanupGuard = guard ? this.armWrapGuard( guard ) : undefined;
    const applied = await vscode.workspace.applyEdit( edit );
    if ( !applied ) {
      cleanupGuard?.();
    } else {
      this.remindAboutDefaultHref( sorted );
      if ( guard && edits.length === 1 ) {
        this.reselectWrappedContent( edits[ 0 ], guard );
      }
    }
  }

  /**
   * After a wrap edit (toggleFormat's wrap branch, wrapWithSpan, wrapWithAnchor,
   * wrapEntireElementInSpan all produce exactly this shape: one replace of
   * [start,end) with openTag+content+closeTag), VS Code's default post-edit
   * cursor behavior collapses the selection to just after the inserted text -
   * right after the closing tag - so a second toolbar click (e.g. to toggle
   * underline back off) can't act on the wrapped content without the user
   * reselecting it by hand. Reselect the wrapped content itself instead - the
   * same convention used for the webview panel's own selection restore after
   * B/I/U (see captureSelectionOffsets/restoreSelectionOffsets in bridge.ts).
   */
  private reselectWrappedContent ( edit: OffsetEdit, guard: WrapGuard ): void {
    const editor = vscode.window.visibleTextEditors.find(
      ( e ) => e.document.uri.toString() === this.document.uri.toString()
    );
    if ( !editor ) return;
    const contentLength = edit.end - edit.start;
    const start = this.document.positionAt( guard.openEndOffset );
    const end = this.document.positionAt( guard.openEndOffset + contentLength );
    editor.selection = new vscode.Selection( start, end );
  }

  /**
   * After committing edits, if one created a placeholder-href link (left at
   * the "Insert element" row's default value), move the source cursor to
   * just after the href value and remind the user to fill in a real one.
   * `edits` offsets are all pre-edit; when a link lands alongside another
   * edit in the same batch (e.g. an attribute change committed together with
   * the link's containing element), any such edit that lands entirely before
   * the link in the document shifts its post-edit position by its own
   * length delta, so that has to be added back in.
   */
  private remindAboutDefaultHref ( edits: OffsetEdit[] ): void {
    const target = edits.find( ( e ) => e.hrefReminderOffset !== undefined );
    if ( !target || target.hrefReminderOffset === undefined ) return;

    const editor = vscode.window.visibleTextEditors.find(
      ( e ) => e.document.uri.toString() === this.document.uri.toString()
    );
    if ( !editor ) return;

    let delta = 0;
    for ( const edit of edits ) {
      if ( edit === target ) continue;
      if ( edit.end <= target.start ) delta += edit.text.length - ( edit.end - edit.start );
    }

    const position = this.document.positionAt( target.start + delta + target.hrefReminderOffset );
    editor.selection = new vscode.Selection( position, position );
    editor.revealRange( new vscode.Range( position, position ), vscode.TextEditorRevealType.InCenter );
    vscode.window.showWarningMessage( "This link's address is still the placeholder - replace it with the real URL." );
  }

  /**
   * Defense against tag auto-insertion (html.autoClosingTags and similar
   * extensions): for ~600 ms after a wrap edit, if anything inserts exactly
   * our closing tag at the position right after the opening tag — turning
   * `<span ...>text</span>` into `<span ...></span>text</span>` — delete that
   * insertion immediately. Returns a cleanup function.
   */
  private armWrapGuard ( guard: WrapGuard ): () => void {
    const subscription = vscode.workspace.onDidChangeTextDocument( ( event ) => {
      if ( event.document.uri.toString() !== this.document.uri.toString() ) return;
      for ( const change of event.contentChanges ) {
        if ( change.rangeLength !== 0 || change.text !== guard.closeTag ) continue;
        if ( this.document.offsetAt( change.range.start ) !== guard.openEndOffset ) continue;
        console.log( '[html-modifier] reverting auto-inserted closing tag', guard.closeTag );
        cleanup();
        const start = change.range.start;
        const end = this.document.positionAt( this.document.offsetAt( start ) + guard.closeTag.length );
        const fix = new vscode.WorkspaceEdit();
        fix.delete( this.document.uri, new vscode.Range( start, end ) );
        void vscode.workspace.applyEdit( fix );
        return;
      }
    } );
    const timer = setTimeout( () => cleanup(), 600 );
    const cleanup = () => {
      subscription.dispose();
      clearTimeout( timer );
    };
    return cleanup;
  }

  /** Where `line` currently sits within the editor's visible viewport, as a 0 (top) to 1 (bottom) fraction. */
  private viewportFractionAt ( editor: vscode.TextEditor, line: number ): number | undefined {
    const visible = editor.visibleRanges[ 0 ];
    if ( !visible ) return undefined;
    const span = visible.end.line - visible.start.line;
    if ( span <= 0 ) return undefined;
    return Math.min( 1, Math.max( 0, ( line - visible.start.line ) / span ) );
  }

  /** Reveal `line` (clamped to the document) flush at the top of the viewport. */
  private revealLineAtTop ( editor: vscode.TextEditor, line: number ): void {
    const top = this.document.validatePosition( new vscode.Position( Math.max( 0, line ), 0 ) );
    editor.revealRange( new vscode.Range( top, top ), vscode.TextEditorRevealType.AtTop );
  }

  /**
   * Reveal `position` at roughly the given fraction from the top of the
   * viewport instead of always centering it, so the source editor's scroll
   * position roughly mirrors wherever the preview click landed. Falls back
   * to centering when no fraction is available.
   *
   * vscode's own scroll margins (e.g. editor.cursorSurroundingLines,
   * editor.padding.top/bottom) mean an AtTop reveal doesn't land exactly on
   * the line-count estimate below, by a roughly constant amount - and since
   * that bias is inherent to the technique, re-running the same computation
   * would just reproduce the identical (still-biased) target line. Instead,
   * once the (possibly animated, via editor.smoothScrolling) reveal settles,
   * this measures the actual resulting fraction and nudges by the observed
   * error, rather than trying to predict vscode's exact margin up front.
   */
  private revealPositionAtFraction ( editor: vscode.TextEditor, position: vscode.Position, fraction: number | undefined ): void {
    if ( fraction === undefined ) {
      editor.revealRange( new vscode.Range( position, position ), vscode.TextEditorRevealType.InCenter );
      return;
    }
    const visible = editor.visibleRanges[ 0 ];
    const viewportLines = visible ? visible.end.line - visible.start.line : 0;
    const initialTopLine = position.line - fraction * viewportLines;
    this.revealLineAtTop( editor, Math.round( initialTopLine ) );

    let settled = false;
    let debounce: NodeJS.Timeout;
    const subscription = vscode.window.onDidChangeTextEditorVisibleRanges( ( event ) => {
      if ( settled || event.textEditor !== editor ) return;
      clearTimeout( debounce );
      debounce = setTimeout( () => {
        settled = true;
        subscription.dispose();
        const achieved = this.viewportFractionAt( editor, position.line );
        if ( achieved === undefined || viewportLines <= 0 ) return;
        const error = fraction - achieved;
        if ( Math.abs( error ) > 0.03 ) {
          this.revealLineAtTop( editor, Math.round( initialTopLine - error * viewportLines ) );
        }
      }, 200 );
    } );
    setTimeout( () => {
      if ( settled ) return;
      settled = true;
      subscription.dispose();
    }, 800 );
  }

  /**
   * Cursor follow: reveal the clicked spot (not just the element start) in
   * the source editor, at roughly the same relative viewport position it had
   * in the preview. When `selectContent` is set (Alt+click, gated by
   * `editHtmlWysiwyg.altClickSelectsSource`) and the element has content,
   * selects the element's entire inner range instead of a collapsed cursor —
   * keyboard focus stays in the preview either way, so this doesn't risk an
   * immediate accidental edit.
   */
  private revealInSourceEditor ( wid: number, textOffset?: number, selectContent?: boolean, viewportFraction?: number ): void {
    if ( !vscode.workspace.getConfiguration( 'editHtmlWysiwyg' ).get( 'followCursor', true ) ) {
      return;
    }
    const record = this.map?.records.get( wid );
    if ( !record || this.document.version !== this.mappedDocVersion ) return;

    const editor = vscode.window.visibleTextEditors.find(
      ( e ) => e.document.uri.toString() === this.document.uri.toString()
    );
    if ( !editor ) return;

    const selectWholeContent = selectContent &&
      vscode.workspace.getConfiguration( 'editHtmlWysiwyg' ).get( 'altClickSelectsSource', true ) &&
      record.innerRange;

    if ( selectWholeContent ) {
      const start = this.document.positionAt( record.innerRange![ 0 ] );
      const end = this.document.positionAt( record.innerRange![ 1 ] );
      editor.selection = new vscode.Selection( start, end );
      if ( viewportFraction === undefined ) {
        editor.revealRange( new vscode.Range( start, end ), vscode.TextEditorRevealType.InCenter );
      } else {
        this.revealPositionAtFraction( editor, start, viewportFraction );
      }
      return;
    }

    let offset = record.elementRange[ 0 ];
    if ( textOffset !== undefined && record.innerRange ) {
      offset = sourceOffsetForTextOffset( this.document.getText(), record.innerRange, textOffset );
    }
    const position = this.document.positionAt( offset );
    editor.selection = new vscode.Selection( position, position );
    this.revealPositionAtFraction( editor, position, viewportFraction );
  }

  /** Watch the linked CSS files on disk so saves live-reload the preview styling. */
  private watchCssFiles ( hrefs: string[] ): void {
    for ( const watcher of this.cssWatchers ) {
      watcher.dispose();
    }
    this.cssWatchers = [];
    this.watchedCssFiles = hrefs;

    for ( const href of hrefs ) {
      const absolutePath = resolveCssHref( this.baseDir, href );
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern( path.dirname( absolutePath ), path.basename( absolutePath ) )
      );
      const onCssChange = () => {
        this.postToPanel( { type: 'refreshCss' } );
        this.refreshCssIndex();
      };
      watcher.onDidChange( onCssChange );
      watcher.onDidCreate( onCssChange );
      this.cssWatchers.push( watcher );
    }
  }

  /** Watch transitively-@imported CSS files on disk (from the last cssIndex build)
   *  so editing them — even though they're never directly <link>ed — still
   *  live-refreshes the preview and sidebar dropdowns. Kept separate from
   *  watchCssFiles/watchedCssFiles because imported files must never become
   *  linkedCssFiles()/new-rule targets. */
  private watchImportedCssFiles ( hrefs: string[] ): void {
    for ( const watcher of this.importCssWatchers ) {
      watcher.dispose();
    }
    this.importCssWatchers = [];
    this.watchedImportedFiles = hrefs;

    for ( const href of hrefs ) {
      const absolutePath = resolveCssHref( this.baseDir, href );
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern( path.dirname( absolutePath ), path.basename( absolutePath ) )
      );
      const onCssChange = () => {
        this.postToPanel( { type: 'refreshCss' } );
        this.refreshCssIndex();
      };
      watcher.onDidChange( onCssChange );
      watcher.onDidCreate( onCssChange );
      this.importCssWatchers.push( watcher );
    }
  }

  /** Is this open document one of the stylesheets linked from the HTML, or one reached via @import? */
  private isTrackedCssDocument ( candidate: vscode.TextDocument ): boolean {
    const fsPath = path.normalize( candidate.uri.fsPath ).toLowerCase();
    const matches = ( href: string ) =>
      path.normalize( resolveCssHref( this.baseDir, href ) ).toLowerCase() === fsPath;
    return this.watchedCssFiles.some( matches ) || this.watchedImportedFiles.some( matches );
  }

  /** Debounced CSS-index rebuild while the user types in a linked stylesheet. */
  private scheduleCssIndexRefresh (): void {
    if ( this.cssIndexTimer ) {
      clearTimeout( this.cssIndexTimer );
    }
    this.cssIndexTimer = setTimeout( () => {
      this.cssIndexTimer = undefined;
      this.refreshCssIndex();
    }, 200 );
  }

  /** Rebuild the class/id/color index from the linked stylesheets (and anything
   *  they @import) and push it to the sidebar. */
  private refreshCssIndex (): void {
    if ( !this.map ) return;
    // Prefer open editor buffers so unsaved CSS edits are reflected.
    this.cssIndex = buildCssIndex( this.baseDir, this.map.cssHrefs, ( absolutePath ) => {
      const normalized = path.normalize( absolutePath ).toLowerCase();
      const open = vscode.workspace.textDocuments.find(
        ( d ) => path.normalize( d.uri.fsPath ).toLowerCase() === normalized );
      return open?.getText();
    } );
    this.watchImportedCssFiles( this.cssIndex.importedFiles );
    this.events.onCssIndex( this, this.cssIndex );
  }

  /** Tear down timers, watchers, and subscriptions when the panel closes. */
  private dispose (): void {
    if ( this.reloadTimer ) {
      clearTimeout( this.reloadTimer );
    }
    if ( this.scrollSyncTimer ) {
      clearTimeout( this.scrollSyncTimer );
    }
    if ( this.cssIndexTimer ) {
      clearTimeout( this.cssIndexTimer );
    }
    for ( const watcher of this.cssWatchers ) {
      watcher.dispose();
    }
    for ( const watcher of this.importCssWatchers ) {
      watcher.dispose();
    }
    for ( const disposable of this.disposables ) {
      disposable.dispose();
    }
    this.events.onDisposed( this );
  }
}
