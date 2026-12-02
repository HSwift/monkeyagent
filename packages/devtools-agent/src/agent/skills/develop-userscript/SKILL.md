---
name: develop-userscript
description: Create, change or debug a Violentmonkey userscript for the inspected page. Distinguish source-only delivery from installation and runtime verification.
---

# Develop a userscript

Determine the delivery scope from the user's request: source only, installation, or debugging an installed script. Do the checks appropriate to that scope; do not add installation work to a source-only request.

Before writing selectors, inspect the real target with `inspect_element(selector)` and any missing relevant parent/sibling relationships. Check nearby content that must be preserved. Inspect further only when an unresolved structural question affects the implementation; avoid browsing destination sites merely because the desired link points there.

Read existing source before editing. Use named Read/Write/Edit, or the shared REPL file methods documented in [/docs/file-tools.md](/docs/file-tools.md); revisions are tracked automatically. Implement the requested behavior with valid userscript metadata. Choose dynamic mounting only when the page lifecycle needs it, and preserve the original surrounding content and ordering.

For source checks, `const source = await fs.read_file('/workspace/main.user.js')` returns a text string. It takes a path string, not `{path:...}`, and has no `.content` or `.text` wrapper. Use the documented signature rather than transferring the named Read tool's argument shape to REPL methods.

For source-only delivery, save the requested file and perform relevant source/structure checks. Report that runtime behavior has not been tested if it has not. Do not apply, reload or evaluate the script into the page when the requested scope excludes execution.

For installation or runtime debugging, read [/docs/script-api.md](/docs/script-api.md) when its contracts are needed. Use `scripts.apply(path)`, then reload to exercise actual Monkey injection. `scripts.verify(path,booleanExpression)` records a boolean check for a current installed userscript; inspect `.passed`. Direct eval does not prove installation. If injection fails independently of the generated source, report that limitation rather than repeatedly rewriting working UI code.

Verify the requested interaction and preserved nearby content. Finish after relevant checks pass; a later passing check does not erase an earlier unresolved failure. Keep the completion report limited to what was written, installed and actually checked.

The shared REPL return types and variable lifetime are documented in [/docs/repl-api.md](/docs/repl-api.md). Read that short reference when needed rather than guessing wrappers, parameters or persistence.
