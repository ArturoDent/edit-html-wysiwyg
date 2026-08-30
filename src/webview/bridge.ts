// Panel webview script, injected into the rendered HTML preview. This is the
// single producer of source mutations: the user edits the live DOM here
// (select/double-click to start a session, sidebar commands arrive as
// messages), and the accumulated changes are committed to the extension as
// targeted mutation messages when the editing session ends. Also implements
// the preview half of cursor-follow and scroll preservation across reloads.
// Compiled by tsconfig.webview.json into out/webview-dist/webview/bridge.js.

import type { ExtToPanel, Mutation, PanelToExt, SelectionState } from '../shared/protocol';

interface ScrollState { scrollX: number; scrollY: number; }
interface VsCodeApi {
  postMessage ( message: PanelToExt ): void;
  getState (): ScrollState | undefined;
  setState ( state: ScrollState ): void;
}
declare function acquireVsCodeApi (): VsCodeApi;

const vscode = acquireVsCodeApi();
const EDITING_CLASS = 'wysiwyg-editing';
const PENDING_CLASS = 'wysiwyg-pending';
const BLOCK_SELECTOR = 'p, div, h1, h2, h3, h4, h5, h6, li, span, td, th, blockquote, pre';
const TRACKED_ATTRS = [ 'class', 'id', 'style' ] as const;

const mapVersion = Number(
  document.querySelector( 'meta[name="wysiwyg-map-version"]' )?.getAttribute( 'content' ) ?? '0'
);

let currentTarget: HTMLElement | null = null;
let originalInner = '';
let originalAttrs: Record<string, string | null> = {};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Wid of the nearest ancestor-or-self element carrying a data-wid tag, if any. */
function widOf ( el: Element | null ): number | null {
  const host = el?.closest( '[data-wid]' );
  if ( !host ) return null;
  const wid = Number( ( host as HTMLElement ).dataset.wid );
  return Number.isFinite( wid ) && wid > 0 ? wid : null;
}

/** Serialized inner content with all instrumentation stripped. */
function cleanInnerHtml ( el: HTMLElement ): string {
  const clone = el.cloneNode( true ) as HTMLElement;
  clone.removeAttribute( 'contenteditable' );
  clone.classList.remove( EDITING_CLASS );
  for ( const child of clone.querySelectorAll( '[data-wid]' ) ) {
    child.removeAttribute( 'data-wid' );
  }
  for ( const child of clone.querySelectorAll( '[contenteditable]' ) ) {
    child.removeAttribute( 'contenteditable' );
  }
  return clone.innerHTML;
}

/** Current value of a tracked attribute, ignoring our own instrumentation. */
function cleanAttr ( el: HTMLElement, name: string ): string | null {
  const value = el.getAttribute( name );
  if ( value === null ) return null;
  if ( name === 'class' ) {
    const cleaned = value.split( /\s+/ )
      .filter( ( c ) => c && c !== EDITING_CLASS && c !== PENDING_CLASS ).join( ' ' );
    return cleaned === '' ? null : cleaned;
  }
  if ( name === 'style' ) {
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }
  return value;
}

/**
 * Strip HREF_REMINDER_ATTR from a serialized innerHTML string, returning the
 * clean html plus the offset (within the clean html) right after the still-
 * placeholder href value, if the marked anchor is still present. Absent
 * marker (link since removed/edited away) means no reminder is needed.
 */
function extractHrefReminder ( html: string ): { html: string; hrefReminderOffset?: number } {
  const markerAttr = ` ${ HREF_REMINDER_ATTR }="1"`;
  const markerIdx = html.indexOf( markerAttr );
  if ( markerIdx === -1 ) return { html };

  const clean = html.slice( 0, markerIdx ) + html.slice( markerIdx + markerAttr.length );
  const hrefMarker = `href="${ DEFAULT_INSERT_HREF }"`;
  const hrefIdx = clean.indexOf( hrefMarker );
  if ( hrefIdx === -1 ) return { html: clean };

  return { html: clean, hrefReminderOffset: hrefIdx + 'href="'.length + DEFAULT_INSERT_HREF.length };
}

/** Send a batch of mutations to the extension (one commit), saving scroll first. */
function postMutations ( mutations: Mutation[] ): void {
  if ( mutations.length === 0 ) return;
  saveScroll();
  vscode.postMessage( { type: 'mutations', mapVersion, mutations } );
}

// ---------------------------------------------------------------------------
// Cursor-follow highlight
// ---------------------------------------------------------------------------

/** Element currently carrying the cursor-follow outline, if any (persists until superseded). */
let flashedElement: HTMLElement | null = null;

/** Remove the cursor-follow outline, if one is currently shown. */
function clearFlash (): void {
  if ( flashedElement ) {
    flashedElement.classList.remove( 'wysiwyg-flash' );
    flashedElement = null;
  }
}

// ---------------------------------------------------------------------------
// Editing session
// ---------------------------------------------------------------------------

/**
 * Start an editing session on `el`: snapshot its content and tracked
 * attributes (for change detection at commit), make it contentEditable, and
 * show the editing outline.
 */
function beginEdit ( el: HTMLElement ): void {
  clearFlash();
  currentTarget = el;
  originalInner = cleanInnerHtml( el );
  originalAttrs = {};
  for ( const name of TRACKED_ATTRS ) {
    originalAttrs[ name ] = cleanAttr( el, name );
  }

  el.setAttribute( 'contenteditable', 'true' );
  el.classList.add( EDITING_CLASS );
  el.focus();
  document.execCommand( 'styleWithCSS', false, 'false' );
  reportSelection();
}

/** Collect the mutations this editing session produced (without ending it). */
function pendingMutations (): Mutation[] {
  if ( !currentTarget ) return [];
  const wid = widOf( currentTarget );
  if ( wid === null ) return [];

  const mutations: Mutation[] = [];
  for ( const name of TRACKED_ATTRS ) {
    const now = cleanAttr( currentTarget, name );
    if ( now === originalAttrs[ name ] ) continue;
    if ( now === null ) {
      mutations.push( { kind: 'removeAttribute', wid, name } );
    } else {
      mutations.push( { kind: 'setAttribute', wid, name, value: now } );
    }
  }
  const inner = cleanInnerHtml( currentTarget );
  if ( inner !== originalInner ) {
    const { html, hrefReminderOffset } = extractHrefReminder( inner );
    mutations.push( {
      kind: 'innerHTML', wid, html,
      ...( hrefReminderOffset !== undefined ? { hrefReminderOffset } : {} )
    } );
  }
  return mutations;
}

