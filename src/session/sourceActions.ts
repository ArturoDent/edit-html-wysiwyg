// Pure logic for driving sidebar actions from a source-editor selection.
// Element-level operations produce Mutation objects (applied through the same
// pipeline as preview mutations); text-run operations produce raw offset
// edits (tag insertions/deletions around the selection).

import type { InsertTag, Mutation } from '../shared/protocol';
import type { OffsetEdit } from '../sync/mutations';
import { escapeAttrValue } from '../sync/mutations';
import { ancestorsOf, innermostRecordAt, SourceMapData, WidRecord } from '../sync/sourceMap';

/**
 * Signature for repairing tag auto-insertion: after a wrap edit, any editor
 * feature (html.autoClosingTags, tag-mirroring extensions) that reacts to the
 * new opening tag will insert exactly `closeTag` at `openEndOffset` (the
 * position right after the opening tag, in post-edit coordinates).
 */
export interface WrapGuard {
  openEndOffset: number;
  closeTag: string;
}

export type SourceActionResult =
  | { kind: 'mutations'; mutations: Mutation[]; }
  | { kind: 'edits'; edits: OffsetEdit[]; guard?: WrapGuard; }
  | { kind: 'none'; reason?: string; };

/** Convenience: a no-op result, optionally with a user-facing reason. */
const none = ( reason?: string ): SourceActionResult => ( { kind: 'none', reason } );

/** The "insert element" sidebar row's placeholder href, left over from the
 *  demo dataset. Left unchanged, it's a sign the user forgot to fill in a
 *  real address - see DEFAULT_INSERT_HREF's use in EditorSession.
 *  Keep in sync with the duplicate in src/webview/bridge.ts (protocol.ts
 *  must stay types-only, so it can't be shared at runtime across that
 *  build boundary). */
export const DEFAULT_INSERT_HREF = 'http://www.museum.lsu.edu/~Remsen/';

// Keep in sync with INSERT_TEMPLATES in src/webview/bridge.ts (protocol.ts
// must stay types-only, so the templates cannot be shared at runtime).
const INSERT_TEMPLATES: Record<string, string> = {
  p: '<p>New paragraph</p>',
  div: '<div>New div</div>',
  span: '<span>new span</span>',
  ul: '<ul>\n  <li>Item 1</li>\n  <li>Item 2</li>\n</ul>',
  li: '<li>New item</li>',
  table: '<table>\n  <tr>\n    <td>Cell 1</td>\n    <td>Cell 2</td>\n  </tr>\n  <tr>\n    <td>Cell 3</td>\n    <td>Cell 4</td>\n  </tr>\n</table>'
};

/** An offset is inside a tag iff the nearest `<` before it comes after the nearest `>`. */
function isInsideTag ( text: string, offset: number ): boolean {
  return text.lastIndexOf( '<', offset - 1 ) > text.lastIndexOf( '>', offset - 1 );
}

/** Validate that [selStart, selEnd) is a wrappable text run; returns an error reason or null. */
function validateWrap ( map: SourceMapData, text: string, selStart: number, selEnd: number ): string | null {
  if ( selStart >= selEnd ) {
    return 'Select some text first';
  }
  const startRecord = innermostRecordAt( map, selStart );
  const endRecord = innermostRecordAt( map, selEnd );
  if ( !startRecord || startRecord !== endRecord ) {
    return 'Selection spans multiple elements';
  }
  if ( !startRecord.innerRange ||
    selStart < startRecord.innerRange[ 0 ] || selEnd > startRecord.innerRange[ 1 ] ) {
    return 'Selection is not inside an element’s content';
  }
  if ( isInsideTag( text, selStart ) || isInsideTag( text, selEnd ) ) {
    return 'Selection cuts through a tag';
  }
  return null;
}

/**
 * One replace edit wrapping [selStart, selEnd) in the given tags, plus the
 * guard data the session uses to undo any auto-closing-tags interference. A
 * single replace (not two inserts) already avoids the common trigger of
 * VS Code's html.autoClosingTags, and the guard repairs whatever slips
 * through (or comes from other tag-completing extensions).
 */
function wrapResult ( openTag: string, closeTag: string, text: string, selStart: number, selEnd: number ): SourceActionResult {
  return {
    kind: 'edits',
    edits: [ {
      start: selStart,
      end: selEnd,
      text: openTag + text.slice( selStart, selEnd ) + closeTag
    } ],
    guard: { openEndOffset: selStart + openTag.length, closeTag }
  };
}

