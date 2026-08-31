// Builds the CssIndexData that powers the sidebar's dropdowns: class and id
// names from every linked stylesheet, the color of each class-only rule (for
// the Text color menu swatches), menu placements declared via
// "wysiwyg: <category>" marker comments inside rules, and freeform groups
// declared via standalone "wysiwyg: <name>" marker comments preceding a run
// of top-level rules (a separate system — see assignActiveGroups()).

import * as fs from 'fs';
import * as path from 'path';
import * as csstree from 'css-tree';
import type { CssIndexData, MenuCategory } from '../shared/protocol';

/** Resolve a stylesheet href (as written in the HTML) against the document's directory. */
export function resolveCssHref ( baseDir: string, href: string ): string {
  return path.resolve( baseDir, decodeURIComponent( href.split( '?' )[ 0 ] ) );
}

export interface CssFileInfo {
  classNames: string[];
  idNames: string[];
  classColors: Record<string, string>;
  menuPlacements: Record<string, MenuCategory>;
  classGroups: Record<string, string>;
  /** Source offset of the rule that produced each class's classGroups entry
   *  — lets callers list a group's members in CSS order instead of by name. */
  classGroupOrder: Record<string, number>;
  /** Distinct freeform groups discovered in this file, sorted. */
  groupNames: string[];
  /** Raw `@import` specifiers as authored (e.g. "../styles.css"), in source order. */
  importSpecifiers: string[];
  /**
   * Group key per id name, from literal co-membership in one rule's
   * selector list (e.g. "#thisPart, #nextPart { ... }") - a different
   * grouping source than classGroups (no marker comment involved). Ids in
   * a single-selector rule get no entry here.
   */
  idGroups: Record<string, string>;
  /** Source offset of each id's own selector within its list - lets a
   *  consumer list an id group in the order the ids were written. */
  idGroupOrder: Record<string, number>;
  /**
   * Required ancestor class per group name, e.g. "indentation levels" ->
   * "familySpeciesList" - derived only when every rule tagging that group
   * shares the exact same single leading ancestor class (see
   * leadingAncestorClassOf). Absent for groups whose rules are flat (no
   * combinator) or disagree.
   */
  groupAncestorClass: Record<string, string>;
}

/** First `Url`/`String` child of an `@import` at-rule's prelude — the decoded, unquoted specifier. */
function importSpecifierOf ( atrule: csstree.Atrule ): string | undefined {
  if ( atrule.prelude?.type !== 'AtrulePrelude' ) return undefined;
  for ( const child of atrule.prelude.children ) {
    if ( child.type === 'Url' || child.type === 'String' ) return child.value;
  }
  return undefined;
}

const MARKER_RE = /^\s*wysiwyg:\s*(top|status|ranks|proposals|other)\s*$/i;

export interface CssComment { text: string; offset: number; end: number; }

/**
 * Every CSS comment in the file, in source order, with the offset range of
 * the full comment (including its delimiters) — css-tree drops comments
 * during parsing, so this regex pre-pass is how both the OLD in-block
 * marker scan (analyzeRule) and the NEW gap-marker scan
 * (assignActiveGroups) find them.
 */
export function scanComments ( cssText: string ): CssComment[] {
  const comments: CssComment[] = [];
  const commentRe = /\/\*([\s\S]*?)\*\//g;
  let m: RegExpExecArray | null;
  while ( ( m = commentRe.exec( cssText ) ) !== null ) {
    comments.push( { text: m[ 1 ], offset: m.index, end: m.index + m[ 0 ].length } );
  }
  return comments;
}

/**
 * Analyze one stylesheet: class/id names, `color` values of class-only rules
 * (keyed by space-joined class names), Text-color-menu placements from
 * "wysiwyg: <category>" marker comments inside a rule's block, and freeform
 * groups from standalone "wysiwyg: <name>" marker comments preceding a run
 * of top-level rules. Pure (no fs) so it is unit-testable.
 */