/**
 * End the editing session, optionally committing its changes to the source.
 * A commit that produced mutations makes the extension edit the document,
 * which reloads this webview shortly after.
 *
 * `silent` skips the idle `selection` echo - for callers that either already
 * know the state (the `commitNow` handler: the extension caused this itself)
 * or are about to post a more specific message instead (the click-away
 * handler below posts `deselect`).
 */
function endEdit ( commit: boolean, silent = false ): void {
  if ( !currentTarget ) return;
  const mutations = commit ? pendingMutations() : [];

  currentTarget.removeAttribute( 'contenteditable' );
  currentTarget.classList.remove( EDITING_CLASS, PENDING_CLASS );
  if ( currentTarget.getAttribute( 'class' ) === '' ) {
    currentTarget.removeAttribute( 'class' );
  }
  currentTarget = null;

  if ( !silent ) {
    vscode.postMessage( {
      type: 'selection',
      state: { editing: false, formats: { bold: false, italic: false, underline: false } }
    } );
  }

  postMutations( mutations );
}

// ---------------------------------------------------------------------------
// Selection reporting
// ---------------------------------------------------------------------------

let selectionTimer: number | undefined;

/** Ancestor chain of wid-tagged elements, outermost first, ending with the element itself. */
function ancestorPath ( el: HTMLElement ): { wid: number; tagName: string; classList?: string[]; id?: string; }[] {
  const path: { wid: number; tagName: string; classList?: string[]; id?: string; }[] = [];
  let node: Element | null = el;
  while ( node && node !== document.documentElement ) {
    if ( node instanceof HTMLElement && node.dataset.wid !== undefined ) {
      const wid = Number( node.dataset.wid );
      if ( Number.isFinite( wid ) && wid > 0 && node.tagName !== 'BODY' && node.tagName !== 'HTML' ) {
        const classList = ( cleanAttr( node, 'class' ) ?? '' ).split( ' ' ).filter( ( c ) => c );
        path.unshift( {
          wid, tagName: node.tagName.toLowerCase(),
          classList: classList.length ? classList : undefined,
          id: node.id || undefined
        } );
      }
    }
    node = node.parentElement;
  }
  return path;
}

/**
 * Id of the nearest element carrying one, searching outward from the current
 * selection position through the real DOM ancestor chain (not stopping at
 * `root` - an enclosing id further up, e.g. on a wrapper <div> above the
 * editable block, still counts as "the selection is inside that id"). Stops
 * at the first match, so a nested id "wins" over an enclosing one.
 */
function nearestId ( root: HTMLElement ): string | undefined {
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;
  const node = range && root.contains( range.commonAncestorContainer ) ? range.commonAncestorContainer : root;
  let el: Element | null = node instanceof Element ? node : node.parentElement;
  while ( el && el !== document.documentElement && el.tagName !== 'BODY' ) {
    if ( el.id ) return el.id;
    el = el.parentElement;
  }
  return undefined;
}

/**
 * Toggle the amber "uncommitted edit" outline/dot on `currentTarget` based on
 * whether it currently differs from the source (e.g. a round-trip like
 * un-bold-then-rebold can cancel back to no difference mid-session, and the
 * indicator should disappear again when that happens). Returns that same
 * pending state so callers can report it onward without recomputing it.
 */
function updatePendingIndicator (): boolean {
  if ( !currentTarget ) return false;
  const pending = pendingMutations().length > 0;
  currentTarget.classList.toggle( PENDING_CLASS, pending );
  return pending;
}

/** Send the current editing target + text-selection state to the extension (→ sidebar). */
function reportSelection (): void {
  if ( !currentTarget ) return;
  const pending = updatePendingIndicator();
  const selection = window.getSelection();
  const state: SelectionState = {
    editing: true,
    wid: widOf( currentTarget ) ?? undefined,
    tagName: currentTarget.tagName.toLowerCase(),
    formats: {
      bold: document.queryCommandState( 'bold' ),
      italic: document.queryCommandState( 'italic' ),
      underline: document.queryCommandState( 'underline' )
    },
    align: normalizedAlign( window.getComputedStyle( currentTarget ).textAlign ) ?? undefined,
    classList: ( cleanAttr( currentTarget, 'class' ) ?? '' ).split( ' ' ).filter( ( c ) => c ),
    id: nearestId( currentTarget ),
    collapsed: selection ? selection.isCollapsed : true,
    path: ancestorPath( currentTarget ),
    pending
  };
  vscode.postMessage( { type: 'selection', state } );
}

/**
 * wid-tagged ancestor-or-self chain of `el`, innermost first (excludes
 * body/html). Used to let Alt+click step outward through nested elements.
 */
function widElementChain ( el: Element ): HTMLElement[] {
  const chain: HTMLElement[] = [];
  let node: Element | null = el;
  while ( node && node !== document.documentElement ) {
    if ( node instanceof HTMLElement && node.dataset.wid !== undefined && node.tagName !== 'BODY' ) {
      chain.push( node );
    }
    node = node.parentElement;
  }
  return chain;
}

/**
 * Make a different element the editing target. Pending changes on the old
 * target are committed first; if that produced source edits the panel reloads
 * and the new selection is lost (the user re-selects after the reload).
 */
function switchTarget ( el: HTMLElement ): void {
  if ( el === currentTarget ) return;
  if ( currentTarget ) {
    if ( pendingMutations().length > 0 ) {
      endEdit( true );
      return;
    }
    endEditSilently();
  }
  beginEdit( el );
}

document.addEventListener( 'selectionchange', () => {
  if ( !currentTarget ) return;
  if ( selectionTimer !== undefined ) {
    window.clearTimeout( selectionTimer );
  }
  selectionTimer = window.setTimeout( reportSelection, 100 );
} );

// ---------------------------------------------------------------------------
// Mouse interaction
// ---------------------------------------------------------------------------

