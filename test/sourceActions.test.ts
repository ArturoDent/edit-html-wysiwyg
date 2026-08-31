// Unit tests for source-mode sidebar actions (wrap/unwrap/class/style/insert
// logic in src/session/sourceActions.ts): pure Node code, runnable under
// plain mocha without the VS Code host.

import * as assert from 'assert';
import { buildSourceMap, SourceMapData, WidRecord } from '../src/sync/sourceMap';
import {
  classMutation, insertLinkAtCaret, insertMutation, styleMutation, toggleFormat, wrapEntireElementInSpan,
  wrapWithAnchor, wrapWithSpan
} from '../src/session/sourceActions';
import type { OffsetEdit } from '../src/sync/mutations';

const FIXTURE = `<!DOCTYPE html>
<html>
<body>
  <h1 class="title" style="color: red">Hello</h1>
  <p>Some <b>bold words</b> in plain text</p>
  <ul>
    <li>One</li>
    <li>Two</li>
  </ul>
</body>
</html>
`;

const map: SourceMapData = buildSourceMap( FIXTURE );

/** The nth mapped fixture record with the given tag name. */
function findRecord ( tagName: string, nth = 0 ): WidRecord {
  const matches = [ ...map.records.values() ].filter( r => r.tagName === tagName );
  assert.ok( matches.length > nth, `expected <${ tagName }> #${ nth }` );
  return matches[ nth ];
}

/** Apply offset edits to a string (sorting descending first). */
function applyEdits ( text: string, edits: OffsetEdit[] ): string {
  const sorted = [ ...edits ].sort( ( a, b ) => b.start - a.start || b.end - a.end );
  let result = text;
  for ( const edit of sorted ) {
    result = result.slice( 0, edit.start ) + edit.text + result.slice( edit.end );
  }
  return result;
}

