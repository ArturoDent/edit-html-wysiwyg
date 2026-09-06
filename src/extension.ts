// Extension entry point: wires together the SessionManager (preview panels +
// edit pipeline), the formatting sidebar, and the "Start Webview Modifier
// Preview" command. All real behavior lives in the session/, sync/, css/,
// sidebar/, and webview/ modules.

import * as vscode from 'vscode';
import * as path from 'path';
import { SessionManager } from './session/sessionManager';
import { FormattingSidebarProvider } from './sidebar/sidebarProvider';
import { HtmlClassIdCompletionProvider } from './completionProvider';

interface HtmlFileQuickPickItem extends vscode.QuickPickItem {
  uri: vscode.Uri;
}

/** True when a document at this URI (with optional live languageId) counts as HTML. */
function isHtmlUri ( uri: vscode.Uri, languageId?: string ): boolean {
  const ext = path.extname( uri.fsPath ).toLowerCase();
  return languageId === 'html' || ext === '.html' || ext === '.htm';
}

/**
 * Best-effort "file the user was last looking at". activeTextEditor is
 * undefined whenever focus is outside any editor (terminal, sidebar,
 * explorer) even if an HTML tab is still open, so fall back to the active
 * tab group's active tab, which survives that.
 */
function resolveCurrentHtmlUri (): vscode.Uri | undefined {
  const activeEditor = vscode.window.activeTextEditor;
  if ( activeEditor && isHtmlUri( activeEditor.document.uri, activeEditor.document.languageId ) ) {
    return activeEditor.document.uri;
  }

  const tabInput = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
  if ( tabInput instanceof vscode.TabInputText && isHtmlUri( tabInput.uri ) ) {
    return tabInput.uri;
  }

  return undefined;
}

/** Called by VS Code on activation: register the sidebar view and the start command. */
export function activate ( context: vscode.ExtensionContext ) {
  const manager = new SessionManager( context.extensionUri );

  const sidebar = new FormattingSidebarProvider(
    context.extensionUri,
    ( message ) => manager.handleSidebarMessage( message ),
    () => manager.attachSidebar( ( message ) => sidebar.postMessage( message ) )
  );

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider( FormattingSidebarProvider.viewType, sidebar ),

    vscode.commands.registerCommand( 'webview-modifier.start', async () => {
      // Fast path: an HTML file is already active, open its preview directly.
      const activeEditor = vscode.window.activeTextEditor;
      if ( activeEditor && isHtmlUri( activeEditor.document.uri, activeEditor.document.languageId ) ) {
        manager.openFor( activeEditor.document );
        void vscode.commands.executeCommand( `${ FormattingSidebarProvider.viewType }.focus` );
        return;
      }

      // Fallback: let the user pick HTML file(s) to preview without opening them as source first.
      const found = await vscode.workspace.findFiles( '**/*.{html,htm}', undefined );
      if ( found.length === 0 ) {
        vscode.window.showInformationMessage( 'No HTML files found in the workspace.' );
        return;
      }

      const currentUri = resolveCurrentHtmlUri();
      const items: HtmlFileQuickPickItem[] = found
        .map( uri => ( {
          label: vscode.workspace.asRelativePath( uri ),
          uri,
          picked: currentUri !== undefined && uri.toString() === currentUri.toString()
        } ) )
        .sort( ( a, b ) => a.label.localeCompare( b.label ) )
        .sort( ( a, b ) => Number( b.picked ) - Number( a.picked ) );

      const picked = await vscode.window.showQuickPick( items, {
        canPickMany: true,
        placeHolder: 'Select HTML file(s) to preview'
      } );
      if ( !picked || picked.length === 0 ) {
        return;
      }

      for ( const item of picked ) {
        const document = await vscode.workspace.openTextDocument( item.uri );
        manager.openFor( document );
      }
      void vscode.commands.executeCommand( `${ FormattingSidebarProvider.viewType }.focus` );
    } ),

    vscode.commands.registerCommand( 'webview-modifier.saveSource', () => {
      void manager.saveActiveDocument();
    } ),

    vscode.languages.registerCompletionItemProvider(
      { language: 'html' },
      new HtmlClassIdCompletionProvider(),
      '"', '\'', ' '
    )
  );
}