/** Smallest ancestor-or-self wrapper with a matching tag whose content contains the selection. */
function findWrapper (
  map: SourceMapData, record: WidRecord, tags: Set<string>, selStart: number, selEnd: number
): WidRecord | undefined {
  const chain = [ ...ancestorsOf( map, record ), record ];
  for ( let i = chain.length - 1; i >= 0; i-- ) {
    const candidate = chain[ i ];
    if ( tags.has( candidate.tagName ) && candidate.innerRange &&
      candidate.innerRange[ 0 ] <= selStart && selEnd <= candidate.innerRange[ 1 ] ) {
      return candidate;
    }
  }
  return undefined;
}

const FORMAT_TAGS: Record<'bold' | 'italic' | 'underline', { tags: Set<string>; wrap: string; }> = {
  bold: { tags: new Set( [ 'b', 'strong' ] ), wrap: 'b' },
  italic: { tags: new Set( [ 'i', 'em' ] ), wrap: 'i' },
  underline: { tags: new Set( [ 'u' ] ), wrap: 'u' }
};

/** Tag-deletion edits that unwrap a wrapper element, keeping its content. */
function unwrapEditsFor ( wrapper: WidRecord ): OffsetEdit[] {
  return [
    { start: wrapper.elementRange[ 0 ], end: wrapper.innerRange![ 0 ], text: '' },
    { start: wrapper.innerRange![ 1 ], end: wrapper.elementRange[ 1 ], text: '' }
  ];
}

/**
 * Bold/italic/underline toggle, in order of precedence: unwrap the enclosing
 * wrapper when the selection sits inside one; unwrap all wrappers the
 * selection fully contains (e.g. selecting `The <b>South American</b>`
 * including the tags strips the bold); else wrap the selection.
 */
export function toggleFormat (
  map: SourceMapData, text: string, selStart: number, selEnd: number,
  format: 'bold' | 'italic' | 'underline'
): SourceActionResult {
  const { tags, wrap } = FORMAT_TAGS[ format ];
  const record = innermostRecordAt( map, selStart );
  if ( record ) {
    const wrapper = findWrapper( map, record, tags, selStart, selEnd );
    if ( wrapper && wrapper.innerRange ) {
      return { kind: 'edits', edits: unwrapEditsFor( wrapper ) };
    }
  }

  // Selection fully containing wrapper element(s): strip that formatting.
  const contained = [ ...map.records.values() ].filter( ( r ) =>
    tags.has( r.tagName ) && r.innerRange !== null &&
    selStart <= r.elementRange[ 0 ] && r.elementRange[ 1 ] <= selEnd );
  if ( contained.length > 0 ) {
    return { kind: 'edits', edits: contained.flatMap( unwrapEditsFor ) };
  }

  const error = validateWrap( map, text, selStart, selEnd );
  if ( error ) return none( error );
  return wrapResult( `<${ wrap }>`, `</${ wrap }>`, text, selStart, selEnd );
}

/** Wrap the selection in a span carrying the given attribute text (already escaped). */
export function wrapWithSpan (
  map: SourceMapData, text: string, selStart: number, selEnd: number, attrText: string
): SourceActionResult {
  const error = validateWrap( map, text, selStart, selEnd );
  if ( error ) return none( error );
  return wrapResult( `<span ${ attrText }>`, '</span>', text, selStart, selEnd );
}

/** Wrap a text selection in a link — the selected text becomes the link text. */
export function wrapWithAnchor (
  map: SourceMapData, text: string, selStart: number, selEnd: number, href: string
): SourceActionResult {
  const error = validateWrap( map, text, selStart, selEnd );
  if ( error ) return none( error );
  const escapedHref = escapeAttrValue( href );
  const openTag = `<a href="${ escapedHref }">`;
  const result = wrapResult( openTag, '</a>', text, selStart, selEnd );
  if ( href === DEFAULT_INSERT_HREF && result.kind === 'edits' ) {
    result.edits[ 0 ].hrefReminderOffset = '<a href="'.length + escapedHref.length;
  }
  return result;
}

/**
 * Insert a new link with placeholder text at a bare caret (no selection) —
 * a plain zero-width insertion, not a wrap, since there's no existing text
 * to become the link's content.
 */
export function insertLinkAtCaret ( text: string, offset: number, href: string ): SourceActionResult {
  if ( isInsideTag( text, offset ) ) {
    return none( 'Cannot insert a link here — the cursor is inside a tag' );
  }
  const escapedHref = escapeAttrValue( href );
  const edit: OffsetEdit = { start: offset, end: offset, text: `<a href="${ escapedHref }">link text</a>` };
  if ( href === DEFAULT_INSERT_HREF ) {
    edit.hrefReminderOffset = '<a href="'.length + escapedHref.length;
  }
  return { kind: 'edits', edits: [ edit ] };
}

/**
 * Pure semantic tags: bold/italic/underline mean only that, and a link's own
 * attributes are href/target/etc., not styling — so a class/id/style belongs
 * on a <span> wrapping their content rather than on the tag itself. Lowercase
 * to match parse5's tag names.
 */
