// Sidebar webview script for the "Text Options" view. Renders the formatting
// controls (B/I/U, Text color dropdown, classes, id, insert) from two pieces
// of state pushed by the extension — the current SelectionState and the
// CssIndexData parsed from linked stylesheets — and forwards every user
// action back as a SidebarToExt message. Holds no editing logic of its own.
// Compiled by tsconfig.webview.json into out/webview-dist/webview/sidebar.js.

import type { CssIndexData, ExtToSidebar, InsertTag, MenuCategory, SelectionState, SidebarToExt } from '../shared/protocol';

interface VsCodeApi {
  postMessage ( message: SidebarToExt ): void;
  getState (): unknown;
  setState ( state: unknown ): void;
}
declare function acquireVsCodeApi (): VsCodeApi;

const vscode = acquireVsCodeApi();

/** Fetch a required element by id, failing loudly if the markup is out of sync. */
const $ = <T extends HTMLElement> ( id: string ): T => {
  const el = document.getElementById( id );
  if ( !el ) throw new Error( `missing #${ id }` );
  return el as T;
};

const noSessionEl = $( 'no-session' );
const controlsEl = $( 'controls' );
const idleHintEl = $( 'idle-hint' );
const textSection = $( 'text-section' );
const classSection = $( 'class-section' );
const idSection = $( 'id-section' );
const insertSection = $( 'insert-section' );
const breadcrumbEl = $( 'breadcrumb' );
const classChips = $( 'class-chips' );
const classSelect = $<HTMLSelectElement>( 'class-select' );
const classFileSelect = $<HTMLSelectElement>( 'class-file-select' );
const newClassGroupSelect = $<HTMLSelectElement>( 'new-class-group' );
const idSelect = $<HTMLSelectElement>( 'id-select' );
const idFileSelect = $<HTMLSelectElement>( 'id-file-select' );
const currentIdEl = $( 'current-id' );

let selectionState: SelectionState | null = null;
let cssIndex: CssIndexData | null = null;

