// Write-side CSS support: appending new class/id rules to a linked
// stylesheet, created from the sidebar's "new class / new id" forms.

import * as vscode from 'vscode';
import { findGroupInsertionOffset } from './cssIndex';

/** Is this a plausible CSS class/id identifier? */
export function isValidCssIdent ( name: string ): boolean {
  return /^-?[A-Za-z_][A-Za-z0-9_-]*$/.test( name );
}

// Append a rule to the end of a linked CSS file via WorkspaceEdit so it
// participates in undo. Without `body` the rule is empty; with `body` (e.g. a
// color declaration plus "wysiwyg: <category>" marker comment) it becomes the
// rule's content line.
export async function appendRule ( cssFileUri: vscode.Uri, selector: string, body?: string ): Promise<boolean> {
  const document = await vscode.workspace.openTextDocument( cssFileUri );
  const text = document.getText();
  const needsLeadingNewline = text.length > 0 && !text.endsWith( '\n' );
  const content = body ? `\n${ body }\n` : '\n';
  const ruleText = `${ needsLeadingNewline ? '\n' : '' }\n${ selector } {${ content }}\n`;

  const edit = new vscode.WorkspaceEdit();
  edit.insert( cssFileUri, document.positionAt( text.length ), ruleText );
  const applied = await vscode.workspace.applyEdit( edit );
  if ( applied ) {
    // Persist to disk so the preview (which loads CSS from disk) and the
    // file watcher pick the new rule up immediately.
    await document.save();
  }
  return applied;
}

/**
 * Insert a new rule immediately after the last existing rule belonging to
 * `group` (per the "wysiwyg: <name>" freeform group marker convention — see
 * assignActiveGroups() in cssIndex.ts), so it lands at the end of that
 * group's block instead of at the end of the file. Falls back to
 * appendRule() if `group` isn't currently found anywhere in the file.
 */
export async function insertRuleIntoGroup (
  cssFileUri: vscode.Uri, selector: string, group: string, body?: string
): Promise<boolean> {
  const document = await vscode.workspace.openTextDocument( cssFileUri );
  const offset = findGroupInsertionOffset( document.getText(), group );
  if ( offset === undefined ) {
    return appendRule( cssFileUri, selector, body );
  }

  const content = body ? `\n${ body }\n` : '\n';
  // Single leading newline, no blank line — matches the tight,
  // no-blank-line-separated look of sibling rules within a group's block.
  const ruleText = `\n${ selector } {${ content }}`;

  const edit = new vscode.WorkspaceEdit();
  edit.insert( cssFileUri, document.positionAt( offset ), ruleText );
  const applied = await vscode.workspace.applyEdit( edit );
  if ( applied ) {
    await document.save();
  }
  return applied;
}
