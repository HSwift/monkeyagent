# Agent documentation entry

Choose the relevant bundled skill from the names/descriptions/paths in system instructions and read it through Read. User scope takes precedence over the workflow. Reuse content while available; after compaction or a version change, read the relevant resource again if needed.

Skills live at `/skills/<name>/SKILL.md`. This document routes to contracts; it does not prescribe a second task workflow.

| Need | Read |
| --- | --- |
| REPL environment, persistence, direct values, tool envelopes, warnings | [/docs/repl-api.md](/docs/repl-api.md) |
| Page views, numeric control IDs, actions/waits, navigation, native CDP | [/docs/browser-api.md](/docs/browser-api.md) |
| Named file tools, fs, revisions, ranges, /source and character search | [/docs/file-tools.md](/docs/file-tools.md) |
| Explicit output_file, automatic /artifacts and failed output saving | [/docs/tool-output.md](/docs/tool-output.md) |
| Script import/install/status, versions and installed verification | [/docs/script-api.md](/docs/script-api.md) |
| Make a new extension-origin HTTP request | [/docs/http-api.md](/docs/http-api.md) |
| Read existing F12 requests and native bodies | [/docs/networks-api.md](/docs/networks-api.md) |
| Failed checks, retained logs, syntax diagnostics and evidence limits | [/docs/debugging-workflow.md](/docs/debugging-workflow.md) |

Read only the contract needed for the current operation. An error is not an instruction to load every guide. Runtime registration/validation determines available capabilities; historical proposals do not add methods.