export function extractCssInfo ( cssText: string ): CssFileInfo {
  const info: CssFileInfo = {
    classNames: [], idNames: [], classColors: {}, menuPlacements: {},
    classGroups: {}, classGroupOrder: {}, groupNames: [], importSpecifiers: [],
    idGroups: {}, idGroupOrder: {}, groupAncestorClass: {}
  };

  const comments = scanComments( cssText );

  let ast: csstree.CssNode;
  try {
    ast = csstree.parse( cssText, { positions: true } );
  } catch {
    return info;
  }

  const classNames = new Set<string>();
  const idNames = new Set<string>();
  const importSpecifiers: string[] = [];

  csstree.walk( ast, ( node ) => {
    if ( node.type === 'ClassSelector' ) {
      classNames.add( node.name );
    } else if ( node.type === 'IdSelector' ) {
      idNames.add( node.name );
    } else if ( node.type === 'Rule' ) {
      analyzeRule( node, comments, info );
      collectIdGroup( node, info );
    } else if ( node.type === 'Atrule' && node.name.toLowerCase() === 'import' ) {
      const spec = importSpecifierOf( node );
      if ( spec ) importSpecifiers.push( spec );
    }
  } );

  info.classNames = [ ...classNames ];
  info.idNames = [ ...idNames ];
  info.importSpecifiers = importSpecifiers;

  const groupNames = new Set<string>();
  // Per group: every leadingAncestorClassOf() answer seen across its
  // tagging selectors - a group ends up in groupAncestorClass only if this
  // set collapses to exactly one defined value (see below).
  const ancestorCandidates = new Map<string, Set<string | undefined>>();
  for ( const { rule, group } of assignActiveGroups( ast, cssText, comments ) ) {
    if ( group === undefined ) continue;
    groupNames.add( group );
    if ( rule.prelude.type !== 'SelectorList' ) continue;
    rule.prelude.children.forEach( ( selector ) => {
      if ( selector.type !== 'Selector' ) return;
      const [ className ] = classGroupNamesOf( selector );
      if ( className === undefined ) return;
      info.classGroups[ className ] = group;
      info.classGroupOrder[ className ] = rule.loc?.start.offset ?? 0;

      const candidates = ancestorCandidates.get( group ) ?? new Set<string | undefined>();
      candidates.add( leadingAncestorClassOf( selector ) );
      ancestorCandidates.set( group, candidates );
    } );
  }
  info.groupNames = [ ...groupNames ].sort();

  for ( const [ group, candidates ] of ancestorCandidates ) {
    if ( candidates.size !== 1 ) continue;
    const [ only ] = candidates;
    if ( only !== undefined ) info.groupAncestorClass[ group ] = only;
  }

  return info;
}

/**
 * If a rule's prelude is a SelectorList where every selector is a bare
 * single IdSelector (e.g. "#thisPart, #nextPart"), record all its ids as
 * belonging to the same group (keyed by the rule's own source offset),
 * ordered by each selector's own offset - lets a consumer keep such ids
 * adjacent instead of scattering them alphabetically. A rule with just one
 * id, or any selector that isn't a bare id, contributes nothing.
 */
function collectIdGroup ( rule: csstree.Rule, info: CssFileInfo ): void {
  if ( rule.prelude.type !== 'SelectorList' || rule.prelude.children.size < 2 ) return;

  const selectors: csstree.Selector[] = [];
  for ( const selector of rule.prelude.children ) {
    if ( selector.type !== 'Selector' || selector.children.size !== 1 ) return;
    const only = selector.children.first;
    if ( !only || only.type !== 'IdSelector' ) return;
    selectors.push( selector );
  }

  const groupKey = String( rule.loc?.start.offset ?? 0 );
  for ( const selector of selectors ) {
    const idName = ( selector.children.first as csstree.IdSelector ).name;
    info.idGroups[ idName ] = groupKey;
    info.idGroupOrder[ idName ] = selector.loc?.start.offset ?? 0;
  }
}

/**
 * For one rule: find its `color` declaration and any "wysiwyg" marker comment
 * inside its block, then record them for every class-only selector in the
 * prelude (placements only for single-class selectors).
 */