export const PURE_FORMAT_TAGS = new Set( [ 'b', 'strong', 'i', 'em', 'u', 'a' ] );

/**
 * Wrap an element's entire content in a span carrying `attrText`. Unlike
 * wrapWithSpan (which validates an arbitrary user selection), this is for the
 * "apply to the whole element" fallback where the range is already known to
 * be exactly one element's own content, so no validation is needed.
 */
export function wrapEntireElementInSpan (
  record: WidRecord, text: string, attrText: string
): SourceActionResult {
  if ( !record.innerRange ) {
    return none( `<${ record.tagName }> has no content to wrap` );
  }
  return wrapResult( `<span ${ attrText }>`, '</span>', text, record.innerRange[ 0 ], record.innerRange[ 1 ] );
}

/** The element's class attribute as a list of names. */
function classListOf ( record: WidRecord ): string[] {
  return ( record.attrValues.get( 'class' ) ?? '' ).split( /\s+/ ).filter( ( c ) => c );
}

/**
 * Add or remove class name(s) on the element. Removing the last class from an
 * otherwise attribute-less <span> unwraps it entirely (tag-deletion edits);
 * anything else becomes a setAttribute/removeAttribute mutation.
 */
export function classMutation (
  record: WidRecord, className: string, op: 'add' | 'remove'
): SourceActionResult {
  const current = classListOf( record );
  const names = className.split( ' ' ).filter( ( c ) => c );
  let merged: string[];
  if ( op === 'add' ) {
    merged = [ ...current, ...names.filter( ( n ) => !current.includes( n ) ) ];
  } else {
    merged = current.filter( ( c ) => !names.includes( c ) );
  }
  if ( merged.join( ' ' ) === current.join( ' ' ) ) return none();
  if ( merged.length === 0 ) {
    // A span left with no attributes at all is pure clutter — unwrap it.
    const otherAttrs = [ ...record.attrValues.keys() ].filter( ( n ) => n !== 'class' );
    if ( record.tagName === 'span' && otherAttrs.length === 0 && record.innerRange ) {
      return {
        kind: 'edits',
        edits: [
          { start: record.elementRange[ 0 ], end: record.innerRange[ 0 ], text: '' },
          { start: record.innerRange[ 1 ], end: record.elementRange[ 1 ], text: '' }
        ]
      };
    }
    return { kind: 'mutations', mutations: [ { kind: 'removeAttribute', wid: record.wid, name: 'class' } ] };
  }
  return {
    kind: 'mutations',
    mutations: [ { kind: 'setAttribute', wid: record.wid, name: 'class', value: merged.join( ' ' ) } ]
  };
}

/** Merge one property into the element's style attribute. */
export function styleMutation ( record: WidRecord, prop: string, value: string ): SourceActionResult {
  const current = record.attrValues.get( 'style' ) ?? '';
  const declarations = current.split( ';' )
    .map( ( d ) => d.trim() )
    .filter( ( d ) => d )
    .map( ( d ) => {
      const colon = d.indexOf( ':' );
      return colon === -1 ? [ d, '' ] : [ d.slice( 0, colon ).trim(), d.slice( colon + 1 ).trim() ];
    } )
    .filter( ( [ name ] ) => name.toLowerCase() !== prop.toLowerCase() );
  if ( value ) declarations.push( [ prop, value ] );
  if ( declarations.length === 0 ) {
    return { kind: 'mutations', mutations: [ { kind: 'removeAttribute', wid: record.wid, name: 'style' } ] };
  }
  const serialized = declarations.map( ( [ name, v ] ) => `${ name }: ${ v }` ).join( '; ' );
  return {
    kind: 'mutations',
    mutations: [ { kind: 'setAttribute', wid: record.wid, name: 'style', value: serialized } ]
  };
}

/** Insert a new element relative to the target, with the bridge's li placement rule. */
export function insertMutation (
  map: SourceMapData, record: WidRecord, tag: InsertTag
): SourceActionResult {
  const html = INSERT_TEMPLATES[ tag ];
  if ( !html ) return none();

  if ( tag === 'li' ) {
    const chain = [ record, ...ancestorsOf( map, record ).reverse() ];
    const host = chain.find( ( r ) => r.tagName === 'li' ) ??
      chain.find( ( r ) => r.tagName === 'ul' || r.tagName === 'ol' );
    if ( !host ) return none( 'Place the cursor inside a list to insert an item' );
    const anchor = host.tagName === 'li'
      ? { siblingWid: host.wid, position: 'after' as const }
      : { parentWid: host.wid, position: 'append' as const };
    return { kind: 'mutations', mutations: [ { kind: 'insertElement', anchor, html } ] };
  }

  return {
    kind: 'mutations',
    mutations: [ {
      kind: 'insertElement',
      anchor: { siblingWid: record.wid, position: 'after' },
      html
    } ]
  };
}
