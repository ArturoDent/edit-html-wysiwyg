// Pure logic behind the class="" / id="" completion provider: attribute-
// context detection, group-aware ordering (mirrors the sidebar's own
// "grouped, source-ordered" convention for classGroups - see
// fillClassSelectByGroup in webview/sidebar.ts), the ranks/status combo
// suggestion, and the familySpeciesList-scoped level-N filter. No vscode
// import - see completionProvider.ts for the thin adapter that drives this
// from a real TextDocument/Position.

import { ancestorsOf, innermostRecordAt, SourceMapData } from './sync/sourceMap';
import type { CssIndexData } from './shared/protocol';

export interface CompletionEntry {
  name: string;
  file: string;
  isCombo?: true;
}

const ATTR_VALUE_RE = /(?:^|[^\w-])(class|id)\s*=\s*(["'])([^"']*)$/i;

/** Is the cursor sitting inside an open class="..."/id="..." value? Returns
 *  the attribute name and everything already typed in the value up to the
 *  cursor, or undefined if not in that context. */
export function matchAttributeContext ( textBeforeCursor: string ): { attr: 'class' | 'id'; valueSoFar: string } | undefined {
  const match = ATTR_VALUE_RE.exec( textBeforeCursor );
  if ( !match ) return undefined;
  return { attr: match[ 1 ].toLowerCase() as 'class' | 'id', valueSoFar: match[ 3 ] };
}

/** The partial word currently being typed - the trailing run of non-
 *  whitespace characters in valueSoFar (possibly empty, right after a
 *  space or the opening quote). */
export function currentTokenOf ( valueSoFar: string ): string {
  return /\S*$/.exec( valueSoFar )![ 0 ];
}

/** Tokens already committed earlier in the same attribute value (excludes
 *  the in-progress trailing token). */
export function alreadyTypedTokensOf ( valueSoFar: string ): Set<string> {
  const currentToken = currentTokenOf( valueSoFar );
  const committed = valueSoFar.slice( 0, valueSoFar.length - currentToken.length );
  return new Set( committed.split( /\s+/ ).filter( Boolean ) );
}

/** Classes on every ancestor (not including the element itself) of whatever
 *  element contains `offset` - used to check the familySpeciesList-style
 *  ancestor requirement. */
export function ancestorClassesOf ( map: SourceMapData, offset: number ): Set<string> {
  const classes = new Set<string>();
  const record = innermostRecordAt( map, offset );
  if ( !record ) return classes;
  for ( const ancestor of ancestorsOf( map, record ) ) {
    for ( const className of ( ancestor.attrValues.get( 'class' ) ?? '' ).split( /\s+/ ) ) {
      if ( className ) classes.add( className );
    }
  }
  return classes;
}

/**
 * Order entries the same way the sidebar's fillClassSelectByGroup does for
 * classes (src/webview/sidebar.ts): ungrouped entries first, alphabetical;
 * then each group's members together, sorted by `order` (CSS source
 * order). `groupsAlphabetically` controls how the GROUPS themselves are
 * ordered against each other - alphabetically by group name (classes,
 * matching the sidebar, where group names are human-authored and
 * discoverable) or by each group's earliest member `order` (ids, where the
 * group "key" is a synthetic offset with no readable meaning).
 */
export function sortByGroup<T extends { name: string }> (
  entries: T[],
  groups: Record<string, string>,
  order: Record<string, number>,
  groupsAlphabetically: boolean
): T[] {
  const ungrouped: T[] = [];
  const byGroup = new Map<string, T[]>();
  for ( const entry of entries ) {
    const group = groups[ entry.name ];
    if ( group === undefined ) {
      ungrouped.push( entry );
      continue;
    }
    const bucket = byGroup.get( group );
    if ( bucket ) bucket.push( entry ); else byGroup.set( group, [ entry ] );
  }
  ungrouped.sort( ( a, b ) => a.name.localeCompare( b.name ) );

  for ( const bucket of byGroup.values() ) {
    bucket.sort( ( a, b ) => order[ a.name ] - order[ b.name ] );
  }

  const groupKeys = [ ...byGroup.keys() ];
  groupKeys.sort( groupsAlphabetically
    ? ( a, b ) => a.localeCompare( b )
    : ( a, b ) => order[ byGroup.get( a )![ 0 ].name ] - order[ byGroup.get( b )![ 0 ].name ] );

  const result = [ ...ungrouped ];
  for ( const key of groupKeys ) {
    result.push( ...byGroup.get( key )! );
  }
  return result;
}

/**
 * When no class has been typed yet in this attribute, and this document's
 * CSS has groups literally named "ranks" and "status" (the SACC taxonomy
 * convention - status must combine with the last rank, commonName - see
 * the "wysiwyg: status" marker comment in styles.css), append
 * "<lastRanksClass> <statusClass>" combo entries right after the last
 * `ranks` entry, one per `status` member in its own source order. A no-op
 * on any CSS that doesn't use these exact two group names.
 */
export function withRanksStatusCombos ( ordered: CompletionEntry[], index: CssIndexData ): CompletionEntry[] {
  const lastRanksIndex = ordered.map( ( e ) => index.classGroups[ e.name ] ).lastIndexOf( 'ranks' );
  if ( lastRanksIndex === -1 ) return ordered;

  const statusMembers = Object.keys( index.classGroups )
    .filter( ( name ) => index.classGroups[ name ] === 'status' )
    .sort( ( a, b ) => index.classGroupOrder[ a ] - index.classGroupOrder[ b ] );
  if ( statusMembers.length === 0 ) return ordered;

  const lastRanks = ordered[ lastRanksIndex ];
  const combos: CompletionEntry[] = statusMembers.map( ( statusName ) => ( {
    name: `${ lastRanks.name } ${ statusName }`,
    file: lastRanks.file,
    isCombo: true
  } ) );

  return [ ...ordered.slice( 0, lastRanksIndex + 1 ), ...combos, ...ordered.slice( lastRanksIndex + 1 ) ];
}

/**
 * Excludes classes belonging to the "indentation levels" group (the
 * familySpeciesList-scoped level-N classes) unless `ancestorClasses`
 * contains the ancestor that group's own CSS rules require. Deliberately
 * narrow: this is the one group name the user asked to scope this way, not
 * a general ancestor-matching mechanism for every class (groupAncestorClass
 * in cssIndex.ts is computed generically, but only ever consulted here for
 * this one group).
 */
const SCOPED_GROUP = 'indentation levels';

export function filterByAncestorScope (
  entries: CompletionEntry[],
  index: CssIndexData,
  ancestorClasses: Set<string>
): CompletionEntry[] {
  const requiredAncestor = index.groupAncestorClass[ SCOPED_GROUP ];
  if ( !requiredAncestor ) return entries;
  return entries.filter( ( entry ) => {
    if ( index.classGroups[ entry.name ] !== SCOPED_GROUP ) return true;
    return ancestorClasses.has( requiredAncestor );
  } );
}

/**
 * Full pipeline for one completion request: exclude already-typed tokens,
 * apply the familySpeciesList ancestor scope (class only), group-and-order
 * (mirrors the sidebar's class dropdown; extends the same idea to ids via
 * idGroups/idGroupOrder), then splice in ranks/status combos (class only,
 * first token only).
 */
export function buildCompletionEntries (
  index: CssIndexData,
  attr: 'class' | 'id',
  valueSoFar: string,
  ancestorClasses: Set<string>
): CompletionEntry[] {
  const alreadyTyped = alreadyTypedTokensOf( valueSoFar );
  let entries: CompletionEntry[] = ( attr === 'class' ? index.classes : index.ids )
    .filter( ( entry ) => !alreadyTyped.has( entry.name ) );

  if ( attr === 'class' ) {
    entries = filterByAncestorScope( entries, index, ancestorClasses );
  }

  const groups = attr === 'class' ? index.classGroups : index.idGroups;
  const order = attr === 'class' ? index.classGroupOrder : index.idGroupOrder;
  let ordered = sortByGroup( entries, groups, order, attr === 'class' );

  if ( attr === 'class' && alreadyTyped.size === 0 ) {
    ordered = withRanksStatusCombos( ordered, index );
  }

  return ordered;
}