function analyzeRule (
  rule: csstree.Rule,
  comments: { text: string; offset: number; }[],
  info: CssFileInfo
): void {
  if ( rule.prelude.type !== 'SelectorList' ) return;

  let colorValue: string | undefined;
  rule.block.children.forEach( ( child ) => {
    if ( child.type === 'Declaration' && child.property.toLowerCase() === 'color' ) {
      colorValue = csstree.generate( child.value );
    }
  } );

  let category: MenuCategory | undefined;
  const blockLoc = rule.block.loc;
  if ( blockLoc ) {
    for ( const comment of comments ) {
      if ( comment.offset > blockLoc.start.offset && comment.offset < blockLoc.end.offset ) {
        const marker = MARKER_RE.exec( comment.text );
        if ( marker ) {
          category = marker[ 1 ].toLowerCase() as MenuCategory;
        }
      }
    }
  }

  if ( !colorValue && !category ) return;

  rule.prelude.children.forEach( ( selector ) => {
    if ( selector.type !== 'Selector' ) return;
    const names: string[] = [];
    let pureClasses = true;
    selector.children.forEach( ( part ) => {
      if ( part.type === 'ClassSelector' ) {
        names.push( part.name );
      } else {
        pureClasses = false;
      }
    } );
    if ( !pureClasses || names.length === 0 ) return;
    if ( colorValue ) {
      info.classColors[ names.join( ' ' ) ] = colorValue;
    }
    if ( category && names.length === 1 ) {
      info.menuPlacements[ names[ 0 ] ] = category;
    }
  } );
}

// Freeform: captures anything after "wysiwyg:" (dots, spaces, whatever —
// e.g. "ranks.commonName" or "indentation levels"), trimmed. Unlike the OLD
// system's MARKER_RE this is not restricted to a closed set of values.
const GROUP_MARKER_RE = /^\s*wysiwyg:\s*([\s\S]+?)\s*$/i;
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/;

export interface GroupedRule { rule: csstree.Rule; group: string | undefined; }

/**
 * Walk the stylesheet's top-level children in source order (a StyleSheet's
 * own `.children` list — nested @media/@supports/@page content lives inside
 * that Atrule's own block, never as a sibling here, so it's automatically
 * excluded from marker/gap consideration with no separate "is this inside a
 * block" check needed). Tracks the "active group" declared by standalone
 * "wysiwyg: <name>" comments found strictly in the gaps between top-level
 * items — a comment inside a rule's own block (the OLD in-block marker
 * convention) is never a gap comment and is invisible here. Returns every
 * top-level Rule paired with whichever group was active when it was reached
 * (undefined = uncategorized). Pure; shared by the read side
 * (extractCssInfo, for classGroups/groupNames) and the write side
 * (findGroupInsertionOffset).
 */
export function assignActiveGroups (
  ast: csstree.CssNode,
  cssText: string,
  comments: CssComment[]
): GroupedRule[] {
  if ( ast.type !== 'StyleSheet' ) return [];

  const result: GroupedRule[] = [];
  let active: string | undefined;
  let prevEnd = 0;

  for ( const node of ast.children ) {
    if ( !node.loc ) continue; // defensive: parse-error fallback nodes may lack positions

    const gapStart = prevEnd;
    const gapEnd = node.loc.start.offset;
    const gapComments = comments.filter( ( c ) => c.offset >= gapStart && c.offset < gapEnd );

    // Last marker comment in the gap wins (in case of >1); remember where it
    // ends so a blank line strictly after it can still cancel it below.
    let marker: string | undefined;
    let markerEnd = gapStart;
    for ( const comment of gapComments ) {
      const m = GROUP_MARKER_RE.exec( comment.text );
      if ( m ) { marker = m[ 1 ]; markerEnd = comment.end; }
    }

    if ( marker !== undefined ) {
      // A marker immediately followed (before the next rule) by a blank
      // line is cancelled by it — "positionally last event in the gap
      // wins": a human skimming the file would read a trailing blank line
      // as "this marker doesn't really apply to what follows".
      const cancelledByBlankLine = BLANK_LINE_RE.test( cssText.slice( markerEnd, gapEnd ) );
      active = cancelledByBlankLine ? undefined : ( /^none$/i.test( marker ) ? undefined : marker );
    } else if ( gapHasBlankLine( cssText, gapStart, gapEnd, gapComments ) ) {
      active = undefined;
    } // else: unchanged — non-marker comments/whitespace don't touch it

    if ( node.type === 'Rule' ) result.push( { rule: node, group: active } );
    prevEnd = node.loc.end.offset;
  }
  return result;
}

/**
 * Is there a blank line (2+ consecutive newlines) in the gap, counting only
 * whitespace outside any comment's own text — so a multi-line comment's
 * internal line breaks are never mistaken for a real separating blank line
 * between two top-level items.
 */
function gapHasBlankLine ( cssText: string, gapStart: number, gapEnd: number, gapComments: CssComment[] ): boolean {
  let cursor = gapStart;
  for ( const comment of gapComments ) {
    if ( BLANK_LINE_RE.test( cssText.slice( cursor, comment.offset ) ) ) return true;
    cursor = comment.end;
  }
  return BLANK_LINE_RE.test( cssText.slice( cursor, gapEnd ) );
}

