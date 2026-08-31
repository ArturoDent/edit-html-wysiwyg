// Message protocol shared between the extension host and the two webviews.
// Types only — this module must have no runtime footprint so the webview
// build can elide it entirely.

// ---------------------------------------------------------------------------
// Mutations: the panel webview is the single producer of source mutations.
// ---------------------------------------------------------------------------

export type Mutation =
  | {
    kind: 'innerHTML'; wid: number; html: string;
    /** Offset within `html`, right after a placeholder href value that still
     *  needs to be filled in — the extension moves the source cursor there
     *  and shows a reminder. Absent when no reminder is needed. */
    hrefReminderOffset?: number;
  }
  | { kind: 'setAttribute'; wid: number; name: string; value: string; }
  | { kind: 'removeAttribute'; wid: number; name: string; }
  | { kind: 'removeElement'; wid: number; }
  | { kind: 'unwrapElement'; wid: number; }
  | {
    kind: 'insertElement';
    anchor:
    | { siblingWid: number; position: 'before' | 'after'; }
    | { parentWid: number; position: 'prepend' | 'append'; };
    html: string;
    /** Offset within `html`, right after a placeholder href value that still
     *  needs to be filled in — the extension moves the source cursor there
     *  and shows a reminder. Absent when no reminder is needed. */
    hrefReminderOffset?: number;
  };

export interface SelectionState {
  editing: boolean;
  wid?: number;
  tagName?: string;
  formats: { bold: boolean; italic: boolean; underline: boolean; };
  /** Current effective text-align, normalized to one of the toolbar's three buttons; absent if none match (e.g. justify). */
  align?: 'left' | 'center' | 'right';
  classList?: string[];
  id?: string;
  collapsed?: boolean;
  /** Ancestor chain of the selected element, outermost first, ending with the element itself. */
  path?: { wid: number; tagName: string; classList?: string[]; id?: string; }[];
  /** True when the current editing session already differs from the saved source. */
  pending?: boolean;
}

// ---------------------------------------------------------------------------
// Panel webview -> extension
// ---------------------------------------------------------------------------

export type PanelToExt =
  | { type: 'ready'; }
  | { type: 'mutations'; mapVersion: number; mutations: Mutation[]; }
  | { type: 'selection'; state: SelectionState; }
  /**
   * A plain click in the preview landed on nothing worth editing - either
   * outside the current editing target, or with no target at all (e.g. a
   * prior `commitNow` from a source-side click already cleared it). Distinct
   * from the idle `{ type: 'selection', state: { editing: false, ... } }`
   * message, which is also posted from unrelated edit-cleanup paths that
   * must not also collapse the source editor's selection - this message
   * always means the user deliberately clicked away with nothing selected.
   */
  | { type: 'deselect'; }
  | {
    type: 'reveal';
    wid: number;
    /** Character offset of the click position within the element's rendered text, if known. */
    textOffset?: number;
    /** Select the element's entire inner content in the source editor, instead of a collapsed cursor. */
    selectContent?: boolean;
    /** Click's vertical position within the preview's viewport (0 = top, 1 = bottom), for matching scroll position in the source editor. */
    viewportFraction?: number;
  }
  /** Ack for a `commitNow` request, sent whether or not it produced a mutation - lets
   *  the extension know it's safe to save. Always posted after any `mutations` message
   *  from the same commit, since `endEdit()` calls `postMutations()` first. */
  | { type: 'committed'; };

// ---------------------------------------------------------------------------
// Extension -> panel webview
// ---------------------------------------------------------------------------

export type InsertTag = 'p' | 'div' | 'span' | 'ul' | 'li' | 'table' | 'a';

export type ExtToPanel =
  | { type: 'exec'; command: 'bold' | 'italic' | 'underline'; }
  | { type: 'selectTarget'; wid: number; }
  | { type: 'deleteElement'; }
  | { type: 'applyClass'; className: string; op: 'add' | 'remove'; }
  | { type: 'applyId'; id: string; }
  | { type: 'wrapClass'; className: string; }
  | { type: 'textStyle'; prop: 'color' | 'align' | 'size'; value: string; }
  | { type: 'insert'; tag: InsertTag; href?: string; }
  | { type: 'refreshCss'; }
  /** viewportFraction (0 = top, 1 = bottom): where the target should land in the preview's viewport, matching its position in the source editor. Absent falls back to a fixed near-top offset. */
  | { type: 'scrollTo'; wid: number; viewportFraction?: number; }
  | { type: 'commitNow'; };

