// Unit tests for the completion provider's pure logic (src/completionLogic.ts):
// pure Node code, runnable under plain mocha without the VS Code host.
// The fixture below mirrors the real shape of demo/css/styles.css's
// "ranks"/"status"/"indentation levels"/"proposal" groups and the
// "#thisPart, #nextPart" id pair.

import * as assert from 'assert';
import { buildSourceMap } from '../src/sync/sourceMap';
import {
  alreadyTypedTokensOf, ancestorClassesOf, buildCompletionEntries, currentTokenOf,
  filterByAncestorScope, matchAttributeContext, sortByGroup, withRanksStatusCombos
} from '../src/completionLogic';
import type { CssIndexData } from '../src/shared/protocol';

const RANKS = [ 'subclass', 'infraclass', 'order', 'suborder', 'family', 'subfamily', 'commonName' ];
const STATUS = [ 'introduced', 'nonBreeder', 'vagrant', 'extinct', 'endemic', 'endemicBreeder' ];
const LEVELS = [ 'level-0', 'level-1', 'level-2', 'level-3', 'level-4' ];
const PROPOSAL = [ 'pendingProposal', 'resolvedProposal', 'proposalNeeded' ];

function makeIndex (): CssIndexData {
  const classGroups: Record<string, string> = {};
  const classGroupOrder: Record<string, number> = {};
  let offset = 0;
  const tag = ( names: string[], group: string ) => {
    for ( const name of names ) {
      classGroups[ name ] = group;
      classGroupOrder[ name ] = offset++;
    }
  };
  tag( PROPOSAL, 'proposal' );
  tag( RANKS, 'ranks' );
  tag( STATUS, 'status' );
  tag( LEVELS, 'indentation levels' );

  const allClassNames = [ ...RANKS, ...STATUS, ...LEVELS, ...PROPOSAL, 'info', 'banner' ];

  return {
    classes: allClassNames.map( ( name ) => ( { name, file: 'styles.css' } ) ),
    ids: [
      { name: 'thisPart', file: 'styles.css' },
      { name: 'nextPart', file: 'styles.css' },
      { name: 'saccPageLinkBlock', file: 'styles.css' }
    ],
    files: [ 'styles.css' ],
    importedFiles: [],
    classColors: {},
    menuPlacements: {},
    classGroups,
    classGroupOrder,
    fileGroups: { 'styles.css': [ 'proposal', 'ranks', 'status', 'indentation levels' ] },
    idGroups: { thisPart: 'g1', nextPart: 'g1' },
    idGroupOrder: { thisPart: 49, nextPart: 60 },
    groupAncestorClass: { 'indentation levels': 'familySpeciesList' }
  };
}

suite( 'matchAttributeContext', () => {
  test( 'matches an open class="..." value', () => {
    const result = matchAttributeContext( '<li class="commonName ' );
    assert.deepStrictEqual( result, { attr: 'class', valueSoFar: 'commonName ' } );
  } );

  test( 'matches an open id=\'...\' value (single quotes)', () => {
    const result = matchAttributeContext( "<div id='this" );
    assert.deepStrictEqual( result, { attr: 'id', valueSoFar: 'this' } );
  } );

  test( 'does not match once the quote has closed', () => {
    assert.strictEqual( matchAttributeContext( '<div class="foo"> id=' ), undefined );
  } );

  test( 'does not false-match "valid=" or "myclassName="', () => {
    assert.strictEqual( matchAttributeContext( '<input valid="' ), undefined );
    assert.strictEqual( matchAttributeContext( '<div myclassName="' ), undefined );
  } );

  test( 'matches the second attribute on the same tag', () => {
    const result = matchAttributeContext( '<div class="a" id="' );
    assert.deepStrictEqual( result, { attr: 'id', valueSoFar: '' } );
  } );
} );

suite( 'currentTokenOf / alreadyTypedTokensOf', () => {
  test( 'currentTokenOf is the trailing partial word', () => {
    assert.strictEqual( currentTokenOf( 'commonName vag' ), 'vag' );
    assert.strictEqual( currentTokenOf( 'commonName ' ), '' );
    assert.strictEqual( currentTokenOf( '' ), '' );
  } );

  test( 'alreadyTypedTokensOf excludes the in-progress token', () => {
    assert.deepStrictEqual( [ ...alreadyTypedTokensOf( 'commonName vag' ) ], [ 'commonName' ] );
    assert.deepStrictEqual( [ ...alreadyTypedTokensOf( '' ) ], [] );
  } );
} );

suite( 'sortByGroup', () => {
  test( 'grouped classes stay adjacent, in CSS source order; groups ordered alphabetically', () => {
    const index = makeIndex();
    const ordered = sortByGroup( index.classes, index.classGroups, index.classGroupOrder, true );
    const names = ordered.map( ( e ) => e.name );

    // ungrouped ("banner", "info") come first, alphabetical
    assert.deepStrictEqual( names.slice( 0, 2 ), [ 'banner', 'info' ] );

    // "indentation levels" < "proposal" < "ranks" < "status" alphabetically
    const levelsStart = names.indexOf( 'level-0' );
    assert.deepStrictEqual( names.slice( levelsStart, levelsStart + 5 ), LEVELS );
    const ranksStart = names.indexOf( 'subclass' );
    assert.deepStrictEqual( names.slice( ranksStart, ranksStart + RANKS.length ), RANKS );
    const statusStart = names.indexOf( 'introduced' );
    assert.deepStrictEqual( names.slice( statusStart, statusStart + STATUS.length ), STATUS );
  } );

  test( 'id groups are ordered by their own earliest member, not alphabetically', () => {
    const index = makeIndex();
    const ordered = sortByGroup( index.ids, index.idGroups, index.idGroupOrder, false );
    const names = ordered.map( ( e ) => e.name );
    assert.deepStrictEqual( names, [ 'saccPageLinkBlock', 'thisPart', 'nextPart' ] );
  } );
} );