/**
 * The class name of a selector's "subject" — the rightmost compound segment
 * (the simple selectors after the last combinator/whitespace) — if that
 * segment contains exactly one ClassSelector, else none. E.g. for
 * ".familySpeciesList>ul>li.level-0" this returns ["level-0"]: only the
 * final segment (`li.level-0`) is considered, so an ancestor/context class
 * earlier in the chain (`.familySpeciesList`) is deliberately NOT tagged by
 * this rule — it's just scoping the rule to a descendant, not something
 * this rule "defines". A segment with 0 or 2+ classes (e.g.
 * ".commonName.introduced", one segment — no combinator between them — with
 * two classes) contributes nothing, which is what keeps a compound
 * multi-class selector from retagging a class that already has its own
 * standalone rule elsewhere. Used ONLY by the new classGroups system —
 * menuPlacements/classColors keep their existing whole-selector
 * "pure classes only" restriction (see analyzeRule above), untouched.
 */
/** Split a selector into its compound segments (the simple selectors
 *  between combinators/whitespace), keeping only each segment's class
 *  names - shared by classGroupNamesOf (looks at the last segment, the
 *  "subject") and leadingAncestorClassOf (looks at the first segment, the
 *  outermost ancestor constraint). TypeSelector / IdSelector /
 *  PseudoClassSelector / etc. ride along in the same segment without
 *  starting a new one or counting as a class. */
function splitIntoCompoundSegments ( selector: csstree.Selector ): string[][] {
  const segments: string[][] = [ [] ];
  selector.children.forEach( ( part ) => {
    if ( part.type === 'Combinator' || part.type === 'WhiteSpace' ) {
      segments.push( [] );
    } else if ( part.type === 'ClassSelector' ) {
      segments[ segments.length - 1 ].push( part.name );
    }
  } );
  return segments;
}

function classGroupNamesOf ( selector: csstree.Selector ): string[] {
  const subject = splitIntoCompoundSegments( selector ).at( -1 )!;
  return subject.length === 1 ? subject : [];
}

/**
 * The single class name of a selector's leading compound segment - e.g.
 * "familySpeciesList" for ".familySpeciesList>ul>li.level-0" - only when
 * there's at least one combinator (so the selector actually expresses an
 * ancestor constraint, not just a flat compound) and that leading segment
 * has exactly one class. Used to derive groupAncestorClass: does every rule
 * tagging a given group agree on the same required ancestor class?
 */
function leadingAncestorClassOf ( selector: csstree.Selector ): string | undefined {
  const segments = splitIntoCompoundSegments( selector );
  if ( segments.length < 2 ) return undefined;
  const leading = segments[ 0 ];
  return leading.length === 1 ? leading[ 0 ] : undefined;
}

/**
 * Offset immediately after the LAST top-level rule (source order) whose
 * active group equals `group` — or undefined if no rule in `cssText`
 * currently carries that group. If `group` appears in more than one
 * disjoint block (edge case), the last occurrence in the file wins, simply
 * because later matches overwrite earlier ones while walking in source
 * order. Used by cssEdits.ts to find where to insert a new rule "at the end
 * of an existing group's block".
 */
export function findGroupInsertionOffset ( cssText: string, group: string ): number | undefined {
  let ast: csstree.CssNode;
  try {
    ast = csstree.parse( cssText, { positions: true } );
  } catch {
    return undefined;
  }
  const comments = scanComments( cssText );
  let offset: number | undefined;
  for ( const { rule, group: g } of assignActiveGroups( ast, cssText, comments ) ) {
    if ( g === group && rule.loc ) offset = rule.loc.end.offset;
  }
  return offset;
}

/** Convert an absolute path back into a baseDir-relative, forward-slash href-like
 *  string, so an imported file's resolved path fits the same "href" shape used
 *  everywhere else (optgroup label, classes[].file/ids[].file, and round-trips
 *  back through resolveCssHref if anything re-resolves it later). */
function toBaseDirRelativeHref ( baseDir: string, absolutePath: string ): string {
  return path.relative( baseDir, absolutePath ).split( path.sep ).join( '/' );
}