document.addEventListener( 'dblclick', ( event ) => {
  const target = event.target as Element | null;
  if ( !target || target === document.body ) return;

  const block = ( target.closest( BLOCK_SELECTOR ) ?? target ).closest( '[data-wid]' ) as HTMLElement | null;
  if ( !block || block.tagName === 'BODY' || block.tagName === 'HTML' ) return;

  // Committing the previous session may reload the panel; the user then
  // double-clicks again on the freshly rendered page.
  switchTarget( block );
} );

// Highlighting text is enough to start editing its containing element — no
// double-click needed. Runs on mouseup so the drag selection has settled.
document.addEventListener( 'mouseup', () => {
  window.setTimeout( () => {
    const selection = window.getSelection();
    if ( !selection || selection.isCollapsed || selection.rangeCount === 0 ) return;
    const node = selection.getRangeAt( 0 ).commonAncestorContainer;
    const container = node instanceof Element ? node : node.parentElement;
    const el = container?.closest( '[data-wid]' ) as HTMLElement | null;
    if ( !el || el.tagName === 'BODY' || el.tagName === 'HTML' ) return;
    if ( currentTarget && ( el === currentTarget || currentTarget.contains( el ) ) ) return;
    // switchTarget commits any pending edits on the old target; if that
    // reloads the panel, the user simply reselects on the fresh page.
    switchTarget( el );
  }, 10 );
} );

/** Click's vertical position within the viewport (0 = top, 1 = bottom), for matching scroll position in the source editor. */
function viewportFractionOf ( event: MouseEvent ): number {
  return Math.min( 1, Math.max( 0, event.clientY / window.innerHeight ) );
}

/** Cursor follow: let the extension scroll the source editor to the click point. */
function postRevealForClick ( event: MouseEvent, target: Element | null ): void {
  const clickedWid = widOf( target );
  if ( clickedWid === null ) return;

  let textOffset: number | undefined;
  const host = target?.closest( '[data-wid]' );
  const caret = document.caretRangeFromPoint( event.clientX, event.clientY );
  if ( host && caret && host.contains( caret.startContainer ) ) {
    // Text length from the element's content start to the caret equals the
    // number of rendered characters before the click point.
    const measure = document.createRange();
    measure.selectNodeContents( host );
    measure.setEnd( caret.startContainer, caret.startOffset );
    textOffset = measure.toString().length;
  }
  vscode.postMessage( { type: 'reveal', wid: clickedWid, textOffset, viewportFraction: viewportFractionOf( event ) } );
}

// Alt+click selects the exact element under the cursor (tables, lists,
// divs…); Alt+clicking again at the same spot steps one level further out
// (e.g. <i> → <u> → <span class="...">), wrapping back to the innermost.
//
// Registered on `window` in the CAPTURE phase so it runs before VS Code's own
// webview link-handling (which forwards clicks on real <a href="http...">
// elements to open externally) — capture-phase listeners fire in DOM-tree
// order regardless of registration order, so a window-level one always
// precedes a document-level one. stopPropagation keeps that interceptor (and
// the anchor's own default navigation) from ever seeing the event, so
// Alt+clicking a link selects it instead of navigating. Since that also
// stops the event from ever reaching the bubble-phase listener below, the
// reveal is posted here too — otherwise Alt+click would silently lose cursor
// follow. Alt+click's reveal asks the extension to select the resulting
// element's inner content in the source (rather than the click-point cursor
// placement plain clicks use); whether that actually happens is gated by a
// setting read on the extension side, since the webview has no config access.
window.addEventListener( 'click', ( event ) => {
  if ( !event.altKey ) return;
  const target = event.target as Element | null;
  if ( !target ) return;

  const chain = widElementChain( target );
  if ( chain.length === 0 ) return;
  event.preventDefault();
  event.stopPropagation();
  clearFlash();
  const currentIndex = currentTarget ? chain.indexOf( currentTarget ) : -1;
  const next = currentIndex === -1 ? chain[ 0 ] : chain[ ( currentIndex + 1 ) % chain.length ];
  const nextWid = widOf( next );
  if ( nextWid !== null ) {
    vscode.postMessage( { type: 'reveal', wid: nextWid, selectContent: true, viewportFraction: viewportFractionOf( event ) } );
  }
  switchTarget( next );
}, true );

document.addEventListener( 'click', ( event ) => {
  const target = event.target as Element | null;
  clearFlash();
  postRevealForClick( event, target );

  if ( currentTarget && target && ( target === currentTarget || currentTarget.contains( target ) ) ) {
    return; // still inside the element being edited - not a deselect
  }

  // A plain click that isn't part of continuing the current edit - whether
  // currentTarget is a real element (click landed outside it) or already
  // null (e.g. a source-side click's commitNow already cleared it) - is a
  // deliberate "clicked away, nothing left selected" gesture.
  if ( currentTarget ) {
    endEdit( true, true );
  }
  vscode.postMessage( { type: 'deselect' } );
} );

// ---------------------------------------------------------------------------
// Commands from the extension (sidebar-originated)
// ---------------------------------------------------------------------------

/**
 * Collapse execCommand's cancellation nesting. Two shapes occur, both
 * produced when execCommand adds a neutralizing inline style instead of
 * removing/adding the plain tag it should:
 *
 *  - Shape A ("span outside"): toggling bold ON inside already-bold text
 *    that was previously un-bolded with a neutralizer span nests a fresh
 *    <b> *inside* that span instead of removing it:
 *    <span style="font-weight: normal"><b>X</b></span>. The wrapper here is
 *    always the effective style (closest to X), so the pair always renders
 *    bold; which layer is redundant depends on whether the surroundings are
 *    already bold (drop both) or not (keep just the wrapper).
 *
 *  - Shape B ("span inside"): toggling italic OFF inside a real <i> (e.g.
 *    nested in <u><i>X</i></u>) nests the neutralizer *inside* the <i>
 *    instead of removing it: <i><span style="font-style: normal">X</span></i>.
 *    The span here is always the effective style (closest to X, so X is
 *    always non-italic) — the wrapper is therefore always redundant and can
 *    be dropped; the span itself is only redundant when the surroundings are
 *    already non-italic.
 */
