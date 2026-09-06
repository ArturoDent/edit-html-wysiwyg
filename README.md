# Edit HTML WYSIWYG

Edit an HTML file through its rendered preview. Changes made in the preview are
written back to the HTML source.

## Usage

1. Run **Edit Html: Open Preview** from the command palette.
   - If an `.html`/`.htm` file is already open and active, its preview opens
     directly.
   - Otherwise, pick one or more `.htm`/`.html` files from the project — no
     need to open them as source first; each selection opens its own preview.
2. Alt/option+ click or double-click an element in the preview to edit it. Type directly, or use the
   **HTML Modifier** sidebar for formatting.  
  
   ![Selected element with the unsaved-edit dot inside its selection box](images/edit-mode-select-dot.png)
  
3. Click anywhere else in the preview to commit the edit to the source file —
   or press Ctrl+S (Cmd+S on macOS) while the preview is focused to save
   immediately, even before clicking away from the element you're editing.

## Features

- **Test follows cursor** - click in the source and the preview will scroll to reveal that position or vice versa.
- **Direct text editing** — alt+click or double-click any block element and type.
- **Partial-selection formatting** — select part of a sentence and apply
  bold/italic/underline; only that element's markup changes in the source.
- **Active-format indicator** — the **B**/**I**/**U** buttons (and other
  toggle buttons, like alignment) appear grayed when that formatting is already active at the cursor or selection.
- **Text styling** — color, alignment, and font size from the sidebar.
- **CSS-aware classes and ids** — the sidebar parses every linked stylesheet
  and offers its classes and ids in dropdowns. Applying one produces a minimal
  `class="..."`/`id="..."` edit.
- **New classes and ids** — create a name in the sidebar and an empty rule is
  appended to the linked CSS file of your choice, ready to fill in.
- **Element insertion** — add `p`, `div`, `span`, `ul`, or `table` after the
  selected element (or at the end of the page), indented to match.
- **Delete element** — removes the element and its line cleanly.
- **Delete existing class** — removes the class from its element.
- **Live reload** — the preview updates as  edits are made to the HTML source *and* to any
  linked CSS file.
- **Edit the preview with or without the source tabm open** — close the source editor and the
  preview stays open and fully editable; edits still land in the real file.
  The reverse works too: type directly in the source with the preview open
  and it live-updates, exactly as if you'd edited it in the preview.
- **Open a preview without opening the source first** — run **Edit Html: Open
  Preview** with no HTML file active and pick one or more `.htm`/`.html`
  files from the project; each selection opens its own preview panel.
- **Unsaved-changes indicator** — the preview's tab shows a dot the moment an
  edit differs from the saved source, even while you're still mid-edit (the
  element still selected).

  ![Preview tab showing the unsaved-changes dot](images/unsaved-tab-dot.png)

- **Cycle through nested elements** — Alt/Option + click will progressively move up the nested element chain and loop back to the most deeply nested element.
- **Delete current class** — A pill button will appear for all classes on the current element, which can be removed by clicking.

  ![Removable class pill button in the sidebar](images/delete-class-pill.png)

## How it works

The extension parses the source with the `parse5` package, tags
each element in the *rendered copy only* with a synthetic id, and lets the
preview report targeted mutations ("this element's content is now X"). Each
mutation is applied as a `WorkspaceEdit` covering only the affected range, so
the rest of the file is never rewritten. Every committed edit reloads the
preview from the real source, which also makes undo/redo and external edits
consistent by construction.

## Notes and limitations

- The extension changes the default of `html.autoClosingTags` to `false`,
  because that feature injects spurious closing tags into the extension's
  programmatic wrap edits. Set it to `true` in your settings to opt back in —
  the extension detects and repairs any interference either way.
- In HTML files, the extension also changes the default of
  `editor.multiCursorModifier` to `ctrlCmd`, since Alt+click is used
  throughout this extension (cycling through nested elements, the
  breadcrumb) to move the cursor, not add one — VS Code's out-of-the-box
  default binds that to Alt instead. Ctrl+click (Cmd+click on macOS) becomes
  the add-a-cursor gesture in HTML files as a result. This only applies to
  HTML files and only if you haven't set `editor.multiCursorModifier`
  yourself; set it explicitly (globally or under a `[html]` block in your
  settings) to override.
- The preview does not run the page's own `<script>` tags; it renders the
  static HTML + CSS.
- Markup *inside* an edited element is normalized by the browser; everything
  outside it is untouched:
  - **Entities**: a literal character you typed might come back as its entity form (or vice versa), e.g. `&amp;` vs `&`.
  - **Quote style**: attribute quoting can flip, e.g. `class='foo'` becoming `class="foo"`.
- Editing an empty file inserts a minimal HTML scaffold first.
- A `demo/` folder with sample pages and stylesheets is included for trying
  the features.
