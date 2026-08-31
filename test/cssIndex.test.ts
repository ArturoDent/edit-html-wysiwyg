// Unit tests for the CSS analysis (class colors, "wysiwyg" category
// markers, and freeform "wysiwyg" groups in src/css/cssIndex.ts): pure Node
// code, runnable under plain mocha without the VS Code host.

import * as assert from 'assert';
import * as path from 'path';
import { buildCssIndex, extractCssInfo, findGroupInsertionOffset, resolveCssHref } from '../src/css/cssIndex';

suite( 'extractCssInfo', () => {
  test( 'collects class colors and marker placements', () => {
    const info = extractCssInfo( `
.info { color: blue; }
.rare {
  color: teal; /* wysiwyg: status */
}
.mythical { color: gold; /* wysiwyg: top */ }
.plain { color: gray; }
` );
    assert.strictEqual( info.classColors[ 'info' ], 'blue' );
    assert.strictEqual( info.classColors[ 'rare' ], 'teal' );
    assert.strictEqual( info.menuPlacements[ 'rare' ], 'status' );
    assert.strictEqual( info.menuPlacements[ 'mythical' ], 'top' );
    assert.strictEqual( info.menuPlacements[ 'plain' ], undefined );
    assert.ok( info.classNames.includes( 'plain' ) );
  } );

  test( 'ignores markers on compound and non-class selectors', () => {
    const info = extractCssInfo( `
.commonName.vagrant { color: #92CDDC; /* wysiwyg: ranks */ }
#footer { color: red; /* wysiwyg: top */ }
` );
    assert.strictEqual( info.classColors[ 'commonName vagrant' ], '#92CDDC' );
    assert.deepStrictEqual( info.menuPlacements, {} );
  } );

  test( 'marker without a color still records a placement', () => {
    const info = extractCssInfo( `.tbd { /* wysiwyg: proposals */ }` );
    assert.strictEqual( info.menuPlacements[ 'tbd' ], 'proposals' );
  } );

  test( 'a comment outside any rule block is not a placement', () => {
    const info = extractCssInfo( `
/* wysiwyg: status */
.loose { color: green; }
` );
    assert.deepStrictEqual( info.menuPlacements, {} );
    assert.strictEqual( info.classColors[ 'loose' ], 'green' );
  } );

  test( 'invalid category markers are ignored', () => {
    const info = extractCssInfo( `.x { color: red; /* wysiwyg: nonsense */ }` );
    assert.deepStrictEqual( info.menuPlacements, {} );
  } );

  test( 'collects @import url(...) and @import "..." specifiers, in source order', () => {
    const info = extractCssInfo( `
@import url("../styles.css");
@import "foo.css";
.local { color: red; }
` );
    assert.deepStrictEqual( info.importSpecifiers, [ '../styles.css', 'foo.css' ] );
  } );
} );