interface ExecRule {
  command: 'bold' | 'italic' | 'underline';
  /**
   * Candidate inline property name(s) the browser might write for this
   * neutralizer (checked against the span's literal style attribute).
   * Underline lists both the shorthand and the longhand since which one
   * Chromium emits for execCommand('underline') isn't nailed down here —
   * only manual testing in the dev host confirms it; listing both makes the
   * cleanup work either way.
   */
  props: string[];
  /** Canonical property to read via getComputedStyle for inherited-state checks. */
  computedProp: string;
  tags: string[];
  /** Does this raw property value represent the format being ON (e.g. bold/italic/underline)? */
  activeTest: ( v: string ) => boolean;
}

const EXEC_RULES: ExecRule[] = [
  {
    command: 'bold',
    props: [ 'font-weight' ], computedProp: 'font-weight', tags: [ 'B', 'STRONG' ],
    activeTest: ( v ) => v === 'bold' || parseInt( v, 10 ) >= 600
  },
  {
    command: 'italic',
    props: [ 'font-style' ], computedProp: 'font-style', tags: [ 'I', 'EM' ],
    activeTest: ( v ) => v.includes( 'italic' ) || v.includes( 'oblique' )
  },
  {
    command: 'underline',
    props: [ 'text-decoration', 'text-decoration-line' ],
    computedProp: 'text-decoration-line', tags: [ 'U' ],
    activeTest: ( v ) => v.includes( 'underline' )
  }
];

/**
 * Does `el` carry nothing but instrumentation attributes (data-wid,
 * contenteditable, an already-empty class) plus whichever attribute names are
 * explicitly allowed? A span/tag that survived a commit+reload is a real
 * source element — it carries a data-wid — so "freshly created this session,
 * no other attributes at all" can't be assumed; this tolerates that.
 */
function hasOnlyAllowedAttrs ( el: Element, allowed: string[] = [] ): boolean {
  return [ ...el.attributes ].every( ( attr ) =>
    allowed.includes( attr.name ) || attr.name === 'data-wid' || attr.name === 'contenteditable' ||
    ( attr.name === 'class' && cleanAttr( el as HTMLElement, 'class' ) === null ) );
}

/**
 * Is this a plain neutralizing span for `rule` — only one style set (besides
 * instrumentation), and that style's value represents the format being OFF?
 * Checked via the rule's own `activeTest` (inverted) rather than a fixed
 * string like "normal", since Chromium doesn't reliably emit one exact
 * string for "not bold"/"not underlined" (e.g. it may use "400" instead of
 * "normal" for font-weight depending on context).
 */
function isNeutralSpan ( el: Element, rule: ExecRule ): el is HTMLElement {
  if ( el.tagName !== 'SPAN' || ( el as HTMLElement ).style.length !== 1 ) {
    return false;
  }
  if ( !hasOnlyAllowedAttrs( el, [ 'style' ] ) ) return false;
  return rule.props.some( ( prop ) => {
    const value = ( el as HTMLElement ).style.getPropertyValue( prop ).trim();
    return value !== '' && !rule.activeTest( value );
  } );
}

/**
 * `el`'s one meaningful child element, ignoring empty/whitespace-only text
 * node siblings — execCommand's own DOM surgery routinely leaves those
 * behind, so a strict `childNodes.length === 1` check misses matches whose
 * wrapper/span isn't literally the only child node.
 */
function soleElementChild ( el: Element ): Element | null {
  const meaningful = [ ...el.childNodes ].filter( ( n ) =>
    n.nodeType === Node.ELEMENT_NODE || ( n.nodeType === Node.TEXT_NODE && ( n.textContent ?? '' ).trim() !== '' ) );
  return meaningful.length === 1 && meaningful[ 0 ].nodeType === Node.ELEMENT_NODE
    ? meaningful[ 0 ] as Element
    : null;
}

/** Shape A: unwrap a span[neutral] whose only child is the matching wrapper tag. */
function simplifyShapeA ( root: HTMLElement ): boolean {
  for ( const span of Array.from( root.querySelectorAll( 'span[style]' ) ) ) {
    const spanEl = span as HTMLElement;
    const rule = EXEC_RULES.find( ( r ) => isNeutralSpan( spanEl, r ) );
    if ( !rule ) continue;
    const onlyChild = soleElementChild( spanEl );
    if ( !onlyChild || !rule.tags.includes( onlyChild.tagName ) ) continue;

    const parent = spanEl.parentElement;
    if ( !parent ) continue;
    const inheritedActive = rule.activeTest(
      window.getComputedStyle( parent ).getPropertyValue( rule.computedProp ) );

    if ( inheritedActive ) {
      // <span normal><b>X</b></span> in bold surroundings ≡ plain X: flatten
      // the wrapper's children into its own position within the span first.
      while ( onlyChild.firstChild ) {
        onlyChild.parentNode!.insertBefore( onlyChild.firstChild, onlyChild );
      }
      onlyChild.remove();
    }
    // The span is always redundant here — move whatever remains (the
    // wrapper, or its flattened content, plus any stray whitespace text
    // node siblings) out in order, then drop the span itself.
    while ( spanEl.firstChild ) {
      parent.insertBefore( spanEl.firstChild, spanEl );
    }
    spanEl.remove();
    parent.normalize();
    return true;
  }
  return false;
}

/** Shape B: unwrap a wrapper tag whose only child is the matching span[neutral]. */
function simplifyShapeB ( root: HTMLElement ): boolean {
  for ( const rule of EXEC_RULES ) {
    for ( const tagName of rule.tags ) {
      for ( const wrapper of Array.from( root.getElementsByTagName( tagName ) ) ) {
        const onlyChild = soleElementChild( wrapper );
        if ( !onlyChild || !isNeutralSpan( onlyChild, rule ) ) continue;

        const parent = wrapper.parentElement;
        if ( !parent ) continue;

        // The span itself is only needed if the surroundings would
        // otherwise apply the active style (e.g. an outer <em>).
        const stillActive = rule.activeTest(
          window.getComputedStyle( parent ).getPropertyValue( rule.computedProp ) );
        if ( !stillActive ) {
          // Flatten the (now redundant) span's children into its own
          // position within the wrapper first.
          while ( onlyChild.firstChild ) {
            onlyChild.parentNode!.insertBefore( onlyChild.firstChild, onlyChild );
          }
          onlyChild.remove();
        }
        // The wrapper tag is always redundant (the span, wherever it ends up,
        // is always the effective style) — move whatever remains out in
        // order, preserving any stray whitespace text node siblings.
        while ( wrapper.firstChild ) {
          parent.insertBefore( wrapper.firstChild, wrapper );
        }
        wrapper.remove();
        parent.normalize();
        return true;
      }
    }
  }
  return false;
}