suite( 'withRanksStatusCombos', () => {
  test( 'appends "commonName <status>" combos right after the last ranks entry, in status source order', () => {
    const index = makeIndex();
    const ordered = sortByGroup( index.classes, index.classGroups, index.classGroupOrder, true );
    const withCombos = withRanksStatusCombos( ordered, index );

    const commonNameIndex = withCombos.findIndex( ( e ) => e.name === 'commonName' );
    const following = withCombos.slice( commonNameIndex + 1, commonNameIndex + 1 + STATUS.length );
    assert.deepStrictEqual( following.map( ( e ) => e.name ), STATUS.map( ( s ) => `commonName ${ s }` ) );
    assert.ok( following.every( ( e ) => e.isCombo ) );
  } );

  test( 'is a no-op when the CSS has no "status" group', () => {
    const index = makeIndex();
    for ( const name of STATUS ) delete index.classGroups[ name ];
    const ordered = sortByGroup( index.classes, index.classGroups, index.classGroupOrder, true );
    assert.deepStrictEqual( withRanksStatusCombos( ordered, index ), ordered );
  } );

  test( 'is a no-op when the CSS has no "ranks" group', () => {
    const index = makeIndex();
    for ( const name of RANKS ) delete index.classGroups[ name ];
    const ordered = sortByGroup( index.classes, index.classGroups, index.classGroupOrder, true );
    assert.deepStrictEqual( withRanksStatusCombos( ordered, index ), ordered );
  } );
} );

suite( 'filterByAncestorScope', () => {
  test( 'excludes level-N classes when the ancestor set lacks familySpeciesList', () => {
    const index = makeIndex();
    const filtered = filterByAncestorScope( index.classes, index, new Set() );
    assert.ok( LEVELS.every( ( level ) => !filtered.some( ( e ) => e.name === level ) ) );
    // unrelated classes are untouched
    assert.ok( filtered.some( ( e ) => e.name === 'commonName' ) );
  } );

  test( 'includes level-N classes when the ancestor set has familySpeciesList', () => {
    const index = makeIndex();
    const filtered = filterByAncestorScope( index.classes, index, new Set( [ 'familySpeciesList' ] ) );
    assert.ok( LEVELS.every( ( level ) => filtered.some( ( e ) => e.name === level ) ) );
  } );
} );

suite( 'buildCompletionEntries', () => {
  test( 'first token in an empty class="" value: grouped/ordered, level-N hidden, combos appended after commonName', () => {
    const index = makeIndex();
    const entries = buildCompletionEntries( index, 'class', '', new Set() );
    const names = entries.map( ( e ) => e.name );

    assert.ok( !names.includes( 'level-0' ) );
    const commonNameIndex = names.indexOf( 'commonName' );
    assert.deepStrictEqual(
      names.slice( commonNameIndex + 1, commonNameIndex + 1 + STATUS.length ),
      STATUS.map( ( s ) => `commonName ${ s }` )
    );
  } );

  test( 'second token onward: no combos, and the first token is excluded from suggestions', () => {
    const index = makeIndex();
    const entries = buildCompletionEntries( index, 'class', 'commonName ', new Set() );
    const names = entries.map( ( e ) => e.name );
    assert.ok( !names.includes( 'commonName' ) );
    assert.ok( !names.some( ( n ) => n.startsWith( 'commonName ' ) ) );
  } );

  test( 'level-N classes reappear once familySpeciesList is in the ancestor set', () => {
    const index = makeIndex();
    const entries = buildCompletionEntries( index, 'class', '', new Set( [ 'familySpeciesList' ] ) );
    assert.ok( entries.some( ( e ) => e.name === 'level-2' ) );
  } );

  test( 'id completions keep #thisPart/#nextPart adjacent', () => {
    const index = makeIndex();
    const entries = buildCompletionEntries( index, 'id', '', new Set() );
    const names = entries.map( ( e ) => e.name );
    const thisPartIndex = names.indexOf( 'thisPart' );
    assert.strictEqual( names[ thisPartIndex + 1 ], 'nextPart' );
  } );
} );

suite( 'ancestorClassesOf', () => {
  test( 'collects class names from every ancestor, not the element itself', () => {
    const html = '<div class="familySpeciesList"><ul><li class="level-0">x</li></ul></div>';
    const map = buildSourceMap( html );
    const offset = html.indexOf( 'class="level-0"' );
    const classes = ancestorClassesOf( map, offset );
    assert.ok( classes.has( 'familySpeciesList' ) );
    assert.ok( !classes.has( 'level-0' ) );
  } );

  test( 'returns an empty set for the outermost element itself (no ancestors, and self is excluded)', () => {
    const html = '<div class="familySpeciesList">x</div>';
    const map = buildSourceMap( html );
    assert.strictEqual( ancestorClassesOf( map, 0 ).size, 0 );
  } );
} );
