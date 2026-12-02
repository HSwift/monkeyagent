---
name: extract-page-data
description: Extract, sample or save structured records from the inspected page, pagination or captured responses. Use for data tasks rather than UI modification.
---

# Extract page data

Keep the user's requested fields, record count and page/filter scope as the completion criteria. Extra enrichment, formats and detail-page requests are optional work, not implied requirements.

Inspect one representative row/card and the pagination or filter controls. A focused DOM query can inspect structure and obtain requested fields together; a full AX preview is not required for extraction. For API-backed tables, inspect an actual captured response through the existing networks API before deciding how to collect records. Read [/docs/networks-api.md](/docs/networks-api.md) only when using that path.

For pagination, navigate to an observed link with `browser.navigate(absoluteUrl)`. If UI interaction is needed, `bu.click(id)` requires a **numeric** ID from bu.state or wait_for_element, not a CSS selector. Wait timeouts are seconds; the outer repl timeout is milliseconds. Use the documented navigation/readiness contract rather than guessing parameters from another browser library.

Collect records in batches and retain reusable data in `state`. Inspect counts and a small sample rather than repeatedly returning or fetching the full dataset. For example, after determining the real selectors:

```js
state.rows = await browser.evaluate('Array.from(document.querySelectorAll(".record"), el => ({name:el.textContent.trim()}))');
await fs.write('/workspace/records.json', JSON.stringify(state.rows));
return {count:state.rows.length, sample:state.rows.slice(0,2)};
```

Use `JSON.parse(await fs.read_file(path))` for a complete saved JSON file within the documented size budget. Existing files must be read before replacement; named file tools and REPL file calls share revision observations. See [/docs/file-tools.md](/docs/file-tools.md) for full-file/range limits and large artifacts; do not silently parse a truncated prefix.

Check requested counts, unique identities, fields/types and ordering; check category quotas or sampling rules when requested. JSON object key order is not a data requirement unless the user explicitly says so. Avoid rewriting correct records merely to reorder their keys. A targeted saved-data check is enough once the collection itself has been validated.

Stop when the requested output and checks pass. Data-file verification does not require userscript installation or `scripts.verify`.

If a result shape or cross-call variable is unclear, read the short shared contract at [/docs/repl-api.md](/docs/repl-api.md), rather than probing guessed filesystem methods or repeated writes.