suite( 'extractCssInfo: freeform "wysiwyg" groups', () => {
  test( 'a standalone comment before a run of rules tags them all with a freeform group', () => {
    const info = extractCssInfo( `
/* wysiwyg: banner */
.banner-a { color: red; }
.banner-b { color: blue; }
` );
    assert.strictEqual( info.classGroups[ 'banner-a' ], 'banner' );
    assert.strictEqual( info.classGroups[ 'banner-b' ], 'banner' );
    assert.deepStrictEqual( info.groupNames, [ 'banner' ] );
  } );

  test( 'the active group continues across non-marker comments between rules', () => {
    const info = extractCssInfo( `
/* wysiwyg: proposal */
.pendingProposal   { color: fuchsia; }
/* so links match the rest of the text for pending proposals */
.pendingProposal a { color: fuchsia; }
` );
    assert.strictEqual( info.classGroups[ 'pendingProposal' ], 'proposal' );
  } );

  test( 'a blank line between top-level rules ends the active group', () => {
    const info = extractCssInfo( `
/* wysiwyg: status */
.introduced { color: gray; }

.notTagged { color: black; }
` );
    assert.strictEqual( info.classGroups[ 'introduced' ], 'status' );
    assert.strictEqual( info.classGroups[ 'notTagged' ], undefined );
  } );

  test( 'a new marker with no intervening blank line replaces the active group outright, with no auto-namespacing', () => {
    const info = extractCssInfo( `
/* wysiwyg: ranks */
.subclass { color: purple; }
/* wysiwyg: ranks.commonName */
.commonName { color: green; }
` );
    assert.strictEqual( info.classGroups[ 'subclass' ], 'ranks' );
    assert.strictEqual( info.classGroups[ 'commonName' ], 'ranks.commonName' );
  } );

  test( '"wysiwyg: none" (any casing) clears the active group without creating a literal "none" group', () => {
    const info = extractCssInfo( `
/* wysiwyg: status */
.a { color: red; }
/* wysiwyg: none */
.b { color: blue; }
/* wysiwyg: NoNe */
.c { color: green; }
` );
    assert.strictEqual( info.classGroups[ 'a' ], 'status' );
    assert.strictEqual( info.classGroups[ 'b' ], undefined );
    assert.strictEqual( info.classGroups[ 'c' ], undefined );
    assert.deepStrictEqual( info.groupNames, [ 'status' ] );
  } );

  test( 'a compound selector does not retag a class already tagged by its own standalone rule', () => {
    const info = extractCssInfo( `
/* wysiwyg: status */
.introduced { color: gray; }

/* wysiwyg: ranks.commonName */
.commonName { color: green; }
.commonName.introduced { color: silver; }
` );
    assert.strictEqual( info.classGroups[ 'introduced' ], 'status' );
    assert.strictEqual( info.classGroups[ 'commonName' ], 'ranks.commonName' );
  } );

  test( 'a class combined with a type selector via a combinator still gets tagged (familySpeciesList/level-N case)', () => {
    // Verbatim shape of demo/css/styles.css: familySpeciesList itself is
    // deliberately left ungrouped (its own item); the marker starts after
    // the blank line, so only the level-N rules join "indentation levels".
    const info = extractCssInfo( `
.familySpeciesList { --indent-step: 1rem; margin: 30px 0; }

/* wysiwyg: indentation levels */
.familySpeciesList>ul>li.level-0 { padding-left: calc(0 * var(--indent-step)); }
.familySpeciesList>ul>li.level-1 { padding-left: calc(1 * var(--indent-step)); }
` );
    assert.strictEqual( info.classGroups[ 'familySpeciesList' ], undefined );
    assert.strictEqual( info.classGroups[ 'level-0' ], 'indentation levels' );
    assert.strictEqual( info.classGroups[ 'level-1' ], 'indentation levels' );
  } );

  test( 'a class-only segment separated by a descendant combinator from an id-only segment still gets tagged', () => {
    const info = extractCssInfo( `
/* wysiwyg: widgets */
#foo .bar { color: black; }
` );
    assert.strictEqual( info.classGroups[ 'bar' ], 'widgets' );
  } );

  test( 'a comment inside a nested at-rule block is never a candidate group marker', () => {
    const info = extractCssInfo( `
@supports (color: red) { /* wysiwyg: fake */ .inner { color: red; } }
.after { color: blue; }
` );
    assert.strictEqual( info.classGroups[ 'inner' ], undefined );
    assert.strictEqual( info.classGroups[ 'after' ], undefined );
    assert.deepStrictEqual( info.groupNames, [] );
  } );

  test( 'the OLD in-block "wysiwyg" marker (menuPlacements) is invisible to the new group system, and vice versa', () => {
    const info = extractCssInfo( '.pinkish { color: #c3a7a7; /* wysiwyg: status */ }' );
    assert.strictEqual( info.menuPlacements[ 'pinkish' ], 'status' );
    assert.strictEqual( info.classGroups[ 'pinkish' ], undefined );
  } );

  test( 'a marker immediately followed by a blank line is cancelled by it', () => {
    const info = extractCssInfo( `
/* wysiwyg: banner */

.notTagged { color: red; }
` );
    assert.strictEqual( info.classGroups[ 'notTagged' ], undefined );
  } );

  test( 'groupNames collects every distinct group, sorted alphabetically regardless of source order', () => {
    const info = extractCssInfo( `
/* wysiwyg: zeta */
.z { color: red; }

/* wysiwyg: alpha */
.a { color: blue; }
` );
    assert.deepStrictEqual( info.groupNames, [ 'alpha', 'zeta' ] );
  } );

  test( 'classGroupOrder reflects CSS source order within a group, not alphabetical order', () => {
    const info = extractCssInfo( `
/* wysiwyg: ranks */
.subclass { color: purple; }
.infraclass { color: blue; }
.order { color: red; }
` );
    const bySourceOrder = [ 'subclass', 'infraclass', 'order' ]
      .sort( ( a, b ) => info.classGroupOrder[ a ] - info.classGroupOrder[ b ] );
    assert.deepStrictEqual( bySourceOrder, [ 'subclass', 'infraclass', 'order' ] );
  } );
} );