// ---------------------------------------------------------------------------
// Sidebar webview -> extension (routed to the active session)
// ---------------------------------------------------------------------------

export type SidebarToExt =
  | { type: 'ready'; }
  | { type: 'action'; action: 'bold' | 'italic' | 'underline' | 'delete'; }
  | { type: 'selectTarget'; wid: number; }
  | { type: 'applyClass'; className: string; op: 'add' | 'remove'; }
  | { type: 'applyId'; id: string; }
  | { type: 'wrapClass'; className: string; }
  | { type: 'newClass'; name: string; cssFile: string; color?: string; category?: MenuCategory; group?: ClassGroup; }
  | { type: 'newId'; name: string; cssFile: string; }
  | { type: 'insert'; tag: InsertTag; href?: string; }
  | { type: 'textStyle'; prop: 'color' | 'align' | 'size'; value: string; };

// ---------------------------------------------------------------------------
// Extension -> sidebar webview
// ---------------------------------------------------------------------------

/** Where a color class appears in the Text color dropdown ('top' = the top level). */
export type MenuCategory = 'top' | 'status' | 'ranks' | 'proposals' | 'other';

/**
 * A freeform "wysiwyg: <name>" group label from a standalone comment
 * preceding a run of top-level rules (see assignActiveGroups() in
 * cssIndex.ts) — unlike MenuCategory this is not a closed enum: any text is
 * valid (dots, spaces, whatever — e.g. "ranks.commonName" or "indentation
 * levels"), taken literally; "none" (case-insensitive) is reserved to mean
 * "no group" and never appears as a value here. Alias only, for readability
 * at call sites.
 */
export type ClassGroup = string;

export interface CssIndexData {
  classes: { name: string; file: string; }[];
  ids: { name: string; file: string; }[];
  files: string[];
  /**
   * Hrefs (baseDir-relative, forward-slash) of stylesheets reached only via an
   * `@import` inside a linked (or transitively imported) stylesheet — never
   * directly `<link>`ed. In first-discovered order; disjoint from `files`. A
   * read-only source of classes/ids for the choose-class/choose-id dropdowns;
   * must not be offered as a new-rule target file.
   */
  importedFiles: string[];
  /**
   * CSS `color` value per class-only selector, keyed by the class names joined
   * with a space in source order (e.g. "info", "commonName vagrant").
   */
  classColors: Record<string, string>;
  // Dropdown category per single class name, from "wysiwyg: <category>"
  // marker comments inside the class's rule block.
  menuPlacements: Record<string, MenuCategory>;
  /**
   * Freeform group per single class name, from standalone "wysiwyg: <name>"
   * marker comments preceding a run of top-level rules — separate from
   * menuPlacements (different comment position, freeform names). Merged
   * across files the same way as classColors/menuPlacements (later file
   * wins). Absent for classes with no active group.
   */
  classGroups: Record<string, ClassGroup>;
  /**
   * Source offset of the rule that produced each class's classGroups entry
   * — lets the "choose class" dropdown list a group's members in CSS order
   * instead of alphabetically. Merged the same way as classGroups (the same
   * per-file pass produces both, so they always agree on which file won).
   */
  classGroupOrder: Record<string, number>;
  /**
   * Distinct group names discovered in each stylesheet, keyed by href (both
   * `files` and `importedFiles` entries), alphabetically sorted. NOT merged
   * across files (a group's block is literal text position within one
   * file) — drives the per-file group-picker in the "new class" form.
   */
  fileGroups: Record<string, ClassGroup[]>;
  /**
   * Group key per id name, from literal co-membership in one rule's
   * selector list (e.g. "#thisPart, #nextPart { ... }") — a different
   * grouping source than classGroups (no marker comment involved). Merged
   * across files the same way as classGroups. Absent for ids declared in a
   * single-selector rule.
   */
  idGroups: Record<string, string>;
  /**
   * Source offset of each id's own selector within its list — lets a
   * consumer list an id group in the order the ids were written, the same
   * role classGroupOrder plays for classGroups.
   */
  idGroupOrder: Record<string, number>;
  /**
   * Required ancestor class per group name, e.g. "indentation levels" ->
   * "familySpeciesList" — set only when every rule tagging that group
   * shares the exact same single leading ancestor class. Absent for groups
   * whose rules are flat (no combinator) or disagree.
   */
  groupAncestorClass: Record<string, ClassGroup>;
}

export type ExtToSidebar =
  | { type: 'selectionState'; state: SelectionState | null; }
  | { type: 'cssIndex'; index: CssIndexData | null; };