/** Post a user action to the extension (routed to the active editor session). */
function send ( message: SidebarToExt ): void {
  vscode.postMessage( message );
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

const formatActions: [ string, 'bold' | 'italic' | 'underline' ][] = [
  [ 'btn-bold', 'bold' ], [ 'btn-italic', 'italic' ], [ 'btn-underline', 'underline' ]
];
for ( const [ id, action ] of formatActions ) {
  const button = $( id );
  button.addEventListener( 'mousedown', ( e ) => e.preventDefault() );
  button.addEventListener( 'click', () => send( { type: 'action', action } ) );
}

$( 'btn-delete' ).addEventListener( 'click', () => send( { type: 'action', action: 'delete' } ) );

for ( const button of document.querySelectorAll<HTMLElement>( '.align' ) ) {
  button.addEventListener( 'mousedown', ( e ) => e.preventDefault() );
  button.addEventListener( 'click', () =>
    send( { type: 'textStyle', prop: 'align', value: button.dataset.align ?? 'left' } ) );
}

// ---------------------------------------------------------------------------
// Text-class dropdown (replaces the plain color picker)
// ---------------------------------------------------------------------------

type MenuEntry =
  | { kind: 'class'; label: string; className: string; }
  | { kind: 'custom'; }
  | { kind: 'group'; label: string; entries: MenuEntry[]; };

/** Menu entry whose label and applied class are the same single name. */
const classEntry = ( name: string ): MenuEntry => ( { kind: 'class', label: name, className: name } );

const TEXT_CLASS_MENU: MenuEntry[] = [
  classEntry( 'info' ),
  classEntry( 'red' ),
  classEntry( 'name' ),
  classEntry( 'date' ),
  { kind: 'custom' },
  {
    kind: 'group', label: 'status', entries: [
      'endemic', 'endemicBreeder', 'introduced', 'nonBreeder', 'vagrant', 'extinct'
    ].map( classEntry )
  },
  {
    kind: 'group', label: 'ranks', entries: [
      ...[ 'subclass', 'infraclass', 'order', 'suborder', 'family', 'subfamily' ].map( classEntry ),
      {
        kind: 'group', label: 'commonName', entries: [
          { kind: 'class', label: '<none>', className: 'commonName' },
          { kind: 'class', label: 'introduced', className: 'commonName introduced' },
          { kind: 'class', label: 'nonBreeder', className: 'commonName nonBreeder' },
          { kind: 'class', label: 'vagrant', className: 'commonName vagrant' },
          { kind: 'class', label: 'extinct', className: 'commonName extinct' }
        ]
      } satisfies MenuEntry
    ]
  },
  {
    kind: 'group', label: 'proposals', entries: [
      'resolvedProposal', 'proposalNeeded', 'pendingProposal'
    ].map( classEntry )
  }
];

const textClassBtn = $<HTMLButtonElement>( 'text-class-btn' );
const textClassMenu = $( 'text-class-menu' );
const customColorInput = $<HTMLInputElement>( 'custom-color-input' );

/** Hide the Text color dropdown popup. */
function closeTextClassMenu (): void {
  textClassMenu.hidden = true;
}

/**
 * Render menu entries into the popup: class entries in their CSS color,
 * click-to-expand group headers, and the <custom color> item that opens the
 * hidden color picker. Recurses for nested groups (e.g. ranks → commonName).
 */
function buildMenuEntries ( container: HTMLElement, entries: MenuEntry[], depth: number ): void {
  const indent = `${ 10 + depth * 14 }px`;
  for ( const entry of entries ) {
    if ( entry.kind === 'group' ) {
      const header = document.createElement( 'button' );
      header.className = 'dd-group-header';
      header.style.paddingLeft = indent;
      const chevron = document.createElement( 'span' );
      chevron.className = 'dd-chevron';
      chevron.textContent = '▸';
      header.appendChild( chevron );
      header.appendChild( document.createTextNode( entry.label ) );
      container.appendChild( header );

      const sub = document.createElement( 'div' );
      sub.className = 'dd-sub';
      sub.hidden = true;
      buildMenuEntries( sub, entry.entries, depth + 1 );
      container.appendChild( sub );

      header.addEventListener( 'click', () => {
        sub.hidden = !sub.hidden;
        chevron.textContent = sub.hidden ? '▸' : '▾';
      } );
      continue;
    }

    const item = document.createElement( 'button' );
    item.className = 'dd-item';
    item.style.paddingLeft = indent;
    if ( entry.kind === 'custom' ) {
      item.textContent = '<custom color>';
      item.addEventListener( 'click', () => {
        closeTextClassMenu();
        customColorInput.click();
      } );
    } else {
      item.textContent = entry.label;
      const color = cssIndex?.classColors[ entry.className ];
      if ( color ) {
        item.style.color = color;
      }
      item.title = `class="${ entry.className }"`;
      item.addEventListener( 'click', () => {
        closeTextClassMenu();
        send( { type: 'wrapClass', className: entry.className } );
      } );
    }
    container.appendChild( item );
  }
}

/** Fixed menu merged with color classes discovered in the CSS. */
function buildDynamicMenu (): MenuEntry[] {
  const covered = new Set<string>();
  const collectCovered = ( entries: MenuEntry[] ): void => {
    for ( const entry of entries ) {
      if ( entry.kind === 'class' ) {
        for ( const name of entry.className.split( ' ' ) ) covered.add( name );
      } else if ( entry.kind === 'group' ) {
        collectCovered( entry.entries );
      }
    }
  };
  collectCovered( TEXT_CLASS_MENU );

  const colors = cssIndex?.classColors ?? {};
  const placements = cssIndex?.menuPlacements ?? {};
  const candidates = [ ...new Set( [ ...Object.keys( colors ), ...Object.keys( placements ) ] ) ]
    .filter( ( name ) => !name.includes( ' ' ) && !covered.has( name ) )
    .sort();

  const extras: Record<MenuCategory, MenuEntry[]> = { top: [], status: [], ranks: [], proposals: [], other: [] };
  for ( const name of candidates ) {
    extras[ placements[ name ] ?? 'other' ].push( classEntry( name ) );
  }

  const menu: MenuEntry[] = [];
  for ( const entry of TEXT_CLASS_MENU ) {
    if ( entry.kind === 'group' &&
      ( entry.label === 'status' || entry.label === 'ranks' || entry.label === 'proposals' ) ) {
      menu.push( { kind: 'group', label: entry.label, entries: [ ...entry.entries, ...extras[ entry.label ] ] } );
    } else if ( entry.kind === 'custom' ) {
      // Uncategorized ('top') and 'other' extras both sit flat, above <custom color>.
      menu.push( ...extras.top, ...extras.other, entry );
    } else {
      menu.push( entry );
    }
  }
  return menu;
}

/** Rebuild the Text color popup DOM (called whenever the CSS index changes). */
function rebuildTextClassMenu (): void {
  textClassMenu.textContent = '';
  buildMenuEntries( textClassMenu, buildDynamicMenu(), 0 );
}

textClassBtn.addEventListener( 'mousedown', ( e ) => e.preventDefault() );
textClassBtn.addEventListener( 'click', () => {
  textClassMenu.hidden = !textClassMenu.hidden;
} );

document.addEventListener( 'click', ( e ) => {
  if ( textClassMenu.hidden ) return;
  const target = e.target as Node;
  if ( textClassBtn.contains( target ) || textClassMenu.contains( target ) ) return;
  closeTextClassMenu();
} );

customColorInput.addEventListener( 'change', ( e ) =>
  send( { type: 'textStyle', prop: 'color', value: ( e.target as HTMLInputElement ).value } ) );

// ---------------------------------------------------------------------------
// Size dropdown (same button + popup-menu pattern as the Color dropdown)
// ---------------------------------------------------------------------------

const SIZE_MENU: { label: string; value: string; }[] = [
  { label: '(default)', value: '' },
  { label: 'Small', value: '0.75rem' },
  { label: 'Medium', value: '1rem' },
  { label: 'Large', value: '1.25rem' },
  { label: 'X-Large', value: '1.5rem' },
  { label: 'Huge', value: '2rem' }
];

const sizeBtn = $<HTMLButtonElement>( 'text-size-btn' );
const sizeMenu = $( 'text-size-menu' );

/** Hide the Size dropdown popup. */
function closeSizeMenu (): void {
  sizeMenu.hidden = true;
}

for ( const { label, value } of SIZE_MENU ) {
  const item = document.createElement( 'button' );
  item.className = 'dd-item';
  item.style.paddingLeft = '10px';
  item.textContent = label;
  item.addEventListener( 'click', () => {
    closeSizeMenu();
    send( { type: 'textStyle', prop: 'size', value } );
  } );
  sizeMenu.appendChild( item );
}

sizeBtn.addEventListener( 'mousedown', ( e ) => e.preventDefault() );
sizeBtn.addEventListener( 'click', () => {
  sizeMenu.hidden = !sizeMenu.hidden;
} );

document.addEventListener( 'click', ( e ) => {
  if ( sizeMenu.hidden ) return;
  const target = e.target as Node;
  if ( sizeBtn.contains( target ) || sizeMenu.contains( target ) ) return;
  closeSizeMenu();
} );

// Neither dropdown is a native <select>, so Escape needs to be wired up by hand.
document.addEventListener( 'keydown', ( e ) => {
  if ( e.key !== 'Escape' ) return;
  if ( !textClassMenu.hidden ) closeTextClassMenu();
  if ( !sizeMenu.hidden ) closeSizeMenu();
} );

$( 'btn-apply-class' ).addEventListener( 'click', () => {
  if ( classSelect.value ) send( { type: 'applyClass', className: classSelect.value, op: 'add' } );
} );

$( 'btn-apply-id' ).addEventListener( 'click', () => {
  if ( idSelect.value ) send( { type: 'applyId', id: idSelect.value } );
} );

// A color input always holds a value, so remember whether the user picked one.
const newClassColor = $<HTMLInputElement>( 'new-class-color' );
let newClassColorTouched = false;
newClassColor.addEventListener( 'input', () => { newClassColorTouched = true; } );

// The color/category picker and the target-file/Create row are only useful
// once the user is actually naming a new class, so keep them out of the way
// until then.
const newClassNameInput = $<HTMLInputElement>( 'new-class-name' );
const newClassDetails = $( 'new-class-details' );
const newClassTarget = $( 'new-class-target' );
newClassNameInput.addEventListener( 'input', () => {
  const hasName = newClassNameInput.value.trim().length > 0;
  newClassDetails.hidden = !hasName;
  newClassTarget.hidden = !hasName;
} );

// The group picker's options depend on which file is targeted, so repopulate
// it whenever the target file changes.
classFileSelect.addEventListener( 'change', () => {
  fillGroupPicker( newClassGroupSelect, cssIndex?.fileGroups[ classFileSelect.value ] ?? [] );
} );

$( 'btn-new-class' ).addEventListener( 'click', () => {
  const name = newClassNameInput.value.trim();
  if ( name && classFileSelect.value ) {
    const category = $<HTMLSelectElement>( 'new-class-category' ).value as MenuCategory | '';
    const group = newClassGroupSelect.value;
    send( {
      type: 'newClass',
      name,
      cssFile: classFileSelect.value,
      ...( newClassColorTouched ? { color: newClassColor.value } : {} ),
      ...( category ? { category } : {} ),
      ...( group ? { group } : {} )
    } );
    newClassNameInput.value = '';
    newClassDetails.hidden = true;
    newClassTarget.hidden = true;
    newClassColorTouched = false;
    newClassColor.value = '#000000';
  }
} );

// Same idea for the id target-file/Create row.
const newIdNameInput = $<HTMLInputElement>( 'new-id-name' );
const newIdTarget = $( 'new-id-target' );
newIdNameInput.addEventListener( 'input', () => {
  newIdTarget.hidden = newIdNameInput.value.trim().length === 0;
} );

$( 'btn-new-id' ).addEventListener( 'click', () => {
  const name = newIdNameInput.value.trim();
  if ( name && idFileSelect.value ) {
    send( { type: 'newId', name, cssFile: idFileSelect.value } );
    newIdNameInput.value = '';
    newIdTarget.hidden = true;
  }
} );

for ( const button of document.querySelectorAll<HTMLElement>( '.ins' ) ) {
  button.addEventListener( 'click', () =>
    send( { type: 'insert', tag: ( button.dataset.tag ?? 'p' ) as InsertTag } ) );
}

// Inserting a link needs an href value, so it's an always-visible inline
// row (a / href= / input / Apply) rather than a one-click button.
const insertHrefInput = $<HTMLInputElement>( 'insert-href-input' );

$( 'btn-apply-href' ).addEventListener( 'click', () => {
  const href = insertHrefInput.value.trim();
  if ( href ) {
    send( { type: 'insert', tag: 'a', href } );
  }
} );

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Enable/disable a sidebar section and every control inside it. */
function setSectionEnabled ( section: HTMLElement, enabled: boolean ): void {
  section.classList.toggle( 'disabled', !enabled );
  for ( const control of section.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>( 'button, input, select' ) ) {
    control.disabled = !enabled;
  }
}

/** CSS-selector-style label for a breadcrumb entry, e.g. "span.commonName.introduced" or "div#saccRoster". */
function crumbLabel ( entry: { tagName: string; classList?: string[]; id?: string; } ): string {
  let label = entry.tagName;
  if ( entry.classList?.length ) label += '.' + entry.classList.join( '.' );
  if ( entry.id ) label += '#' + entry.id;
  return label;
}

/**
 * Render everything driven by the current selection: section enablement,
 * B/I/U toggle states, the breadcrumb path, class chips, and the current id.
 */
function renderSelection (): void {
  const state = selectionState;
  noSessionEl.hidden = state !== null;
  controlsEl.hidden = state === null;
  if ( !state ) return;

  idleHintEl.hidden = state.editing;
  setSectionEnabled( textSection, state.editing );
  setSectionEnabled( classSection, state.editing );
  setSectionEnabled( idSection, state.editing );
  setSectionEnabled( insertSection, true );

  breadcrumbEl.hidden = !state.editing || !state.path || state.path.length === 0;
  breadcrumbEl.textContent = '';
  if ( state.editing && state.path ) {
    for ( const [ index, entry ] of state.path.entries() ) {
      if ( index > 0 ) {
        const sep = document.createElement( 'span' );
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        breadcrumbEl.appendChild( sep );
      }
      const isCurrent = index === state.path.length - 1;
      const crumb = document.createElement( 'button' );
      crumb.className = 'crumb' + ( isCurrent ? ' current' : '' );
      crumb.textContent = crumbLabel( entry );
      if ( !isCurrent ) {
        crumb.title = `Select the whole <${ entry.tagName }>`;
        crumb.addEventListener( 'click', () => send( { type: 'selectTarget', wid: entry.wid } ) );
      } else {
        crumb.disabled = true;
      }
      breadcrumbEl.appendChild( crumb );
    }
  }

  $( 'btn-bold' ).classList.toggle( 'active', state.formats.bold );
  $( 'btn-italic' ).classList.toggle( 'active', state.formats.italic );
  $( 'btn-underline' ).classList.toggle( 'active', state.formats.underline );
  for ( const button of document.querySelectorAll<HTMLElement>( '.align' ) ) {
    button.classList.toggle( 'active', button.dataset.align === state.align );
  }

  classChips.textContent = '';
  for ( const className of state.classList ?? [] ) {
    const chip = document.createElement( 'button' );
    chip.type = 'button';
    chip.className = 'chip';
    chip.setAttribute( 'aria-label', `Remove class "${ className }"` );
    chip.title = `Remove class "${ className }"`;
    chip.addEventListener( 'click', () => send( { type: 'applyClass', className, op: 'remove' } ) );
    const label = document.createElement( 'span' );
    label.className = 'chip-text';
    label.textContent = className;
    chip.appendChild( label );
    const del = document.createElement( 'span' );
    del.className = 'chip-delete';
    del.textContent = '\u{1d431}';
    del.setAttribute( 'aria-hidden', 'true' );
    chip.appendChild( del );
    classChips.appendChild( chip );
  }

  currentIdEl.textContent = '';
  if ( state.id ) {
    const chip = document.createElement( 'span' );
    chip.className = 'chip chip-readonly';
    const label = document.createElement( 'span' );
    label.className = 'chip-text';
    label.textContent = state.id;
    chip.appendChild( label );
    currentIdEl.appendChild( chip );
  }
}

/**
 * Fill a class/id dropdown with entries grouped by defining CSS file, one
 * `<optgroup>` per file. Group order follows `fileOrder` explicitly (seeded
 * into the bucket map up front) rather than incidental first-appearance while
 * scanning the (name-sorted) `entries` array, so callers fully control
 * sequencing — e.g. directly-linked files first, imported files after.
 * `labelFor` computes each optgroup's header text (e.g. appends " (imported)")
 * without altering the underlying `file` value used for grouping.
 */
function fillSelect (
  select: HTMLSelectElement,
  entries: { name: string; file: string; }[],
  placeholder: string,
  fileOrder: string[],
  labelFor: ( file: string ) => string
): void {
  const previous = select.value;
  select.textContent = '';
  const head = document.createElement( 'option' );
  head.value = '';
  head.textContent = placeholder;
  head.hidden = true;
  select.appendChild( head );

  const byFile = new Map<string, { name: string; file: string; }[]>();
  for ( const file of fileOrder ) {
    byFile.set( file, [] );
  }
  for ( const entry of entries ) {
    const group = byFile.get( entry.file );
    if ( group ) {
      group.push( entry );
    } else {
      // Defensive: a file outside fileOrder still gets shown, just last.
      byFile.set( entry.file, [ entry ] );
    }
  }
  for ( const [ file, group ] of byFile ) {
    if ( group.length === 0 ) continue;
    const optgroup = document.createElement( 'optgroup' );
    optgroup.label = labelFor( file );
    for ( const entry of group ) {
      const option = document.createElement( 'option' );
      option.value = entry.name;
      option.textContent = entry.name;
      optgroup.appendChild( option );
    }
    select.appendChild( optgroup );
  }
  select.value = previous;
}

/**
 * Fill #class-select grouped by freeform "wysiwyg" group (classGroups) —
 * NOT by defining file (unlike fillSelect, still used unchanged for
 * #id-select). Ungrouped classes are flat <option>s at the very top (no
 * synthetic "none" optgroup), alphabetical; every distinct group gets its
 * own flat <optgroup> labeled with the literal (possibly dotted) group
 * string, groups ordered alphabetically, but each group's own members
 * ordered by where they appear in the CSS (classGroupOrder), not by name.
 */
function fillClassSelectByGroup (
  select: HTMLSelectElement,
  entries: { name: string; file: string; }[],
  classGroups: Record<string, string>,
  classGroupOrder: Record<string, number>
): void {
  const previous = select.value;
  select.textContent = '';
  const head = document.createElement( 'option' );
  head.value = '';
  head.textContent = 'choose class';
  head.hidden = true;
  select.appendChild( head );

  const byGroup = new Map<string, { name: string; }[]>();
  for ( const entry of entries ) {
    const group = classGroups[ entry.name ];
    if ( !group ) {
      const option = document.createElement( 'option' );
      option.value = entry.name;
      option.textContent = entry.name;
      select.appendChild( option );
      continue;
    }
    const bucket = byGroup.get( group );
    if ( bucket ) bucket.push( entry ); else byGroup.set( group, [ entry ] );
  }
  for ( const groupName of [ ...byGroup.keys() ].sort() ) {
    const optgroup = document.createElement( 'optgroup' );
    optgroup.label = groupName;
    const members = byGroup.get( groupName )!;
    members.sort( ( a, b ) => classGroupOrder[ a.name ] - classGroupOrder[ b.name ] );
    for ( const entry of members ) {
      const option = document.createElement( 'option' );
      option.value = entry.name;
      option.textContent = entry.name;
      optgroup.appendChild( option );
    }
    select.appendChild( optgroup );
  }
  select.value = previous;
}

/** Fill the per-file group-picker (in the "new class" form) with whatever
 *  distinct groups cssIndex.fileGroups discovered in the currently-selected
 *  target file — a flat list of literal group-name strings, already sorted. */
function fillGroupPicker ( select: HTMLSelectElement, groupNames: string[] ): void {
  const previous = select.value;
  select.textContent = '';
  const head = document.createElement( 'option' );
  head.value = '';
  head.textContent = '(no group)';
  head.hidden = true;
  select.appendChild( head );
  for ( const name of groupNames ) {
    const option = document.createElement( 'option' );
    option.value = name;
    option.textContent = name;
    select.appendChild( option );
  }
  select.value = groupNames.includes( previous ) ? previous : '';
}

/** Fill a target-file dropdown with the linked stylesheets. */
function fillFileSelect ( select: HTMLSelectElement, files: string[] ): void {
  const previous = select.value;
  select.textContent = '';
  if ( files.length === 0 ) {
    const option = document.createElement( 'option' );
    option.value = '';
    option.textContent = '(no linked css)';
    select.appendChild( option );
    return;
  }
  for ( const file of files ) {
    const option = document.createElement( 'option' );
    option.value = file;
    option.textContent = file;
    select.appendChild( option );
  }
  select.value = files.includes( previous ) ? previous : files[ 0 ];
}

/** Render everything driven by the CSS index: dropdowns, file lists, color menu. */
function renderCssIndex (): void {
  const files = cssIndex?.files ?? [];
  const importedFiles = cssIndex?.importedFiles ?? [];
  const importedSet = new Set( importedFiles );
  const labelFor = ( file: string ) => importedSet.has( file ) ? `${ file } (imported)` : file;
  const fileOrder = [ ...files, ...importedFiles ];

  fillClassSelectByGroup( classSelect, cssIndex?.classes ?? [], cssIndex?.classGroups ?? {}, cssIndex?.classGroupOrder ?? {} );
  fillSelect( idSelect, cssIndex?.ids ?? [], 'choose id', fileOrder, labelFor );
  // New-rule target dropdowns: directly-linked files only, never imports.
  fillFileSelect( classFileSelect, files );
  fillFileSelect( idFileSelect, files );
  fillGroupPicker( newClassGroupSelect, cssIndex?.fileGroups[ classFileSelect.value ] ?? [] );
  rebuildTextClassMenu();
}

window.addEventListener( 'message', ( event: MessageEvent<ExtToSidebar> ) => {
  const message = event.data;
  if ( message.type === 'selectionState' ) {
    selectionState = message.state;
    renderSelection();
  } else if ( message.type === 'cssIndex' ) {
    cssIndex = message.index;
    renderCssIndex();
  }
} );

renderSelection();
renderCssIndex();

// Handshake: the extension buffers state messages until the listener above exists.
send( { type: 'ready' } );