function simplifyExecArtifacts ( root: HTMLElement ): void {
  let changed = true;
  while ( changed ) {
    changed = simplifyShapeA( root ) || simplifyShapeB( root );
  }
}

/**
 * The committed-then-retoggled variant of the execCommand artifacts (see
 * simplifyShapeA/B above): once a wrap is committed, the outer element of
 * the pair carries a data-wid and becomes the editing target itself when its
 * text is reselected, so the *next* toggle nests inside it instead of
 * simplifying — the descendant-scan cleanup never sees it because the
 * pattern's root is the target, not one of its descendants. Detect either
 * shape on the target, collapse it in the DOM, and commit the parent
 * element's content. Returns true if it handled the commit (the panel
 * reloads shortly after).
 */
function collapseNeutralizedTarget (): boolean {
  const el = currentTarget;
  if ( !el ) return false;

  // Besides style/tag, only instrumentation attributes are allowed on `el`.
  if ( !hasOnlyAllowedAttrs( el, [ 'style' ] ) ) return false;

  const parent = el.parentElement;
  if ( !parent || parent === document.body || parent === document.documentElement ) return false;
  const parentWid = widOf( parent );
  if ( parentWid === null ) return false;

  const only = soleElementChild( el );

  if ( el.tagName === 'SPAN' && el.style.length === 1 && only ) {
    // Shape A: target is the neutralizer span; its only child is the wrapper tag.
    const rule = EXEC_RULES.find( ( r ) => isNeutralSpan( el, r ) );
    if ( !rule || !rule.tags.includes( only.tagName ) ) return false;

    const inheritedActive = rule.activeTest(
      window.getComputedStyle( parent ).getPropertyValue( rule.computedProp ) );
    const wrapper = only as HTMLElement;
    if ( inheritedActive ) {
      // Active surroundings: span + wrapper cancel out completely — flatten
      // the wrapper's children into its own position within the span.
      while ( wrapper.firstChild ) el.insertBefore( wrapper.firstChild, wrapper );
      wrapper.remove();
    }
  } else {
    // Shape B: target is the wrapper tag; its only child is the neutralizer span.
    const rule = EXEC_RULES.find( ( r ) => r.tags.includes( el.tagName ) );
    if ( !rule || !only || !isNeutralSpan( only, rule ) ) return false;

    const spanEl = only as HTMLElement;
    const stillActive = rule.activeTest(
      window.getComputedStyle( parent ).getPropertyValue( rule.computedProp ) );
    if ( !stillActive ) {
      // Surroundings already match the span's neutral value: it too is
      // redundant — flatten its children into its own position within el.
      while ( spanEl.firstChild ) el.insertBefore( spanEl.firstChild, spanEl );
      spanEl.remove();
    }
  }

  // Shared tail for both shapes: lift whatever remains of el's children out
  // to parent — in order, including any stray whitespace text node siblings
  // execCommand's own DOM surgery left behind — then drop el itself.
  while ( el.firstChild ) parent.insertBefore( el.firstChild, el );
  el.remove();
  parent.normalize();
  endEditSilently();
  postMutations( [ { kind: 'innerHTML', wid: parentWid, html: cleanInnerHtml( parent ) } ] );
  return true;
}

/**
 * Is `el`'s tag one of `tags`, with no attributes beyond instrumentation
 * (data-wid, contenteditable, and a class that's already effectively empty)?
 * Returns its wid if so, else null. Used to decide whether an element is
 * "pure clutter" that can be unwrapped without losing any real markup.
 */
function bareElementWid ( el: HTMLElement, tags: string[] ): number | null {
  if ( !tags.includes( el.tagName ) ) return null;
  return hasOnlyAllowedAttrs( el ) ? widOf( el ) : null;
}

/** Move `el`'s children up into its parent, then remove `el` — keeps content, drops the tag. */
function unwrapInDom ( el: HTMLElement ): void {
  const parent = el.parentNode;
  if ( !parent ) return;
  while ( el.firstChild ) {
    parent.insertBefore( el.firstChild, el );
  }
  el.remove();
}

/**
 * A <span> whose last class was just removed and which carries no other
 * attributes is pure clutter: unwrap it (keep its children) and tell the
 * extension to drop its tags from the source. Returns true if unwrapped.
 */
function maybeUnwrapBareSpan (): boolean {
  const el = currentTarget;
  if ( !el ) return false;
  const wid = bareElementWid( el, [ 'SPAN' ] );
  if ( wid === null ) return false;

  endEditSilently();
  unwrapInDom( el );
  postMutations( [ { kind: 'unwrapElement', wid } ] );
  return true;
}

/**
 * If the editing target IS exactly the tag that realizes `command` (e.g.
 * toggling underline while the target is a bare <u>), execCommand cannot
 * remove it: a contentEditable root's own tag is not manipulable content
 * from a command's point of view — commands restructure tags *inside* the
 * editable region, never the root element that defines it. Unwrap it
 * directly instead, the same way a bare leftover <span> is unwrapped.
 * Returns true if it handled the toggle (the panel reloads shortly after).
 */
function unwrapIfTargetIsFormatTag ( command: 'bold' | 'italic' | 'underline' ): boolean {
  const el = currentTarget;
  if ( !el ) return false;
  const rule = EXEC_RULES.find( ( r ) => r.command === command );
  if ( !rule ) return false;
  const wid = bareElementWid( el, rule.tags );
  if ( wid === null ) return false;

  endEditSilently();
  unwrapInDom( el );
  postMutations( [ { kind: 'unwrapElement', wid } ] );
  return true;
}

/**
 * B/I/U follow the same convention as class/color: a text selection formats
 * just that run; a bare caret (or a selection left over from before the
 * target was switched — e.g. after Alt+click or a breadcrumb pick, both of
 * which don't touch the browser selection themselves) formats the whole
 * element. Since bold/italic/underline must come out as real tags,
 * "whole element" is achieved by selecting all of the target's content
 * before execCommand runs, so the browser has something to wrap/unwrap.
 */
