// Unit tests for the sync engine (sourceMap / instrument / mutations): pure
// Node code, runnable under plain mocha without the VS Code host.

import * as assert from 'assert';
import { buildSourceMap, sourceOffsetForTextOffset, SourceMapData, WidRecord } from '../src/sync/sourceMap';
import { instrument } from '../src/sync/instrument';
import { mutationsToEdits, OffsetEdit } from '../src/sync/mutations';

const FIXTURE = `<!DOCTYPE html>
<!-- top comment -->
<html>
<head>
  <title>Fixture</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1 class="title">Hello</h1>
  <p>Some <b>bold</b> text</p>
  <ul>
    <li>One
    <li>Two
  </ul>
  <img src="pic.png">
</body>
</html>
`;

/** The nth mapped record with the given tag name. */
function findRecord ( map: SourceMapData, tagName: string, nth = 0 ): WidRecord {
  const matches = [ ...map.records.values() ].filter( r => r.tagName === tagName );
  assert.ok( matches.length > nth, `expected a <${ tagName }> record #${ nth }` );
  return matches[ nth ];
}

/** Apply offset edits (already sorted descending) to a string. */
function applyEdits ( text: string, edits: OffsetEdit[] ): string {
  let result = text;
  for ( const edit of edits ) { // edits arrive sorted descending
    result = result.slice( 0, edit.start ) + edit.text + result.slice( edit.end );
  }
  return result;
}

suite( 'sourceMap', () => {
  const map = buildSourceMap( FIXTURE );

  test( 'collects linked stylesheets', () => {
    assert.deepStrictEqual( map.cssHrefs, [ 'style.css' ] );
  } );

  test( 'maps element and inner ranges', () => {
    const h1 = findRecord( map, 'h1' );
    assert.strictEqual( FIXTURE.slice( ...h1.elementRange ), '<h1 class="title">Hello</h1>' );
    assert.ok( h1.innerRange );
    assert.strictEqual( FIXTURE.slice( ...h1.innerRange ), 'Hello' );
  } );

  test( 'maps attribute ranges', () => {
    const h1 = findRecord( map, 'h1' );
    const classRange = h1.attrRanges.get( 'class' );
    assert.ok( classRange );
    assert.strictEqual( FIXTURE.slice( ...classRange ), 'class="title"' );
  } );

  test( 'handles omitted end tags on <li>', () => {
    const li = findRecord( map, 'li', 0 );
    assert.ok( li.innerRange );
    assert.strictEqual( FIXTURE.slice( ...li.innerRange ), 'One\n    ' );
  } );

  test( 'void elements have no inner range', () => {
    const img = findRecord( map, 'img' );
    assert.strictEqual( img.innerRange, null );
  } );

  test( 'script goes before </body>', () => {
    assert.strictEqual( FIXTURE.slice( map.scriptInsertOffset, map.scriptInsertOffset + 7 ), '</body>' );
  } );

  test( 'maps rendered-text offsets to source offsets across tags', () => {
    const p = findRecord( map, 'p' );
    // Rendered text of the <p> is "Some bold text"; offset 10 is the 't' of "text".
    assert.ok( p.innerRange );
    const offset = sourceOffsetForTextOffset( FIXTURE, p.innerRange, 10 );
    assert.strictEqual( FIXTURE.slice( offset, offset + 4 ), 'text' );
  } );

  test( 'counts entities as single rendered characters', () => {
    const html = '<p>a&amp;b cde</p>';
    const innerRange: [ number, number ] = [ 3, html.indexOf( '</p>' ) ];
    // Rendered text "a&b cde": offset 4 is the 'c'.
    const offset = sourceOffsetForTextOffset( html, innerRange, 4 );
    assert.strictEqual( html.slice( offset, offset + 3 ), 'cde' );
  } );
} );