/**
 * Parse the linked stylesheets (and, recursively, anything they `@import`)
 * and merge their info, remembering which file first defines each class/id
 * name. `@import` specifiers are resolved relative to the *importing* file's
 * own directory, not `baseDir`. A visited set (by normalized absolute path)
 * guards against re-processing a file reached twice (e.g. a diamond import,
 * or a file that's both directly linked and separately imported) and against
 * infinite recursion on circular imports.
 *
 * `readOverride` lets the caller supply content for files it has fresher
 * copies of (e.g. unsaved editor buffers); returning undefined falls back to
 * reading from disk.
 */
export function buildCssIndex (
  baseDir: string,
  hrefs: string[],
  readOverride?: ( absolutePath: string ) => string | undefined
): CssIndexData {
  const classes = new Map<string, string>();
  const ids = new Map<string, string>();
  const classColors: Record<string, string> = {};
  const menuPlacements: Record<string, MenuCategory> = {};
  const classGroups: Record<string, string> = {};
  const classGroupOrder: Record<string, number> = {};
  const fileGroups: Record<string, string[]> = {};
  const idGroups: Record<string, string> = {};
  const idGroupOrder: Record<string, number> = {};
  const groupAncestorClass: Record<string, string> = {};
  const files: string[] = [];
  const importedFiles: string[] = [];

  const readCss = ( absolutePath: string ): string | undefined => {
    const override = readOverride?.( absolutePath );
    if ( override !== undefined ) return override;
    try {
      return fs.readFileSync( absolutePath, 'utf8' );
    } catch {
      return undefined;
    }
  };
  const key = ( absolutePath: string ) => path.normalize( absolutePath ).toLowerCase();
  const mergeInfo = ( href: string, info: CssFileInfo ) => {
    for ( const name of info.classNames ) {
      if ( !classes.has( name ) ) classes.set( name, href );
    }
    for ( const name of info.idNames ) {
      if ( !ids.has( name ) ) ids.set( name, href );
    }
    Object.assign( classColors, info.classColors );
    Object.assign( menuPlacements, info.menuPlacements );
    Object.assign( classGroups, info.classGroups ); // later-processed file wins, same precedent as classColors/menuPlacements
    Object.assign( classGroupOrder, info.classGroupOrder ); // same pass as classGroups, so they always agree on the winning file
    fileGroups[ href ] = info.groupNames;            // per-file, NOT merged
    Object.assign( idGroups, info.idGroups );
    Object.assign( idGroupOrder, info.idGroupOrder );
    Object.assign( groupAncestorClass, info.groupAncestorClass );
  };

  // Seed with every directly-linked file's key up front so an @import that
  // coincides with an already-linked file is never re-read or duplicated
  // into importedFiles, regardless of <link> order. Doubles as cycle guard.
  const visited = new Set<string>( hrefs.map( ( href ) => key( resolveCssHref( baseDir, href ) ) ) );

  const followImports = ( fromAbsolutePath: string, info: CssFileInfo ): void => {
    for ( const spec of info.importSpecifiers ) {
      const importedAbsolutePath = resolveCssHref( path.dirname( fromAbsolutePath ), spec );
      const importedKey = key( importedAbsolutePath );
      if ( visited.has( importedKey ) ) continue;
      visited.add( importedKey );

      const cssText = readCss( importedAbsolutePath );
      if ( cssText === undefined ) continue;

      const importedHref = toBaseDirRelativeHref( baseDir, importedAbsolutePath );
      const importedInfo = extractCssInfo( cssText );
      importedFiles.push( importedHref );
      mergeInfo( importedHref, importedInfo );
      followImports( importedAbsolutePath, importedInfo );
    }
  };

  for ( const href of hrefs ) {
    const absolutePath = resolveCssHref( baseDir, href );
    const cssText = readCss( absolutePath );
    if ( cssText === undefined ) continue;
    files.push( href );

    const info = extractCssInfo( cssText );
    mergeInfo( href, info );
    followImports( absolutePath, info );
  }

  const byName = ( a: { name: string; }, b: { name: string; } ) => a.name.localeCompare( b.name );
  return {
    classes: [ ...classes ].map( ( [ name, file ] ) => ( { name, file } ) ).sort( byName ),
    ids: [ ...ids ].map( ( [ name, file ] ) => ( { name, file } ) ).sort( byName ),
    files,
    importedFiles,
    classColors,
    menuPlacements,
    classGroups,
    classGroupOrder,
    fileGroups,
    idGroups,
    idGroupOrder,
    groupAncestorClass
  };
}