suite( 'extractCssInfo: idGroups', () => {
  test( 'ids sharing a bare selector list are grouped together, in source order', () => {
    const info = extractCssInfo( `#thisPart, #nextPart { font-size: 18pt; }` );
    assert.strictEqual( info.idGroups[ 'thisPart' ], info.idGroups[ 'nextPart' ] );
    assert.ok( info.idGroupOrder[ 'thisPart' ] < info.idGroupOrder[ 'nextPart' ] );
  } );

  test( 'a single-id rule is not grouped', () => {
    const info = extractCssInfo( `#saccPageLinkBlock { margin: 20px 0; }` );
    assert.strictEqual( info.idGroups[ 'saccPageLinkBlock' ], undefined );
  } );

  test( 'a compound selector (id plus class) in the list breaks the "bare id" grouping entirely', () => {
    const info = extractCssInfo( `#a.foo, #b { color: red; }` );
    assert.strictEqual( info.idGroups[ 'a' ], undefined );
    assert.strictEqual( info.idGroups[ 'b' ], undefined );
  } );

  test( 'two unrelated id-groups from different rules get distinct group keys', () => {
    const info = extractCssInfo( `#thisPart, #nextPart { font-size: 18pt; }\n#other, #another { color: red; }` );
    assert.notStrictEqual( info.idGroups[ 'thisPart' ], info.idGroups[ 'other' ] );
  } );
} );

suite( 'extractCssInfo: groupAncestorClass', () => {
  test( 'a group whose rules all share the same leading ancestor class gets that ancestor recorded', () => {
    const info = extractCssInfo( `
/* wysiwyg: indentation levels */
.familySpeciesList>ul>li.level-0 { padding-left: 0; }
.familySpeciesList>ul>li.level-1 { padding-left: 1rem; }
` );
    assert.strictEqual( info.groupAncestorClass[ 'indentation levels' ], 'familySpeciesList' );
  } );

  test( 'a flat group (no combinator in any of its rules) gets no ancestor', () => {
    const info = extractCssInfo( `
/* wysiwyg: ranks */
.subclass { color: purple; }
.commonName { color: green; }
` );
    assert.strictEqual( info.groupAncestorClass[ 'ranks' ], undefined );
  } );

  test( 'a group whose rules disagree on the leading ancestor class gets no ancestor', () => {
    const info = extractCssInfo( `
/* wysiwyg: mixed */
.familySpeciesList>ul>li.level-0 { padding-left: 0; }
.otherContainer>ul>li.level-1 { padding-left: 1rem; }
` );
    assert.strictEqual( info.groupAncestorClass[ 'mixed' ], undefined );
  } );
} );

suite( 'findGroupInsertionOffset', () => {
  test( 'finds the offset right after the last rule with a matching group', () => {
    const css = `/* wysiwyg: other */
.c { color: green; }
`;
    const idx = css.indexOf( '.c { color: green; }' ) + '.c { color: green; }'.length;
    assert.strictEqual( findGroupInsertionOffset( css, 'other' ), idx );
  } );

  test( 'when the same group appears in two disjoint blocks, the last occurrence wins', () => {
    const css = `/* wysiwyg: banner */
.a { color: red; }
.b { color: blue; }

/* wysiwyg: other */
.c { color: green; }

/* wysiwyg: banner */
.d { color: purple; }
`;
    const idx = css.indexOf( '.d { color: purple; }' ) + '.d { color: purple; }'.length;
    assert.strictEqual( findGroupInsertionOffset( css, 'banner' ), idx );
  } );

  test( 'returns undefined when the group is not found anywhere in the file', () => {
    const css = `/* wysiwyg: other */
.c { color: green; }
`;
    assert.strictEqual( findGroupInsertionOffset( css, 'missing' ), undefined );
  } );
} );

