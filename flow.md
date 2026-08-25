# Flow of Actions

How an edit travels through the extension, for the three main entry points.
File references: `src/webview/bridge.ts` (preview script),
`src/webview/sidebar.ts` (sidebar script), `src/sidebar/sidebarProvider.ts`
(sidebar host), `src/session/sessionManager.ts` (routing),
`src/session/editorSession.ts` (per-document session),
`src/session/sourceActions.ts` (source-mode edit logic),
`src/sync/sourceMap.ts` / `src/sync/instrument.ts` / `src/sync/mutations.ts`
(the sync engine), `src/css/cssIndex.ts` / `src/css/cssEdits.ts` (CSS side).

## Background: how the preview stays in sync with the source

Every render starts from the raw HTML source text:

1. `EditorSession.load()` calls `buildSourceMap()` (`sourceMap.ts`), which
   parses the source with parse5 and gives every element with a real start
   tag a **wid** (a synthetic id) plus its exact source offsets: element
   range, inner-content range, and per-attribute ranges.
2. `instrument()` (`instrument.ts`) splices `data-wid="N"` attributes, the
   CSP meta tag, a `<base>` (so relative CSS/images resolve), the bridge
   stylesheet, and the bridge script into the raw text — the source is never
   regenerated from a parse tree, so the preview shows exactly what you
   wrote.
3. Edits flow back as **mutations** (`innerHTML` / `setAttribute` /
   `removeAttribute` / `removeElement` / `unwrapElement` / `insertElement`),
   each translated by `mutations.ts` into a minimal text edit at the wid's
   recorded offsets and applied as one atomic `WorkspaceEdit`.
4. Any document change (ours or an external edit) triggers a debounced
   **reload**: rebuild the map, re-instrument, reset the webview HTML. Scroll
   position survives via webview state. This "reload on commit" keeps the
   map, the DOM, and the source consistent by construction — undo/redo just
   works.

The sidebar targets whichever selection you touched last (`targetMode` on the
session): `'preview'` after selecting/double-clicking in the preview,
`'source'` after clicking or selecting in the source editor.

## Flow 1: selecting text in the preview

1. You drag-select text (or double-click an element, or Alt+click an exact
   element) in the preview. The bridge's `mouseup`/`dblclick`/`click`
   handlers find the containing `[data-wid]` element and call
   `switchTarget()` → `beginEdit()`: the element becomes `contentEditable`,
   gets the dashed outline, and its content + tracked attributes
   (`class`/`id`/`style`) are snapshotted for change detection.
2. `reportSelection()` posts a `selection` message (formats, class list, id,
   ancestor path). `EditorSession` sets `targetMode = 'preview'` and forwards
   the state to the sidebar, which enables its controls and shows the
   breadcrumb.
3. Sidebar actions (Bold, Text color pick, Apply class, align, …) go sidebar
   → `SessionManager.handleSidebarMessage()` → posted to the **panel**. The
   bridge applies them to the live DOM: `execCommand` for B/I/U and colored
   selections, span-wrapping via `Range.extractContents` for class
   applications with a selection, direct attribute/style changes for
   element-level ops. Nothing touches the source yet.
4. You click elsewhere in the preview (or switch targets). `endEdit(true)`
   diffs the snapshot against the current DOM and posts the resulting
   mutation batch (attribute changes + one `innerHTML` if content changed),
   stamped with the current map version.
5. `EditorSession.applyMutations()` verifies the map is current, converts the
   batch to minimal ranges via `mutationsToEdits()`, and applies one
   `WorkspaceEdit`. The document change triggers the debounced reload; the
   preview re-renders from the real source.

Delete and Insert short-circuit: the bridge posts `removeElement` /
`insertElement` mutations immediately (batched with any pending edits) since
the session ends anyway.

## Flow 2: starting from a text selection in the source code

1. You click or select in the HTML source editor. The session's
   `onDidChangeTextEditorSelection` listener (user-driven kinds only —
   programmatic reveals are ignored, which prevents feedback loops) sets
   `targetMode = 'source'` and posts `commitNow` to the panel so any pending
   preview edits are committed first, not lost.
2. After a 100 ms debounce, `scheduleSelectionSync()` does two things:
   scrolls the preview to the element under the cursor (cursor follow), and
   calls `emitSourceSelectionState()`, which derives a `SelectionState`
   entirely from the parse map — innermost element at the cursor
   (`innermostRecordAt`), its classes/id from recorded attribute values,
   B/I/U state from wrapper ancestors (`b`/`strong`, `i`/`em`, `u`), and the
   breadcrumb from containment. The sidebar renders it exactly as in preview
   mode.
3. A sidebar action now routes `SessionManager` →
   `EditorSession.applySourceAction()` (because `targetMode === 'source'`),
   which reads the live editor selection and delegates to the pure functions
   in `sourceActions.ts`:

   - **B/I/U** → `toggleFormat()`: unwrap the existing wrapper if the
     selection is inside one, else validate the selection (single element,
     not cutting through a tag) and wrap it. The wrap is emitted as a
     **single replace edit** (`open + selected text + close`) — two separate
     inserts would end with an opening tag's `>` and trip VS Code's
     `html.autoClosingTags` into injecting a spurious closing tag. Belt and
     braces: the extension also overrides that setting's default to `false`
     (`configurationDefaults` in package.json), and a **wrap guard**
     (`EditorSession.armWrapGuard`) watches the document for ~600 ms after
     each wrap and deletes any closing tag that something still injects
     right after the opening tag.
   - **Class/Text-color pick with a selection** → `wrapWithSpan()` (same
     single-replace rule).
   - **Caret-only class/id/align/size/color** → `classMutation()` /
     `styleMutation()` on the innermost element (attribute merges producing
     `setAttribute` mutations). Removing the last class from an otherwise
     attribute-less `<span>` unwraps it entirely.
   - **Delete / Insert** → `removeElement` / `insertElement` mutations, with
     the same li-goes-into-a-list rule as the preview.

