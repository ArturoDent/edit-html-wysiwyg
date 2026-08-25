// Heart of the sync engine: parses the raw HTML source with parse5 (keeping
// source locations) and assigns every real element a stable synthetic id
// ("wid"). The resulting SourceMapData maps wids to exact source offsets —
// element range, inner-content range, attribute ranges — so edits made in the
// preview can be applied back as minimal text edits. Also provides
// offset-lookup helpers used by cursor-follow and source-mode editing.

import { parse } from 'parse5';
import type { DefaultTreeAdapterMap } from 'parse5';

type P5Node = DefaultTreeAdapterMap[ 'node' ];
type P5Element = DefaultTreeAdapterMap[ 'element' ];
type P5Document = DefaultTreeAdapterMap[ 'document' ];

export interface WidRecord {
  wid: number;
  tagName: string;
  /** [startOffset, endOffset] of the whole element in the source text. */
  elementRange: [ number, number ];
  /** Content range (after start tag, before end tag). Null for void/self-closing elements. */
  innerRange: [ number, number ] | null;
  /** name -> [startOffset, endOffset] of `name="value"` in the source text. */
  attrRanges: Map<string, [ number, number ]>;
  /** name -> attribute value as written in the source (entities not decoded). */
  attrValues: Map<string, string>;
  /** Offset just before the start tag's closing `>` (or `/>`), where new attributes go. */
  attrInsertOffset: number;
}

export interface SourceMapData {
  /** Length of the source text this map was built from. */
  textLength: number;
  records: Map<number, WidRecord>;
  /** Offset right after `<head>` (or best fallback) for injecting metadata. */
  headInsertOffset: number;
  /** Offset of `</body>` start tag if present, else end of text — where the bridge script goes. */
  scriptInsertOffset: number;
  /** True if the document declares its own <base>. */
  hasBase: boolean;
  /** Local (non-absolute) hrefs of linked stylesheets, in document order. */
  cssHrefs: string[];
  parseErrorCount: number;
}

const VOID_ELEMENTS = new Set( [
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
] );

/** parse5 node type guard: is this tree node an element? */
function isElement ( node: P5Node ): node is P5Element {
  return 'tagName' in node && typeof ( node as P5Element ).tagName === 'string';
}

/**
 * Map a rendered-text character offset (as measured on the DOM, e.g. from a
 * click point) back to a source offset within an element's content range.
 * Walks the source skipping tags and comments, counting one character per
 * entity reference and per CRLF pair — mirroring how the HTML parser builds
 * text nodes.
 */
export function sourceOffsetForTextOffset (
  text: string,
  innerRange: [ number, number ],
  textOffset: number
): number {
  const [ start, end ] = innerRange;
  let i = start;
  let count = 0;

  while ( i < end ) {
    const ch = text[ i ];
    if ( ch === '<' ) {
      if ( text.startsWith( '<!--', i ) ) {
        const close = text.indexOf( '-->', i );
        i = close === -1 ? end : close + 3;
      } else {
        const close = text.indexOf( '>', i );
        i = close === -1 ? end : close + 1;
      }
      continue;
    }
    if ( count >= textOffset ) return i;
    if ( ch === '&' ) {
      const semi = text.indexOf( ';', i );
      if ( semi !== -1 && semi - i <= 9 ) {
        i = semi + 1;
        count++;
        continue;
      }
    }
    if ( ch === '\r' && text[ i + 1 ] === '\n' ) {
      i += 2;
      count++;
      continue;
    }
    i++;
    count++;
  }
  return i;
}

const STRUCTURAL_TAGS = new Set( [ 'html', 'body', 'head' ] );

/** Smallest mapped element whose range contains `offset` (structural tags excluded). */
export function innermostRecordAt ( map: SourceMapData, offset: number ): WidRecord | undefined {
  let best: WidRecord | undefined;
  for ( const record of map.records.values() ) {
    const [ start, end ] = record.elementRange;
    if ( offset < start || offset > end ) continue;
    if ( STRUCTURAL_TAGS.has( record.tagName ) ) continue;
    if ( !best || end - start < best.elementRange[ 1 ] - best.elementRange[ 0 ] ) {
      best = record;
    }
  }
  return best;
}

/** Mapped ancestors of `record`, outermost first (structural tags excluded). */
export function ancestorsOf ( map: SourceMapData, record: WidRecord ): WidRecord[] {
  const ancestors: WidRecord[] = [];
  for ( const candidate of map.records.values() ) {
    if ( candidate === record || STRUCTURAL_TAGS.has( candidate.tagName ) ) continue;
    if ( candidate.elementRange[ 0 ] <= record.elementRange[ 0 ] &&
      record.elementRange[ 1 ] <= candidate.elementRange[ 1 ] ) {
      ancestors.push( candidate );
    }
  }
  ancestors.sort( ( a, b ) =>
    ( b.elementRange[ 1 ] - b.elementRange[ 0 ] ) - ( a.elementRange[ 1 ] - a.elementRange[ 0 ] ) );
  return ancestors;
}