suite( 'instrument', () => {
  const map = buildSourceMap( FIXTURE );
  const html = instrument( FIXTURE, map, {
    nonce: 'NONCE',
    csp: "default-src 'none'",
    baseHref: 'https://example.test/base/',
    bridgeCssHref: 'https://example.test/bridge.css',
    bridgeScriptSrc: 'https://example.test/bridge.js',
    mapVersion: 3
  } );

  test( 'tags every addressable element and keeps source bytes', () => {
    const h1 = findRecord( map, 'h1' );
    assert.ok( html.includes( `<h1 class="title" data-wid="${ h1.wid }">Hello</h1>` ) );
    assert.ok( html.includes( '<!-- top comment -->' ) );
    assert.ok( html.startsWith( '<!DOCTYPE html>' ) );
    // Stripping our splices reproduces the original source exactly.
    const stripped = html
      .replace( / data-wid="\d+"/g, '' )
      .replace( /<meta http-equiv="Content-Security-Policy"[^>]*>/, '' )
      .replace( /<meta name="wysiwyg-map-version"[^>]*>/, '' )
      .replace( /<base [^>]*>/, '' )
      .replace( /<link rel="stylesheet" href="https:\/\/example\.test\/bridge\.css">/, '' )
      .replace( /<script type="module" nonce="NONCE"[^>]*><\/script>/, '' );
    assert.strictEqual( stripped, FIXTURE );
  } );

  test( 'injects head block and bridge script with map version', () => {
    assert.ok( html.includes( '<base href="https://example.test/base/">' ) );
    assert.ok( html.includes( '<meta name="wysiwyg-map-version" content="3">' ) );
    assert.ok( /<script[^>]*><\/script>\s*<\/body>/.test( html ) );
  } );
} );

suite( 'mutations', () => {
  const map = buildSourceMap( FIXTURE );

  test( 'innerHTML replaces only the element content', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [ { kind: 'innerHTML', wid: h1.wid, html: 'Hi <u>there</u>' } ], map, FIXTURE );
    const result = applyEdits( FIXTURE, edits );
    assert.ok( result.includes( '<h1 class="title">Hi <u>there</u></h1>' ) );
    assert.strictEqual( result.replace( 'Hi <u>there</u>', 'Hello' ), FIXTURE );
  } );

  test( 'setAttribute rewrites an existing attribute', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [ { kind: 'setAttribute', wid: h1.wid, name: 'class', value: 'title big' } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes( '<h1 class="title big">Hello</h1>' ) );
  } );

  test( 'setAttribute inserts a missing attribute before the closing bracket', () => {
    const p = findRecord( map, 'p' );
    const edits = mutationsToEdits( [ { kind: 'setAttribute', wid: p.wid, name: 'id', value: 'intro' } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes( '<p id="intro">Some <b>bold</b> text</p>' ) );
  } );

  test( 'setAttribute escapes quotes', () => {
    const p = findRecord( map, 'p' );
    const edits = mutationsToEdits( [ { kind: 'setAttribute', wid: p.wid, name: 'title', value: 'say "hi" & bye' } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes( 'title="say &quot;hi&quot; &amp; bye"' ) );
  } );

  test( 'removeAttribute removes the attribute and its leading space', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [ { kind: 'removeAttribute', wid: h1.wid, name: 'class' } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes( '<h1>Hello</h1>' ) );
  } );

  test( 'removeElement removes the whole line', () => {
    const p = findRecord( map, 'p' );
    const edits = mutationsToEdits( [ { kind: 'removeElement', wid: p.wid } ], map, FIXTURE );
    const result = applyEdits( FIXTURE, edits );
    assert.ok( !result.includes( '<p>' ) );
    assert.ok( result.includes( '  <h1 class="title">Hello</h1>\n  <ul>' ) );
  } );

  test( 'insertElement after a sibling copies its indentation', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [ {
      kind: 'insertElement',
      anchor: { siblingWid: h1.wid, position: 'after' },
      html: '<p>New paragraph</p>'
    } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes(
      '  <h1 class="title">Hello</h1>\n  <p>New paragraph</p>\n  <p>Some' ) );
  } );

  test( 'insertElement indents multi-line templates', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [ {
      kind: 'insertElement',
      anchor: { siblingWid: h1.wid, position: 'after' },
      html: '<ul>\n  <li>Item 1</li>\n</ul>'
    } ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes(
      '</h1>\n  <ul>\n    <li>Item 1</li>\n  </ul>\n  <p>Some' ) );
  } );

  test( 'batched attribute + innerHTML mutations apply together', () => {
    const h1 = findRecord( map, 'h1' );
    const edits = mutationsToEdits( [
      { kind: 'setAttribute', wid: h1.wid, name: 'class', value: 'title centered' },
      { kind: 'innerHTML', wid: h1.wid, html: 'Hey' }
    ], map, FIXTURE );
    assert.ok( applyEdits( FIXTURE, edits ).includes( '<h1 class="title centered">Hey</h1>' ) );
  } );
} );
