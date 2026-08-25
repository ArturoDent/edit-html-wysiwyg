// Owns the set of EditorSessions (one per previewed HTML document), tracks
// which panel is active, and routes every sidebar action to it — to the
// preview webview in preview mode, or to EditorSession.applySourceAction in
// source mode. Also hosts the new-class/new-id creation flow.

import * as vscode from 'vscode';
import * as path from 'path';
import { EditorSession } from './editorSession';
import { appendRule, insertRuleIntoGroup, isValidCssIdent } from '../css/cssEdits';
import type { ExtToSidebar, SidebarToExt } from '../shared/protocol';

/**
 * Owns all editor sessions (one per HTML document), tracks which panel is
 * active, and routes sidebar actions to it. The sidebar is connected loosely
 * through a post function so there is no provider/manager import cycle.
 */
export class SessionManager {
  private readonly sessions = new Map<string, EditorSession>();
  private activeSession: EditorSession | undefined;
  private postToSidebar: ( message: ExtToSidebar ) => void = () => { };

  constructor ( private readonly extensionUri: vscode.Uri ) { }

  /** Connect the (re)loaded sidebar webview and push it the current state. */
  public attachSidebar ( post: ( message: ExtToSidebar ) => void ): void {
    this.postToSidebar = post;
    this.pushSidebarState();
  }

  /** Open a preview for the document, or reveal the existing one. */
  public openFor ( document: vscode.TextDocument ): void {
    const key = document.uri.toString();
    const existing = this.sessions.get( key );
    if ( existing ) {
      existing.reveal();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'htmlModifier',
      // Immediately overwritten by EditorSession's own updatePanelTitle() call
      // (before the constructor returns), which also reflects dirty state.
      `Edit: ${ path.basename( document.fileName ) }`,
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        localResourceRoots: [
          vscode.Uri.file( path.dirname( document.fileName ) ),
          this.extensionUri
        ],
        retainContextWhenHidden: true
      }
    );

    const session = new EditorSession( document, panel, this.extensionUri, {
      onSelection: ( s ) => {
        if ( s === this.activeSession ) {
          this.postToSidebar( { type: 'selectionState', state: s.lastSelection } );
        }
      },
      onCssIndex: ( s ) => {
        if ( s === this.activeSession ) {
          this.postToSidebar( { type: 'cssIndex', index: s.cssIndex } );
        }
      },
      onDisposed: ( s ) => {
        this.sessions.delete( key );
        if ( this.activeSession === s ) {
          this.activeSession = undefined;
          this.pushSidebarState();
        }
      }
    } );

    panel.onDidChangeViewState( ( event ) => {
      if ( event.webviewPanel.active ) {
        this.setActive( session );
      }
    } );

    this.sessions.set( key, session );
    this.setActive( session );
  }

  /** Save the source document behind the currently active preview panel -
   *  routed here from the Ctrl+S override so "saving" the preview means the
   *  same thing as saving the source file itself. */
  public async saveActiveDocument (): Promise<void> {
    await this.activeSession?.save();
  }

  /** Route a sidebar action to the active session, honoring its target mode. */
  public handleSidebarMessage ( message: SidebarToExt ): void {
    const session = this.activeSession;
    if ( !session ) return;

    if ( message.type === 'newClass' || message.type === 'newId' ) {
      void this.createCssRule( session, message );
      return;
    }

    // When the source editor's selection drives the sidebar, edit the source directly.
    if ( session.targetMode === 'source' ) {
      session.applySourceAction( message );
      return;
    }

    switch ( message.type ) {
      case 'action':
        if ( message.action === 'delete' ) {
          session.postToPanel( { type: 'deleteElement' } );
        } else {
          session.postToPanel( { type: 'exec', command: message.action } );
        }
        return;
      case 'selectTarget':
        session.postToPanel( { type: 'selectTarget', wid: message.wid } );
        return;
      case 'applyClass':
        session.postToPanel( { type: 'applyClass', className: message.className, op: message.op } );
        return;
      case 'applyId':
        session.postToPanel( { type: 'applyId', id: message.id } );
        return;
      case 'wrapClass':
        session.postToPanel( { type: 'wrapClass', className: message.className } );
        return;
      case 'textStyle':
        session.postToPanel( { type: 'textStyle', prop: message.prop, value: message.value } );
        return;
      case 'insert':
        session.postToPanel( { type: 'insert', tag: message.tag, href: message.href } );
        return;
    }
  }

  /**
   * Create a new class/id rule in the chosen linked CSS file (optionally with
   * a color declaration and a "wysiwyg" category marker), then apply the new
   * name to the currently selected element.
   */
  private async createCssRule (
    session: EditorSession,
    message: Extract<SidebarToExt, { type: 'newClass' | 'newId'; }>
  ): Promise<void> {
    const name = message.name.trim();
    if ( !isValidCssIdent( name ) ) {
      vscode.window.showWarningMessage( `HTML Modifier: "${ name }" is not a valid CSS identifier.` );
      return;
    }
    const target = session.linkedCssFiles().find( ( f ) => f.href === message.cssFile );
    if ( !target ) {
      vscode.window.showWarningMessage( 'HTML Modifier: choose a linked CSS file for the new rule.' );
      return;
    }

    const isClass = message.type === 'newClass';
    const existing = isClass
      ? session.cssIndex?.classes.some( ( c ) => c.name === name )
      : session.cssIndex?.ids.some( ( i ) => i.name === name );
    if ( existing ) {
      vscode.window.showWarningMessage( `HTML Modifier: ${ isClass ? 'class' : 'id' } "${ name }" already exists.` );
      return;
    }

    let body: string | undefined;
    if ( isClass && message.type === 'newClass' ) {
      const parts: string[] = [];
      if ( message.color ) parts.push( `color: ${ message.color };` );
      if ( message.category ) parts.push( `/* wysiwyg: ${ message.category } */` );
      if ( parts.length > 0 ) body = `  ${ parts.join( ' ' ) }`;
    }

    const selector = `${ isClass ? '.' : '#' }${ name }`;
    const applied = isClass && message.type === 'newClass' && message.group
      ? await insertRuleIntoGroup( target.uri, selector, message.group, body )
      : await appendRule( target.uri, selector, body );
    if ( !applied ) {
      vscode.window.showWarningMessage( `HTML Modifier: could not write to ${ message.cssFile }.` );
      return;
    }

    // Apply the new name to the currently selected element right away.
    const apply: SidebarToExt = isClass
      ? { type: 'applyClass', className: name, op: 'add' }
      : { type: 'applyId', id: name };
    if ( session.targetMode === 'source' ) {
      session.applySourceAction( apply );
    } else if ( isClass ) {
      session.postToPanel( { type: 'applyClass', className: name, op: 'add' } );
    } else {
      session.postToPanel( { type: 'applyId', id: name } );
    }
  }

  /** Make a session the sidebar's target and refresh the sidebar state. */
  private setActive ( session: EditorSession ): void {
    if ( this.activeSession === session ) return;
    this.activeSession = session;
    this.pushSidebarState();
  }

  /** Send the active session's selection state and CSS index to the sidebar. */
  private pushSidebarState (): void {
    // null = no session at all; a non-editing state means "panel open, nothing selected".
    const idleState = { editing: false, formats: { bold: false, italic: false, underline: false } };
    this.postToSidebar( {
      type: 'selectionState',
      state: this.activeSession ? ( this.activeSession.lastSelection ?? idleState ) : null
    } );
    this.postToSidebar( {
      type: 'cssIndex',
      index: this.activeSession?.cssIndex ?? null
    } );
  }
}