function selectWholeTargetIfNoSelection (): void {
  if ( !currentTarget ) return;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;
  if ( selection && range && !range.collapsed && currentTarget.contains( range.commonAncestorContainer ) ) {
    return; // a real selection inside the target already exists
  }
  const wholeRange = document.createRange();
  wholeRange.selectNodeContents( currentTarget );
  selection?.removeAllRanges();
  selection?.addRange( wholeRange );
}

/**
 * Plain-text offsets (from el's content start) of the current selection,
 * measured the same way postRevealForClick measures a click point. Captured
 * before an execCommand so the exact same run of text can be reselected
 * afterward — execCommand and the simplifyExecArtifacts cleanup that follows
 * it restructure the tags around the text but never the text itself, so the
 * offsets still land on the same characters once that's done.
 */
function captureSelectionOffsets ( el: HTMLElement ): { start: number; end: number } | null {
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;
  if ( !range || !el.contains( range.startContainer ) || !el.contains( range.endContainer ) ) return null;

  const measure = document.createRange();
  measure.selectNodeContents( el );
  measure.setEnd( range.startContainer, range.startOffset );
  const start = measure.toString().length;
  measure.setEnd( range.endContainer, range.endOffset );
  const end = measure.toString().length;
  return { start, end };
}

/**
 * Reselect the plain-text span `offsets` within el — the counterpart to
 * captureSelectionOffsets. Leaving the just-formatted text selected (rather
 * than wherever execCommand's own DOM surgery happens to leave the caret)
 * lets a toolbar button be clicked again immediately to toggle the format
 * back off, with no manual reselection.
 */
function restoreSelectionOffsets ( el: HTMLElement, offsets: { start: number; end: number } | null ): void {
  if ( !offsets || offsets.start === offsets.end ) return;
  const walker = document.createTreeWalker( el, NodeFilter.SHOW_TEXT );
  const range = document.createRange();
  let total = 0;
  let started = false;
  for ( let node = walker.nextNode(); node; node = walker.nextNode() ) {
    const len = ( node.textContent ?? '' ).length;
    if ( !started && total + len >= offsets.start ) {
      range.setStart( node, offsets.start - total );
      started = true;
    }
    if ( started && total + len >= offsets.end ) {
      range.setEnd( node, offsets.end - total );
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange( range );
      return;
    }
    total += len;
  }
}

/**
 * Pure semantic tags: bold/italic/underline mean only that, and a link's own
 * attributes are href/target/etc., not styling — so a class/id/style
 * belongs on a <span> wrapping their content rather than on the tag itself
 * (keeps `<i>x</i>` from growing into `<i class="...">x</i>`, which is both
 * ugly and conflates two concerns on one tag).
 */
const PURE_FORMAT_TAGS = new Set( [ 'B', 'STRONG', 'I', 'EM', 'U', 'A' ] );

/** Wrap all of currentTarget's content in a fresh <span> carrying `attrs`. */
function wrapWholeTargetInSpan ( attrs: Record<string, string> ): void {
  if ( !currentTarget ) return;
  const span = document.createElement( 'span' );
  for ( const [ name, value ] of Object.entries( attrs ) ) {
    span.setAttribute( name, value );
  }
  while ( currentTarget.firstChild ) {
    span.appendChild( currentTarget.firstChild );
  }
  currentTarget.appendChild( span );
}

/**
 * Set a style property on currentTarget, unless it's a pure format tag — then
 * wrap its whole content in a span carrying that style instead (same
 * reasoning as PURE_FORMAT_TAGS above, applied to color/align/size).
 */
function applyStyleOrWrapWhole ( prop: string, value: string ): void {
  if ( !currentTarget ) return;
  if ( PURE_FORMAT_TAGS.has( currentTarget.tagName ) ) {
    wrapWholeTargetInSpan( { style: `${ prop }: ${ value }` } );
  } else {
    currentTarget.style.setProperty( prop, value );
  }
}

/** Normalize a computed text-align value to one of the align toolbar's three buttons, or null (e.g. justify). */
function normalizedAlign ( computed: string ): 'left' | 'center' | 'right' | null {
  if ( computed === 'left' || computed === 'start' ) return 'left';
  if ( computed === 'right' || computed === 'end' ) return 'right';
  if ( computed === 'center' ) return 'center';
  return null;
}

/**
 * Wrap the current text selection in a span with the given class(es); with no
 * selection (or one outside the editing target), add the class(es) to the
 * whole element instead — unless it's a pure format tag, which gets a
 * wrapping span like the selection case, rather than the class going on the
 * b/i/u tag itself.
 */
function applyClassOrWrapSelection ( className: string ): void {
  if ( !currentTarget ) return;
  const classes = className.split( ' ' ).filter( ( c ) => c );
  if ( classes.length === 0 ) return;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;

  if ( selection && range && !range.collapsed && currentTarget.contains( range.commonAncestorContainer ) ) {
    // Wrap just the selected fragment; extractContents splits partially
    // selected nodes at the range boundaries.
    const span = document.createElement( 'span' );
    span.className = classes.join( ' ' );
    span.appendChild( range.extractContents() );
    range.insertNode( span );
    const newRange = document.createRange();
    newRange.selectNodeContents( span );
    selection.removeAllRanges();
    selection.addRange( newRange );
  } else if ( PURE_FORMAT_TAGS.has( currentTarget.tagName ) ) {
    wrapWholeTargetInSpan( { class: classes.join( ' ' ) } );
  } else {
    currentTarget.classList.add( ...classes );
  }
  window.setTimeout( reportSelection, 10 );
}

const INSERT_TEMPLATES: Record<string, string> = {
  p: '<p>New paragraph</p>',
  div: '<div>New div</div>',
  span: '<span>new span</span>',
  ul: '<ul>\n  <li>Item 1</li>\n  <li>Item 2</li>\n</ul>',
  li: '<li>New item</li>',
  table: '<table>\n  <tr>\n    <td>Cell 1</td>\n    <td>Cell 2</td>\n  </tr>\n  <tr>\n    <td>Cell 3</td>\n    <td>Cell 4</td>\n  </tr>\n</table>'
};