4. Results are applied through the same pipeline as preview commits
   (mutations via `applyMutations`, raw wrap edits via `applyOffsetEdits`),
   guarded by the document-version check so a stale map is never used. The
   document change reloads the preview, which shows the edit.

Invalid selections (spanning two elements, or cutting through a tag like an
`href="…"`) are refused with a status-bar message and no edit.

## Flow 3: creating a class

1. In the sidebar's Classes section you type a name, optionally pick a color
   (the swatch counts only if you actually touch it), a Text-color-menu
   category (`top` / `status` / `levels` / `proposals` / `other`), and a
   freeform **group** — a second, independent dropdown populated from
   whichever groups `cssIndex.fileGroups` discovered in the currently-chosen
   target CSS file (empty/hidden-placeholder-only if that file has none) —
   choose a target CSS file, and press Create. `sidebar.ts` sends a
   `newClass` message.
2. `SessionManager.createCssRule()` validates the identifier and uniqueness
   against the CSS index, then builds the rule body. If a group was picked,
   it calls `insertRuleIntoGroup()` (`cssEdits.ts`), which locates the end of
   that group's existing block (via `findGroupInsertionOffset()`, reusing
   the same `assignActiveGroups()` scan described below) and inserts the new
   rule right after its last rule; otherwise (no group picked, or the group
   can't be found) it falls back to `appendRule()`, appending to the end of
   the file — either way via `WorkspaceEdit` (undo-able), and **saves the
   file** — the preview loads CSS from disk, so the new styling shows
   immediately:

   ```css
   .rare {
     color: teal; /* wysiwyg: status */
   }
   ```

3. The save fires the CSS file watcher: the panel cache-busts its `<link>`
   tags (`refreshCss`), and `refreshCssIndex()` re-parses the stylesheets.
   `extractCssInfo()` (`cssIndex.ts`) collects class/id names, the `color`
   value of every class-only rule, the `wysiwyg: <category>` marker comments
   (`menuPlacements`), and — via the separate `assignActiveGroups()` scan —
   the freeform `wysiwyg: <name>` group markers (`classGroups`/
   `groupNames`). (The index also reads unsaved editor buffers, so
   hand-typed CSS updates the dropdowns while you type.)
4. The fresh `CssIndexData` is pushed to the sidebar: the class appears in
   the "choose class" dropdown (grouped by `classGroups` — see below), and —
   if it has a color or Text-color-menu category — in the Text color menu,
   placed by its marker (uncategorized color classes land in the automatic
   **other** group), rendered in its actual color.
5. Finally the manager applies the new class to the current selection through
   whichever mode is active: posted to the panel in preview mode, or via
   `applySourceAction()` in source mode — i.e. Flow 1 step 3 or Flow 2
   step 3.

**Freeform "wysiwyg" groups (separate from the Text-color-menu marker).** A
standalone `/* wysiwyg: <name> */` comment placed *before* a rule (not
inside any rule's own `{ }`) starts a freeform group that applies to every
following top-level rule until a blank line, a new marker, or end of file
(`assignActiveGroups()` in `cssIndex.ts`). `<name>` is any text, not a fixed
enum — dots (`ranks.commonName`) or spaces (`indentation levels`) are just
part of the literal string; `wysiwyg: none` explicitly clears it. This is
unrelated to the single-rule `/* wysiwyg: <category> */` marker used by
`menuPlacements`/the Text color menu — the two comment positions never
overlap, so both conventions coexist in the same file (see
`demo/css/styles.css` for real examples of each). Only a selector's
*subject* (its rightmost compound segment, e.g. `level-0` in
`.familySpeciesList>ul>li.level-0`) is tagged, and only when that segment
has exactly one class — an ancestor/context class earlier in a combinator
chain is never tagged by that rule, and a compound multi-class segment
(`.commonName.introduced`) is never tagged at all, so it can't override a
class's own standalone tag defined elsewhere. Discovered groups drive
`#class-select` (grouped into alphabetically-ordered `<optgroup>`s by
`classGroups`, literal dotted/spaced names as labels, ungrouped classes as
plain options at the top — `#id-select` is unaffected, still grouped by
file) and the new-class form's group-picker (`fileGroups`, per target
file); `insertRuleIntoGroup()` locates the end of an existing group's block
by reusing the same `assignActiveGroups()` pass against the target file's
current text.

**`@import` inside linked stylesheets.** If a linked stylesheet itself starts
with `@import url("...")` (or `@import "...";`), `buildCssIndex()`
(`cssIndex.ts`) follows the chain — resolving each specifier against the
*importing file's own directory*, not the HTML document's — to any depth,
with a visited-set guarding against cycles and against re-processing a file
that's also directly `<link>`ed. Classes/ids discovered this way appear in
the "choose id" dropdown under their own `<optgroup>`, grouped after all
directly-linked files' groups and labeled `"<href> (imported)"` ("choose
class" no longer groups by file at all — see above — so that label doesn't
apply there); they are a read-only source for those dropdowns and are never
offered as a target file for creating a new rule (`fillFileSelect` only ever
sees `cssIndex.files`, the directly-linked list). `color`/`wysiwyg:` markers
inside imported files feed the Text-color menu and the freeform group system
exactly the same way, since it's the same `extractCssInfo()` call per file.
`EditorSession` watches imported files on disk too (a second watcher pool,
separate from the one behind `linkedCssFiles()`) so editing them
live-refreshes the preview and sidebar, and widens the webview's
`localResourceRoots` to cover their directories as well.
