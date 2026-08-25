// Produces the HTML actually rendered in the preview webview by splicing
// instrumentation into the raw source text: data-wid attributes, the CSP meta
// tag, an optional <base> (so relative CSS/images resolve), the bridge
// stylesheet, and the bridge script. The source is never regenerated from a
// parse tree, so the preview shows exactly what the user wrote.

import type { SourceMapData } from './sourceMap';

export interface InstrumentOptions {
  nonce: string;
  /** Full content value for the Content-Security-Policy meta tag. */
  csp: string;
  /** Webview URI (with trailing slash) of the document's directory, or null to skip <base>. */
  baseHref: string | null;
  bridgeCssHref: string;
  bridgeScriptSrc: string;
  mapVersion: number;
}

interface Splice {
  offset: number;
  text: string;
}

/**
 * Produce the HTML rendered in the webview by splicing instrumentation into the
 * raw source text: data-wid attributes on every addressable element, the CSP
 * meta tag, an optional <base>, the bridge stylesheet, and the bridge script.
 * The source text itself is never regenerated from a parse tree, so everything
 * the user wrote renders exactly as written.
 */
export function instrument ( text: string, map: SourceMapData, opts: InstrumentOptions ): string {
  const splices: Splice[] = [];

  for ( const record of map.records.values() ) {
    splices.push( {
      offset: record.attrInsertOffset,
      text: ` data-wid="${ record.wid }"`
    } );
  }

  const headParts = [
    `<meta http-equiv="Content-Security-Policy" content="${ opts.csp }">`,
    `<meta name="wysiwyg-map-version" content="${ opts.mapVersion }">`
  ];
  if ( opts.baseHref !== null && !map.hasBase ) {
    headParts.push( `<base href="${ opts.baseHref }">` );
  }
  headParts.push( `<link rel="stylesheet" href="${ opts.bridgeCssHref }">` );
  splices.push( { offset: map.headInsertOffset, text: headParts.join( '' ) } );

  // type="module" because tsc emits `export {}` — a syntax error in classic scripts.
  splices.push( {
    offset: map.scriptInsertOffset,
    text: `<script type="module" nonce="${ opts.nonce }" src="${ opts.bridgeScriptSrc }"></script>`
  } );

  // Apply from the end of the text backwards so earlier offsets stay valid.
  splices.sort( ( a, b ) => b.offset - a.offset );
  let result = text;
  for ( const splice of splices ) {
    result = result.slice( 0, splice.offset ) + splice.text + result.slice( splice.offset );
  }
  return result;
}