/**
 * Parse the source and build the wid → offsets map. Only elements with a real
 * start tag in the source get a wid (parser-implied elements like <tbody> are
 * not addressable). Also collects the metadata instrumentation needs: head
 * and script insertion points, linked stylesheet hrefs, and parse errors.
 */
export function buildSourceMap ( text: string ): SourceMapData {
  let parseErrorCount = 0;
  const document = parse( text, {
    sourceCodeLocationInfo: true,
    onParseError: () => { parseErrorCount++; }
  } ) as P5Document;

  const records = new Map<number, WidRecord>();
  const cssHrefs: string[] = [];
  let hasBase = false;
  let headInsertOffset: number | null = null;
  let htmlStartTagEnd: number | null = null;
  let scriptInsertOffset: number | null = null;
  let nextWid = 1;

  const visit = ( node: P5Node ): void => {
    if ( isElement( node ) ) {
      const loc = node.sourceCodeLocation;
      const startTag = loc?.startTag;

      if ( node.tagName === 'base' ) {
        hasBase = true;
      }
      if ( node.tagName === 'head' && startTag && headInsertOffset === null ) {
        headInsertOffset = startTag.endOffset;
      }
      if ( node.tagName === 'html' && startTag && htmlStartTagEnd === null ) {
        htmlStartTagEnd = startTag.endOffset;
      }
      if ( node.tagName === 'body' && loc?.endTag && scriptInsertOffset === null ) {
        scriptInsertOffset = loc.endTag.startOffset;
      }
      if ( node.tagName === 'link' ) {
        const rel = node.attrs.find( a => a.name === 'rel' )?.value ?? '';
        const href = node.attrs.find( a => a.name === 'href' )?.value ?? '';
        if ( /stylesheet/i.test( rel ) && href && !/^(https?:)?\/\//i.test( href ) ) {
          cssHrefs.push( href );
        }
      }

      // Only elements with a real start tag in the source are addressable.
      if ( loc && startTag ) {
        const selfClosing = text[ startTag.endOffset - 2 ] === '/';
        const attrInsertOffset = startTag.endOffset - ( selfClosing ? 2 : 1 );

        const attrRanges = new Map<string, [ number, number ]>();
        if ( loc.attrs ) {
          for ( const [ name, attrLoc ] of Object.entries( loc.attrs ) ) {
            attrRanges.set( name, [ attrLoc.startOffset, attrLoc.endOffset ] );
          }
        }
        const attrValues = new Map<string, string>();
        for ( const attr of node.attrs ) {
          attrValues.set( attr.name, attr.value );
        }

        let innerRange: [ number, number ] | null = null;
        if ( !VOID_ELEMENTS.has( node.tagName ) && !selfClosing ) {
          const innerEnd = loc.endTag ? loc.endTag.startOffset : loc.endOffset;
          innerRange = [ startTag.endOffset, innerEnd ];
        }

        records.set( nextWid, {
          wid: nextWid,
          tagName: node.tagName,
          elementRange: [ loc.startOffset, loc.endOffset ],
          innerRange,
          attrRanges,
          attrValues,
          attrInsertOffset
        } );
        nextWid++;
      }
    }

    const children = 'childNodes' in node ? node.childNodes : [];
    for ( const child of children ) {
      visit( child );
    }
    if ( isElement( node ) && node.tagName === 'template' && 'content' in node ) {
      for ( const child of ( node as P5Element & { content: { childNodes: P5Node[] } } ).content.childNodes ) {
        visit( child );
      }
    }
  };

  for ( const child of document.childNodes ) {
    visit( child );
  }

  if ( headInsertOffset === null ) {
    if ( htmlStartTagEnd !== null ) {
      headInsertOffset = htmlStartTagEnd;
    } else {
      // No real <html>/<head> tags: inject after the doctype if there is one.
      const doctype = document.childNodes.find( n => n.nodeName === '#documentType' );
      headInsertOffset = doctype?.sourceCodeLocation?.endOffset ?? 0;
    }
  }

  return {
    textLength: text.length,
    records,
    headInsertOffset,
    scriptInsertOffset: scriptInsertOffset ?? text.length,
    hasBase,
    cssHrefs,
    parseErrorCount
  };
}
