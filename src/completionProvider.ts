// Thin vscode.CompletionItemProvider adapter: extracts document text/
// position into plain values and hands them to the pure pipeline in
// completionLogic.ts, which does the actual attribute-context detection,
// grouping/ordering, combo synthesis, and ancestor-scope filtering.

import * as vscode from 'vscode';
import * as path from 'path';
import { buildCssIndex } from './css/cssIndex';
import { buildSourceMap } from './sync/sourceMap';
import { ancestorClassesOf, buildCompletionEntries, currentTokenOf, matchAttributeContext } from './completionLogic';

const LOOKBACK_LINES = 3;

/** Text immediately before `position`, including a few preceding lines so an
 *  attribute value that wraps still matches the attribute-context regex. */
function textBeforeCursor ( document: vscode.TextDocument, position: vscode.Position ): string {
  const start = new vscode.Position( Math.max( 0, position.line - LOOKBACK_LINES ), 0 );
  return document.getText( new vscode.Range( start, position ) );
}

export class HtmlClassIdCompletionProvider implements vscode.CompletionItemProvider {

  public provideCompletionItems (
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.CompletionItem[] | undefined {

    const context = matchAttributeContext( textBeforeCursor( document, position ) );
    if ( !context ) return undefined;
    const { attr, valueSoFar } = context;

    const text = document.getText();
    const map = buildSourceMap( text );
    const baseDir = path.dirname( document.fileName );
    const index = buildCssIndex( baseDir, map.cssHrefs, ( absolutePath ) => {
      const normalized = path.normalize( absolutePath ).toLowerCase();
      const open = vscode.workspace.textDocuments.find(
        ( d ) => path.normalize( d.uri.fsPath ).toLowerCase() === normalized );
      return open?.getText();
    } );

    const ancestorClasses = attr === 'class'
      ? ancestorClassesOf( map, document.offsetAt( position ) )
      : new Set<string>();

    const entries = buildCompletionEntries( index, attr, valueSoFar, ancestorClasses );

    const currentToken = currentTokenOf( valueSoFar );
    const range = new vscode.Range( position.translate( 0, -currentToken.length ), position );

    // CompletionItemKind.Snippet is deliberately avoided even for combo
    // entries: VS Code repositions Snippet-kind items per the user's
    // editor.snippetSuggestions setting (top/bottom/inline), which fights
    // the exact ordering computed above (e.g. pulls a combo away from right
    // after its plain class). Keeping every entry's kind uniform per
    // attribute lets plain sortText comparison decide the order untouched.
    const kind = attr === 'class' ? vscode.CompletionItemKind.Class : vscode.CompletionItemKind.Reference;

    return entries.map( ( entry, i ) => {
      const item = new vscode.CompletionItem( entry.name, kind );
      item.detail = entry.file;
      item.range = range;
      // A leading space sorts before any plain alphanumeric sortText another
      // extension's completion provider might use (including a bare "0"),
      // so our entries win the cross-provider merge; the zero-padded index
      // after it then reproduces the exact order computed above.
      item.sortText = ` ${ String( i ).padStart( 5, '0' ) }`;
      return item;
    } );
  }
}
