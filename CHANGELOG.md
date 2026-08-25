# Change Log

## [Unreleased]

- Rewrote the sync engine: edits are now applied as minimal, targeted
  `WorkspaceEdit` ranges computed from parse5 source locations. Untouched
  source (formatting, comments, doctype, stylesheet links) stays
  byte-identical — the previous whole-document DOM serialization is gone.
- Preview renders relative CSS *and images* via an injected `<base>` tag;
  linked CSS files are watched and the preview live-reloads on change.
- Multiple previews can be open at once (one session per HTML file) without
  cross-wiring; the sidebar always targets the active preview.
- Sidebar: class/id dropdowns populated from the linked CSS files, chips for
  the selected element's classes, and "create new class/id" which appends an
  empty rule to a chosen CSS file.
- Text tools: bold/italic/underline on partial selections, text color,
  alignment, font size, delete element, and insertion of `p`, `div`, `span`,
  `ul`, and `table` elements.
- Both webviews now use a strict Content-Security-Policy with nonced external
  scripts (no inline handlers). Page scripts do not run in the preview.
