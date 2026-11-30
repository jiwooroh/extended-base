# Extended Base 1.7.0

Sorting is consistent across all four views, and rendered text picks
up your own theme and CSS snippets instead of looking generic.

## 🐛 Fixed

- **Table's own sort no longer fights the native Sort toolbar.**
  Clicking a column header used to toggle a separate, competing sort
  that — once engaged — permanently overrode whatever order Bases'
  own Sort menu produced, with nothing showing the two were out of
  sync. Sorting is now the native Sort toolbar's job alone, the same
  way list/board/feed already worked; a header click no longer sorts
  (drag-to-reorder columns still does).
- **Rendered text now carries Obsidian's own `markdown-rendered`
  class.** Property values in the page panel, and cell values in
  table/list/board, were missing the standard class a theme or CSS
  snippet scopes its rules to — so a custom highlight color, a
  callout style, or anything beyond bare markdown never applied there,
  even though the content itself rendered. The page panel's property
  values are also now rendered as real markdown instead of plain text.

## Upgrading

Drop-in — no config or `.base` file changes needed. If you were
relying on the table's own column-click sort, switch to Bases' native
Sort toolbar instead; it now drives sorting everywhere.

See the [full changelog](README.md#changelog) for the complete history.
