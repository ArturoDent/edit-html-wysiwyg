// Translates DOM mutations reported by the preview (or synthesized by
// source-mode actions) into minimal text edits against the source the current
// SourceMapData was built from. Pure offset math — the session layer wraps
// the results in vscode WorkspaceEdits.

import type { Mutation } from '../shared/protocol';
import type { SourceMapData, WidRecord } from './sourceMap';

export interface OffsetEdit {
  start: number;
  end: number;
  text: string;
  /** Offset within `text`, right after a placeholder href value that still
   *  needs to be filled in — the extension moves the source cursor there
   *  and shows a reminder. Absent when no reminder is needed. */
  hrefReminderOffset?: number;
}

/** Raised when a mutation cannot be applied (stale wid, uneditable element…). */
export class MutationError extends Error { }

/** Look up a wid's record, failing with a MutationError if it is unknown. */
function getRecord ( map: SourceMapData, wid: number ): WidRecord {
  const record = map.records.get( wid );
  if ( !record ) {
    throw new MutationError( `Unknown element id ${ wid } (stale mutation?)` );
  }
  return record;
}

/** Escape a value for use inside a double-quoted HTML attribute. */
export function escapeAttrValue ( value: string ): string {
  return value.replace( /&/g, '&amp;' ).replace( /"/g, '&quot;' );
}

/** Whitespace prefix of the line containing `offset`. */
function lineIndent ( text: string, offset: number ): string {
  const lineStart = text.lastIndexOf( '\n', offset - 1 ) + 1;
  const match = /^[ \t]*/.exec( text.slice( lineStart, offset ) );
  return match ? match[ 0 ] : '';
}

/** Re-indent every line after the first by `indent`. */
function indentLines ( html: string, indent: string ): string {
  return html.split( '\n' ).join( '\n' + indent );
}

/** Combine a positional prefix with html, translating a within-html href
 *  reminder offset (if any) along with it. */
function withPrefix ( prefix: string, html: string, reminder?: number ): { text: string; hrefReminderOffset?: number } {
  return {
    text: prefix + html,
    ...( reminder !== undefined ? { hrefReminderOffset: prefix.length + reminder } : {} )
  };
}

/**
 * Translate a DOM mutation reported by the webview into a minimal text edit
 * against the source the current SourceMapData was built from.
 */
export function mutationToEdit ( mutation: Mutation, map: SourceMapData, text: string ): OffsetEdit {
  switch ( mutation.kind ) {
    case 'innerHTML': {
      const record = getRecord( map, mutation.wid );
      if ( !record.innerRange ) {
        throw new MutationError( `Element <${ record.tagName }> has no editable content` );
      }
      return {
        start: record.innerRange[ 0 ], end: record.innerRange[ 1 ], text: mutation.html,
        ...( mutation.hrefReminderOffset !== undefined ? { hrefReminderOffset: mutation.hrefReminderOffset } : {} )
      };
    }

    case 'setAttribute': {
      const record = getRecord( map, mutation.wid );
      const name = mutation.name.toLowerCase();
      const attrText = `${ name }="${ escapeAttrValue( mutation.value ) }"`;
      const existing = record.attrRanges.get( name );
      if ( existing ) {
        return { start: existing[ 0 ], end: existing[ 1 ], text: attrText };
      }
      return { start: record.attrInsertOffset, end: record.attrInsertOffset, text: ` ${ attrText }` };
    }

    case 'removeAttribute': {
      const record = getRecord( map, mutation.wid );
      const existing = record.attrRanges.get( mutation.name.toLowerCase() );
      if ( !existing ) {
        throw new MutationError( `Attribute ${ mutation.name } not present on <${ record.tagName }>` );
      }
      const end = existing[ 1 ];
      let start = existing[ 0 ];
      while ( start > 0 && ( text[ start - 1 ] === ' ' || text[ start - 1 ] === '\t' || text[ start - 1 ] === '\n' || text[ start - 1 ] === '\r' ) ) {
        start--;
      }
      return { start, end, text: '' };
    }

    case 'unwrapElement': {
      // Remove the element's tags but keep its content, byte-identical.
      const record = getRecord( map, mutation.wid );
      if ( !record.innerRange ) {
        throw new MutationError( `Element <${ record.tagName }> has no content to unwrap` );
      }
      return {
        start: record.elementRange[ 0 ],
        end: record.elementRange[ 1 ],
        text: text.slice( record.innerRange[ 0 ], record.innerRange[ 1 ] )
      };
    }

    case 'removeElement': {
      const record = getRecord( map, mutation.wid );
      let [ start, end ] = record.elementRange;
      // Eat the leading indentation and one trailing newline for a clean line-level diff.
      const indent = lineIndent( text, start );
      const lineStart = start - indent.length;
      if ( text.slice( lineStart, start ) === indent && ( lineStart === 0 || text[ lineStart - 1 ] === '\n' ) ) {
        start = lineStart;
        if ( text[ end ] === '\r' && text[ end + 1 ] === '\n' ) {
          end += 2;
        } else if ( text[ end ] === '\n' ) {
          end += 1;
        }
      }
      return { start, end, text: '' };
    }

    case 'insertElement': {
      const anchor = mutation.anchor;
      const reminder = mutation.hrefReminderOffset;
      if ( 'siblingWid' in anchor ) {
        const sibling = getRecord( map, anchor.siblingWid );
        const indent = lineIndent( text, sibling.elementRange[ 0 ] );
        const html = indentLines( mutation.html, indent );
        if ( anchor.position === 'before' ) {
          return { start: sibling.elementRange[ 0 ], end: sibling.elementRange[ 0 ], ...withPrefix( '', html, reminder ) };
        }
        return { start: sibling.elementRange[ 1 ], end: sibling.elementRange[ 1 ], ...withPrefix( `\n${ indent }`, html, reminder ) };
      }

      const parent = getRecord( map, anchor.parentWid );
      if ( !parent.innerRange ) {
        throw new MutationError( `Cannot insert into <${ parent.tagName }>` );
      }
      const parentIndent = lineIndent( text, parent.elementRange[ 0 ] );
      const childIndent = parentIndent + '  ';
      const html = indentLines( mutation.html, childIndent );
      if ( anchor.position === 'prepend' ) {
        const start = parent.innerRange[ 0 ];
        return { start, end: start, ...withPrefix( `\n${ childIndent }`, html, reminder ) };
      }
      // Append: slot in before any trailing whitespace that precedes the end tag,
      // so `\n  <p>..</p>` lands above the existing `\n</parent>` indentation.
      const inner = text.slice( parent.innerRange[ 0 ], parent.innerRange[ 1 ] );
      const trailing = /(\r?\n[ \t]*)$/.exec( inner );
      if ( trailing ) {
        const at = parent.innerRange[ 1 ] - trailing[ 0 ].length;
        return { start: at, end: at, ...withPrefix( `\n${ childIndent }`, html, reminder ) };
      }
      const { hrefReminderOffset } = withPrefix( `\n${ childIndent }`, html, reminder );
      return {
        start: parent.innerRange[ 1 ], end: parent.innerRange[ 1 ],
        text: `\n${ childIndent }${ html }\n${ parentIndent }`,
        ...( hrefReminderOffset !== undefined ? { hrefReminderOffset } : {} )
      };
    }
  }
}

/**
 * Convert a batch of mutations (one commit from the webview) into offset edits.
 * Edits are returned sorted descending by position so they can be applied
 * together in one WorkspaceEdit without ranges shifting under each other.
 */
export function mutationsToEdits ( mutations: Mutation[], map: SourceMapData, text: string ): OffsetEdit[] {
  const edits = mutations.map( m => mutationToEdit( m, map, text ) );
  edits.sort( ( a, b ) => b.start - a.start || b.end - a.end );
  for ( let i = 1; i < edits.length; i++ ) {
    if ( edits[ i ].end > edits[ i - 1 ].start ) {
      throw new MutationError( 'Conflicting mutations touch overlapping source ranges' );
    }
  }
  return edits;
}