// Keep in sync with DEFAULT_INSERT_HREF in src/session/sourceActions.ts
// (protocol.ts must stay types-only, so it can't be shared at runtime).
const DEFAULT_INSERT_HREF = 'http://www.museum.lsu.edu/~Remsen/';

// Temporary marker on a freshly-inserted placeholder-href <a>, added while it
// lives only in the uncommitted live DOM (see handleInsertLink) so the diffed
// innerHTML at commit time can still find it and report where the reminder
// cursor should land — then stripped from the outgoing html so it never
// reaches the saved source. cleanInnerHtml() only strips data-wid and
// contenteditable, so this survives the diff untouched until extractHrefReminder.
const HREF_REMINDER_ATTR = 'data-href-reminder';

/**
 * Build the HTML for a new element. Every tag but `a` is a static template;
 * `a` needs its href built via the DOM (element.outerHTML), whose serializer
 * escapes the attribute value correctly with no hand-rolled escaping.
 */
function buildInsertHtml ( tag: string, href?: string ): string | null {
  if ( tag === 'a' ) {
    const a = document.createElement( 'a' );
    a.setAttribute( 'href', href || '#' );
    a.textContent = 'link text';
    return a.outerHTML;
  }
  return INSERT_TEMPLATES[ tag ] ?? null;
}

/**
 * Insert a new element from its template: after the current target (li goes
 * into the enclosing list), or after the last body element when nothing is
 * selected. Batched with any pending edits so everything lands in one commit.
 */
function handleInsert ( tag: string, href?: string ): void {
  const html = buildInsertHtml( tag, href );
  if ( !html ) return;

  let hrefReminderOffset: number | undefined;
  if ( tag === 'a' && ( href || '#' ) === DEFAULT_INSERT_HREF ) {
    const marker = `href="${ DEFAULT_INSERT_HREF }"`;
    const idx = html.indexOf( marker );
    if ( idx !== -1 ) hrefReminderOffset = idx + 'href="'.length + DEFAULT_INSERT_HREF.length;
  }

  const mutations: Mutation[] = [];
  let anchor: Extract<Mutation, { kind: 'insertElement'; }>[ 'anchor' ] | null = null;

  if ( tag === 'li' ) {
    // A list item only makes sense inside a list: after the selected <li>,
    // or appended to the selected <ul>/<ol>.
    const host = currentTarget?.closest( 'li, ul, ol' ) as HTMLElement | null;
    const wid = host ? widOf( host ) : null;
    if ( !host || wid === null ) return;
    anchor = host.tagName === 'LI'
      ? { siblingWid: wid, position: 'after' }
      : { parentWid: wid, position: 'append' };
  } else if ( currentTarget ) {
    const wid = widOf( currentTarget );
    if ( wid !== null ) {
      anchor = { siblingWid: wid, position: 'after' };
    }
  }

  if ( currentTarget ) {
    // Batch the pending edits with the insert so both land in one commit.
    mutations.push( ...pendingMutations() );
    endEditSilently();
  }
  if ( !anchor ) {
    const lastWid = lastBodyWid();
    if ( lastWid === null ) return;
    anchor = { siblingWid: lastWid, position: 'after' };
  }

  mutations.push( {
    kind: 'insertElement', anchor, html,
    ...( hrefReminderOffset !== undefined ? { hrefReminderOffset } : {} )
  } );
  postMutations( mutations );
}

/**
 * Insert a link relative to the live caret/selection rather than as a block
 * sibling: a text selection gets wrapped in the <a>; a bare caret gets a new
 * `<a href="...">link text</a>` inserted right there. Both are plain DOM
 * edits inside the open editing session — left uncommitted, same as
 * execCommand formatting — so the ordinary innerHTML diff at commit time
 * captures the change with no new mutation kind needed (a placeholder href
 * is flagged for pendingMutations() via HREF_REMINDER_ATTR, see there).
 */
function handleInsertLink ( href: string ): void {
  if ( !currentTarget ) return;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;
  if ( !range || !currentTarget.contains( range.commonAncestorContainer ) ) return;

  const anchor = document.createElement( 'a' );
  anchor.setAttribute( 'href', href );
  if ( href === DEFAULT_INSERT_HREF ) {
    anchor.setAttribute( HREF_REMINDER_ATTR, '1' );
  }

  if ( !range.collapsed ) {
    // Wrap the selected text in the link, same splitting behavior as
    // applyClassOrWrapSelection.
    anchor.appendChild( range.extractContents() );
    range.insertNode( anchor );
    const newRange = document.createRange();
    newRange.selectNodeContents( anchor );
    selection!.removeAllRanges();
    selection!.addRange( newRange );
  } else {
    // No selection: insert a new link with placeholder text at the caret.
    anchor.textContent = 'link text';
    range.insertNode( anchor );
    range.setStartAfter( anchor );
    range.collapse( true );
    selection!.removeAllRanges();
    selection!.addRange( range );
  }
  window.setTimeout( reportSelection, 10 );
}

/** End the editing session without committing (used when the caller posts its own mutations). */
function endEditSilently (): void {
  if ( !currentTarget ) return;
  currentTarget.removeAttribute( 'contenteditable' );
  currentTarget.classList.remove( EDITING_CLASS, PENDING_CLASS );
  if ( currentTarget.getAttribute( 'class' ) === '' ) {
    currentTarget.removeAttribute( 'class' );
  }
  currentTarget = null;
  vscode.postMessage( {
    type: 'selection',
    state: { editing: false, formats: { bold: false, italic: false, underline: false } }
  } );
}

/** Wid of the last mapped top-level body element — the fallback insert anchor. */
function lastBodyWid (): number | null {
  const candidates = document.body.querySelectorAll( ':scope > [data-wid]' );
  for ( let i = candidates.length - 1; i >= 0; i-- ) {
    const el = candidates[ i ] as HTMLElement;
    if ( el.tagName !== 'SCRIPT' ) {
      return widOf( el );
    }
  }
  return null;
}