suite( 'sourceActions', () => {
  test( 'toggleFormat wraps a plain text selection', () => {
    const start = FIXTURE.indexOf( 'plain' );
    const result = toggleFormat( map, FIXTURE, start, start + 5, 'italic' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes( '<i>plain</i> text' ) );
    }
  } );

  test( 'toggleFormat unwraps when the selection is already wrapped', () => {
    const start = FIXTURE.indexOf( 'bold words' );
    const result = toggleFormat( map, FIXTURE, start, start + 4, 'bold' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes( '<p>Some bold words in plain text</p>' ) );
    }
  } );

  test( 'toggleFormat unwraps a wrapper fully contained in the selection', () => {
    const start = FIXTURE.indexOf( 'Some' );
    const end = FIXTURE.indexOf( '</b> in' ) + 4; // "Some <b>bold words</b>"
    const result = toggleFormat( map, FIXTURE, start, end, 'bold' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes( '<p>Some bold words in plain text</p>' ) );
    }
  } );

  test( 'toggleFormat unwraps a wrapper selected exactly including its tags', () => {
    const start = FIXTURE.indexOf( '<b>' );
    const end = FIXTURE.indexOf( '</b>' ) + 4;
    const result = toggleFormat( map, FIXTURE, start, end, 'bold' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes( '<p>Some bold words in plain text</p>' ) );
    }
  } );

  test( 'toggleFormat rejects a selection spanning elements', () => {
    const start = FIXTURE.indexOf( 'Some' );
    const end = FIXTURE.indexOf( 'words</b>' ) + 5; // reaches into the <b>
    const result = toggleFormat( map, FIXTURE, start, end, 'underline' );
    assert.strictEqual( result.kind, 'none' );
  } );

  test( 'wrapWithSpan rejects offsets inside a tag', () => {
    const inTag = FIXTURE.indexOf( 'class="title"' );
    const result = wrapWithSpan( map, FIXTURE, inTag, inTag + 5, 'class="x"' );
    assert.strictEqual( result.kind, 'none' );
  } );

  test( 'wrapWithSpan wraps a valid selection', () => {
    const start = FIXTURE.indexOf( 'One' );
    const result = wrapWithSpan( map, FIXTURE, start, start + 3, 'class="info"' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes( '<li><span class="info">One</span></li>' ) );
    }
  } );

  test( 'wrapEntireElementInSpan wraps a pure format tag\'s whole content', () => {
    const b = findRecord( 'b' );
    const result = wrapEntireElementInSpan( b, FIXTURE, 'class="extinct"' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes(
        '<b><span class="extinct">bold words</span></b>' ) );
    }
  } );

  test( 'classMutation merges and dedupes class names', () => {
    const h1 = findRecord( 'h1' );
    const result = classMutation( h1, 'title big', 'add' );
    assert.deepStrictEqual( result, {
      kind: 'mutations',
      mutations: [ { kind: 'setAttribute', wid: h1.wid, name: 'class', value: 'title big' } ]
    } );
  } );

  test( 'classMutation removing the last class removes the attribute', () => {
    const h1 = findRecord( 'h1' );
    const result = classMutation( h1, 'title', 'remove' );
    // h1 also has a style attribute, so it keeps its tags and only loses class.
    assert.deepStrictEqual( result, {
      kind: 'mutations',
      mutations: [ { kind: 'removeAttribute', wid: h1.wid, name: 'class' } ]
    } );
  } );

  test( 'classMutation unwraps a bare span when its last class is removed', () => {
    const html = '<p>Hi <span class="pinkish">South American</span> birds</p>';
    const spanMap = buildSourceMap( html );
    const span = [ ...spanMap.records.values() ].find( ( r ) => r.tagName === 'span' );
    assert.ok( span );
    const result = classMutation( span, 'pinkish', 'remove' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.strictEqual( applyEdits( html, result.edits ), '<p>Hi South American birds</p>' );
    }
  } );

  test( 'styleMutation merges into an existing style attribute', () => {
    const h1 = findRecord( 'h1' );
    const result = styleMutation( h1, 'text-align', 'center' );
    assert.deepStrictEqual( result, {
      kind: 'mutations',
      mutations: [ {
        kind: 'setAttribute', wid: h1.wid, name: 'style',
        value: 'color: red; text-align: center'
      } ]
    } );
  } );

  test( 'styleMutation removes the style attribute when clearing its only declaration', () => {
    const h1 = findRecord( 'h1' );
    const result = styleMutation( h1, 'color', '' );
    assert.deepStrictEqual( result, {
      kind: 'mutations',
      mutations: [ { kind: 'removeAttribute', wid: h1.wid, name: 'style' } ]
    } );
  } );

  test( 'insertMutation anchors li insertion to the enclosing list item', () => {
    const li = findRecord( 'li', 0 );
    const result = insertMutation( map, li, 'li' );
    assert.strictEqual( result.kind, 'mutations' );
    if ( result.kind === 'mutations' && result.mutations[ 0 ].kind === 'insertElement' ) {
      assert.deepStrictEqual( result.mutations[ 0 ].anchor, { siblingWid: li.wid, position: 'after' } );
    }
  } );

  test( 'insertMutation refuses li outside a list', () => {
    const p = findRecord( 'p' );
    const result = insertMutation( map, p, 'li' );
    assert.strictEqual( result.kind, 'none' );
  } );

  test( 'wrapWithAnchor wraps the selected text as the link text, escaping the href', () => {
    const start = FIXTURE.indexOf( 'One' );
    const result = wrapWithAnchor( map, FIXTURE, start, start + 3, 'http://example.com/?a=1&b="2"' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes(
        '<li><a href="http://example.com/?a=1&amp;b=&quot;2&quot;">One</a></li>' ) );
    }
  } );

  test( 'insertLinkAtCaret inserts a placeholder link at the given offset', () => {
    const at = FIXTURE.indexOf( 'in plain text' );
    const result = insertLinkAtCaret( FIXTURE, at, 'http://example.com/' );
    assert.strictEqual( result.kind, 'edits' );
    if ( result.kind === 'edits' ) {
      assert.ok( applyEdits( FIXTURE, result.edits ).includes(
        '<a href="http://example.com/">link text</a>in plain text' ) );
    }
  } );

  test( 'insertLinkAtCaret refuses an offset inside a tag', () => {
    const at = FIXTURE.indexOf( 'class="title"' );
    const result = insertLinkAtCaret( FIXTURE, at, 'http://example.com/' );
    assert.strictEqual( result.kind, 'none' );
  } );
} );
