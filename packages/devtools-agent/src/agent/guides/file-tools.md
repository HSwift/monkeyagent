# File tool contract

The interface uses Read/Write/Edit/Glob/Grep plus REPL fs. Files are virtual, not the OS filesystem; there is no shell, .gitignore, PDF/notebook reader or background job. Editable text lives under /workspace; /docs, /skills, /source and /artifacts are read-only.

## Named tools

| Tool | Parameters | Behavior |
| --- | --- | --- |
| Read | file_path, offset?, limit? | offset is a 1-based LINE (default 1); limit counts lines (default/max 2000). Output content has line numbers; exclude those prefixes from Edit.old_string. Returns total_lines and next_offset when more remains. Long lines are shortened after 2000 characters; use REPL fs.read_range for character ranges. |
| Write | file_path, content | Creates a file or replaces its entire contents. Does not append/merge. Read an existing file first. |
| Edit | file_path, old_string, new_string, replace_all? | Exact replacement; preserve all whitespace. No regex/fuzzy matching. old_string must be nonempty and unique unless replace_all:true. |
| Glob | pattern, path? | Glob matching, default path /workspace. Supports **, *, ?, classes and braces. Returns newest files first, at most 1000 paths. |
| Grep | pattern, path?, glob?, type?, output_mode?, -i?, -n?, -o?, -A?, -B?, -C?, context?, char_context?, head_limit?, offset?, multiline? | RE2 regex search. Default output_mode files_with_matches; content shows matching lines/context; count counts matching lines per file. Optional char_context selects one character window per occurrence in content mode. offset is 0-based result pagination. -n defaults true in line mode; head_limit defaults 200, 0 requests all up to a 1000-entry cap. Supported types: js/ts/json/css/html/md; use glob otherwise. |

Write/Edit return {path,revision,size,updatedAt}; Edit also reports replacements. File size and offsets here count UTF-16 characters, unlike Blob/artifact sizes, which count bytes. Workspace text is limited to 2*1024*1024 characters.

## REPL reads and revisions

| Method | Result / behavior |
| --- | --- |
| fs.list(prefix?) | Metadata only; explicitly scope /source or /artifacts to enumerate those mounts |
| fs.read_file(path) | Complete TEXT, max 64000 characters; over-limit fails rather than returning a prefix. JSON.parse(await fs.read_file(path)) |
| fs.read_range(path,{offset?,limit?}) | {content,revision,offset,totalLength,truncated,...}; 0-based UTF-16 characters, default limit 32000, max 64000 |
| fs.read(path,options?) | Compatibility record with .content, not a text string. Ranged reads have the same character semantics |
| fs.write(path,text) | Create or overwrite; existing file must be observed |
| fs.edit(path,search,replacement) | One exact match; use named Edit for replace_all |
| fs.remove(path), fs.rename(path,to) | Read/observe first; rename requires a new destination |
| fs.search(query,prefix?) | Search saved workspace files; /source uses Grep instead |

Named Read uses 1-based lines with display prefixes; fs reads return literal text. All named and REPL reads/writes share observed revisions. A successful write/edit/rename observes the resulting file. Stale revisions still fail atomically; reread and reconcile external edits. Clearing/reopening resets observations. Legacy explicit revision strings remain accepted but are unnecessary.

Glob/Grep expose metadata, not a read-before-write observation. They cannot authorize overwriting an unseen file. Grep uses RE2JS without lookarounds/backreferences; multiline:true matches across lines and dot matches newlines.