window.addEventListener( 'message', ( event: MessageEvent<ExtToPanel> ) => {
  const message = event.data;
  switch ( message.type ) {
    case 'exec': {
      if ( !currentTarget ) return;
      if ( unwrapIfTargetIsFormatTag( message.command ) ) return; // committed; reload incoming
      currentTarget.focus();
      selectWholeTargetIfNoSelection();
      const offsets = captureSelectionOffsets( currentTarget );
      document.execCommand( 'styleWithCSS', false, 'false' );
      document.execCommand( message.command, false );
      if ( collapseNeutralizedTarget() ) return; // committed; reload incoming
      simplifyExecArtifacts( currentTarget );
      restoreSelectionOffsets( currentTarget, offsets );
      window.setTimeout( reportSelection, 10 );
      return;
    }

    case 'selectTarget': {
      const el = document.querySelector( `[data-wid="${ message.wid }"]` ) as HTMLElement | null;
      if ( el ) {
        switchTarget( el );
      }
      return;
    }

    case 'deleteElement': {
      if ( !currentTarget ) return;
      const wid = widOf( currentTarget );
      const element = currentTarget;
      endEditSilently();
      if ( wid !== null ) {
        element.remove();
        postMutations( [ { kind: 'removeElement', wid } ] );
      }
      return;
    }

    case 'applyClass':
      if ( !currentTarget ) return;
      if ( message.op === 'add' ) {
        // Same convention as the Text color dropdown: a text selection gets
        // wrapped; a bare caret applies the class to the whole element.
        applyClassOrWrapSelection( message.className );
      } else {
        currentTarget.classList.remove( message.className );
        if ( !maybeUnwrapBareSpan() ) {
          window.setTimeout( reportSelection, 10 );
        }
      }
      return;

    case 'wrapClass':
      if ( !currentTarget ) return;
      applyClassOrWrapSelection( message.className );
      return;

    case 'applyId':
      if ( !currentTarget ) return;
      if ( message.id ) {
        if ( PURE_FORMAT_TAGS.has( currentTarget.tagName ) ) {
          wrapWholeTargetInSpan( { id: message.id } );
        } else {
          currentTarget.id = message.id;
        }
      } else {
        currentTarget.removeAttribute( 'id' );
      }
      reportSelection();
      return;

    case 'textStyle':
      if ( !currentTarget ) return;
      if ( message.prop === 'color' ) {
        const selection = window.getSelection();
        const range = selection && selection.rangeCount > 0 ? selection.getRangeAt( 0 ) : null;
        if ( range && !range.collapsed && currentTarget.contains( range.commonAncestorContainer ) ) {
          currentTarget.focus();
          document.execCommand( 'styleWithCSS', false, 'true' );
          document.execCommand( 'foreColor', false, message.value );
          document.execCommand( 'styleWithCSS', false, 'false' );
        } else {
          // No text selection: color the whole element, like the class options do.
          applyStyleOrWrapWhole( 'color', message.value );
        }
      } else if ( message.prop === 'align' ) {
        const current = normalizedAlign( window.getComputedStyle( currentTarget ).textAlign );
        if ( current === message.value && !PURE_FORMAT_TAGS.has( currentTarget.tagName ) ) {
          // Clicking the already-active alignment again reverts to default,
          // mirroring the B/I/U toolbar buttons' toggle-off behavior.
          currentTarget.style.removeProperty( 'text-align' );
        } else {
          applyStyleOrWrapWhole( 'text-align', message.value );
        }
      } else if ( message.prop === 'size' ) {
        applyStyleOrWrapWhole( 'font-size', message.value );
      }
      window.setTimeout( reportSelection, 10 );
      return;

    case 'insert':
      if ( message.tag === 'a' && currentTarget ) {
        // An active editing session has a real caret/selection to anchor to;
        // without one, fall back to inserting a block-level link like the
        // other tags.
        handleInsertLink( message.href || '#' );
      } else {
        handleInsert( message.tag, message.href );
      }
      return;

    case 'commitNow':
      // The user started working from the source editor, or the extension
      // is about to save; commit any pending preview edits so nothing is
      // lost. This is an extension-initiated instruction, not a user
      // gesture in the preview, and the extension already knows editing
      // stopped - it caused this itself - so skip the idle `selection` echo
      // (silent). Always ack, whether or not there was anything to commit,
      // so a save waiting on this can proceed.
      if ( currentTarget ) {
        endEdit( true, true );
      }
      vscode.postMessage( { type: 'committed' } );
      return;

    case 'scrollTo': {
      const el = document.querySelector( `[data-wid="${ message.wid }"]` ) as HTMLElement | null;
      if ( !el ) return;
      // Scroll so the element lands at the given fraction of the viewport
      // height (matching where it sat in the source editor's viewport), or
      // a bit below the top edge by default. scrollIntoView has no
      // pixel-offset option, so compute the target position and scroll to it directly.
      const offset = message.viewportFraction !== undefined ? message.viewportFraction * window.innerHeight : 30;
      const targetTop = el.getBoundingClientRect().top + window.scrollY - offset;
      window.scrollTo( { top: targetTop, behavior: 'smooth' } );
      if ( el !== currentTarget && el !== flashedElement ) {
        clearFlash();
        el.classList.add( 'wysiwyg-flash' );
        flashedElement = el;
      }
      return;
    }

    case 'refreshCss':
      for ( const link of document.querySelectorAll( 'link[rel~="stylesheet" i]' ) ) {
        const linkEl = link as HTMLLinkElement;
        const original = linkEl.dataset.origHref ?? linkEl.getAttribute( 'href' );
        if ( !original || /^(https?:)?\/\//i.test( original ) ) continue;
        linkEl.dataset.origHref = original;
        linkEl.setAttribute( 'href', `${ original.split( '?' )[ 0 ] }?v=${ Date.now() }` );
      }
      return;
  }
} );

// ---------------------------------------------------------------------------
// Scroll preservation across reloads
// ---------------------------------------------------------------------------

/** Persist the scroll position in webview state so reloads can restore it. */
function saveScroll (): void {
  vscode.setState( { scrollX: window.scrollX, scrollY: window.scrollY } );
}

let scrollTimer: number | undefined;
window.addEventListener( 'scroll', () => {
  if ( scrollTimer !== undefined ) return;
  scrollTimer = window.setTimeout( () => {
    scrollTimer = undefined;
    saveScroll();
  }, 150 );
}, { passive: true } );

const savedScroll = vscode.getState();
if ( savedScroll ) {
  requestAnimationFrame( () => window.scrollTo( savedScroll.scrollX, savedScroll.scrollY ) );
}

vscode.postMessage( { type: 'ready' } );
