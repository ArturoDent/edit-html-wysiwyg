// Extension entry point: wires together the SessionManager (preview panels +
// edit pipeline), the formatting sidebar, and the "Start Webview Modifier
// Preview" command. All real behavior lives in the session/, sync/, css/,
// sidebar/, and webview/ modules.

import * as vscode from 'vscode';
import * as path from 'path';
import { SessionManager } from './session/sessionManager';
import { FormattingSidebarProvider } from './sidebar/sidebarProvider';
import { HtmlClassIdCompletionProvider } from './completionProvider';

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

    vscode.commands.registerCommand( 'webview-modifier.start', () => {
      const activeEditor = vscode.window.activeTextEditor;
      if ( !activeEditor ) {
        vscode.window.showErrorMessage( 'Please open a file first.' );
        return;
      }

      const document = activeEditor.document;
      const ext = path.extname( document.fileName ).toLowerCase();
      if ( document.languageId !== 'html' && ext !== '.html' && ext !== '.htm' ) {
        vscode.window.showErrorMessage( 'Please open an HTML or HTM file first.' );
        return;
      }

      manager.openFor( document );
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