Large-result persistence, artifact paging/download and output_file are defined only in [/docs/tool-output.md](/docs/tool-output.md). Request small ranges when returning through REPL to avoid spilling the read again. A completed fs mutation retains an observation if later code fails; the common rules are in [/docs/repl-api.md](/docs/repl-api.md#direct-values-and-the-tool-envelope).

## Page sources

Discover the inspected page's loaded HTML/CSS/JS and runtime scripts with Glob({path:"/source",pattern:"**/*.js"}) or fs.list('/source'). Use returned paths; query variants, frames, scripts and navigation generations have distinct identities. Metadata includes sourceUrl, kind, provider, frameId/sessionId/scriptId when available, sourceMapURL when supplied, availability and revision. size:-1 means the decoded length is unknown until read. Unread revisions identify index entries; successful reads use SHA-256 text revisions.

Grep({path:"/source",pattern:"targetName",output_mode:"content",char_context:200}) searches source on the host. Then Read a line range or fs.read_range(path,{offset,limit}) for a 0-based UTF-16 character range (default 32000, max 64000). fs.read reports totalLength and truncated; Read retains line semantics. Compare revisions when continuing a search. HTML source is a browser resource, not the current DOM; inspect live DOM with browser.evaluate.

The mount is read-only and ephemeral. Bodies are loaded on demand from DevTools/CDP, without an Agent URL fetch fallback. Compiled JS uses Debugger.getScriptSource; other resources prefer the frame-unambiguous DevTools resource API, then CDP Page. Chromium's resource backend may itself refill missing resource bodies; this is not a guarantee of offline/cached-only reads. Sources belong to the inspected tab and owned child targets. Unavailable, binary or oversized bodies fail explicitly. Source maps are metadata only: original TS/Vue files and pretty-print views are not reconstructed. Default fs.list(), Files UI and system instructions do not enumerate the mount. Its cache is not exported automatically; explicitly returned/saved excerpts can appear in conversation and debug records.

One source is limited to 8 MiB decoded UTF-8; host text cache is at most 32 MiB with a 5-minute TTL. Navigation, reload, disconnect, source edits and target changes invalidate paths/cache. After context_changed, list again. Grep scans at most 8 MiB of source per call and checks a 30-second deadline between files. Source searches add search_complete, scanned_bytes, skipped_count and a bounded skipped sample (file_path/reason). total_matches covers scanned files only. An empty result with search_complete:false cannot establish absence: narrow the path and inspect skipped_count even if the sample is shorter. Cancellation/context changes abort instead of reporting a false negative.

## Character windows for long or minified text

Use Grep with output_mode:"content" and char_context:200 to see up to 200 characters before and after each match instead of the first 2000 characters of a matching line. char_context is an integer from 0 to 2000; 0 requests only the matched text and positions. It requires content mode and cannot be combined with -o/-A/-B/-C/context, even when those options are 0 or false. Existing searches are unchanged when char_context is omitted.

```json
{"pattern":"targetName","path":"/workspace/bundle.js","output_mode":"content","char_context":200}
```

The result has output_mode_detail:"char_window". Each entry contains file_path, revision, offset, window_start, match_length, text, is_match:true and truncated. offset/window_start/match_length use 0-based UTF-16 string units, matching JavaScript slice and fs.read. The window is literal source text, with no line-number prefixes. Line-number flag -n does not affect this view. Multiple matches on one line produce separate entries; total_matches counts occurrences. Without multiline:true, matches remain scoped to individual lines, although their surrounding character windows may cross line breaks.

Each text window is at most 4000 characters and may be shorter to fit a 16 KiB serialized UTF-8 result budget. Entry.truncated means that particular window was shortened: use fs.read_range(file_path,{offset:window_start,limit:...}) to read more. Compare the returned revision; rerun the search if the source changed. Text artifacts are searched in full on the host; fs.read retains its existing range limits. A single match whose metadata alone cannot fit fails with size_limit.

Top-level truncated means more matching entries remain, separately from entry.truncated. Continue with the returned next_offset as the Grep input offset; truncation_reason is output_budget or head_limit. head_limit still caps each page, and 0 still means at most 1000 entries subject to the byte budget. A page beyond the end includes a message when matches exist; a genuine no-match result has total_matches:0. Grep still does not satisfy read-before-write even though it exposes the source revision.