suite( 'buildCssIndex: @import resolution', () => {
  const baseDir = path.join( __dirname, 'fixtures-not-on-disk' );
  const abs = ( href: string ) => resolveCssHref( baseDir, href );

  test( 'one-level @import contributes classes under its own resolved file', () => {
    const files: Record<string, string> = {
      [ abs( 'main.css' ) ]: '@import url("./base.css");\n.local { color: red; }',
      [ abs( 'base.css' ) ]: '.info { color: blue; }'
    };
    const index = buildCssIndex( baseDir, [ 'main.css' ], ( p ) => files[ p ] );
    assert.deepStrictEqual( index.importedFiles, [ 'base.css' ] );
    assert.strictEqual( index.classes.find( ( c ) => c.name === 'info' )?.file, 'base.css' );
  } );

  test( 'multi-level import chain is followed to any depth', () => {
    const files: Record<string, string> = {
      [ abs( 'main.css' ) ]: '@import "./base.css";\n.local{color:red}',
      [ abs( 'base.css' ) ]: '@import "./deep/tokens.css";\n.info{color:blue}',
      [ abs( 'deep/tokens.css' ) ]: '.token{color:green} #root{color:black}'
    };
    const index = buildCssIndex( baseDir, [ 'main.css' ], ( p ) => files[ p ] );
    assert.deepStrictEqual( index.importedFiles, [ 'base.css', 'deep/tokens.css' ] );
    assert.ok( index.classes.some( ( c ) => c.name === 'token' && c.file === 'deep/tokens.css' ) );
    assert.ok( index.ids.some( ( i ) => i.name === 'root' ) );
  } );

  test( 'circular imports do not hang or crash', () => {
    const files: Record<string, string> = {
      [ abs( 'a.css' ) ]: '@import "./b.css"; .a{color:red}',
      [ abs( 'b.css' ) ]: '@import "./a.css"; .b{color:blue}'
    };
    const index = buildCssIndex( baseDir, [ 'a.css' ], ( p ) => files[ p ] );
    assert.deepStrictEqual( index.importedFiles, [ 'b.css' ] );
    assert.ok( index.classes.some( ( c ) => c.name === 'a' ) );
    assert.ok( index.classes.some( ( c ) => c.name === 'b' ) );
  } );

  test( 'a missing imported file is silently skipped', () => {
    const files: Record<string, string> = {
      [ abs( 'x.css' ) ]: '@import "./missing.css"; .x{color:red}'
    };
    const index = buildCssIndex( baseDir, [ 'x.css' ], ( p ) => files[ p ] );
    assert.deepStrictEqual( index.importedFiles, [] );
    assert.ok( index.classes.some( ( c ) => c.name === 'x' ) );
  } );

  test( 'first occurrence wins across local-then-imports order', () => {
    const files: Record<string, string> = {
      [ abs( 'top.css' ) ]: '@import "./shared.css"; .dup{color:red}',
      [ abs( 'shared.css' ) ]: '.dup{color:blue}'
    };
    const index = buildCssIndex( baseDir, [ 'top.css' ], ( p ) => files[ p ] );
    assert.strictEqual( index.classes.find( ( c ) => c.name === 'dup' )?.file, 'top.css' );
  } );

  test( 'a directly-linked file that is also @imported elsewhere is not duplicated into importedFiles', () => {
    const files: Record<string, string> = {
      [ abs( 'a.css' ) ]: '@import "./b.css"; .a{color:red}',
      [ abs( 'b.css' ) ]: '.b{color:blue}'
    };
    const index = buildCssIndex( baseDir, [ 'a.css', 'b.css' ], ( p ) => files[ p ] );
    assert.deepStrictEqual( index.importedFiles, [] );
    assert.deepStrictEqual( index.files, [ 'a.css', 'b.css' ] );
  } );

  test( 'classGroups merges across files with later-file-wins (mirrors classColors/menuPlacements precedent); fileGroups stays per-file', () => {
    const files: Record<string, string> = {
      [ abs( 'a.css' ) ]: '/* wysiwyg: from-a */\n.shared { color: red; }',
      [ abs( 'b.css' ) ]: '/* wysiwyg: from-b */\n.shared { color: blue; }\n.onlyB { color: green; }'
    };
    const index = buildCssIndex( baseDir, [ 'a.css', 'b.css' ], ( p ) => files[ p ] );
    assert.strictEqual( index.classGroups[ 'shared' ], 'from-b' );
    assert.deepStrictEqual( index.fileGroups[ 'a.css' ], [ 'from-a' ] );
    assert.deepStrictEqual( index.fileGroups[ 'b.css' ], [ 'from-b' ] );
    // classGroupOrder must agree with classGroups on which file won — it
    // should hold b.css's offset for ".shared", not a.css's.
    const bText = files[ abs( 'b.css' ) ];
    assert.strictEqual( index.classGroupOrder[ 'shared' ], bText.indexOf( '.shared' ) );
  } );
} );
