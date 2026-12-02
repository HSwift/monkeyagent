# Debugging contracts and evidence

Read this when diagnosing a script, a failed check or a browser-tool error. API signatures are in /docs/browser-api.md and /docs/script-api.md.

Start with [/docs/repl-api.md](/docs/repl-api.md) for execution environments, return values and partial side effects. Browser and script signatures are in their API manuals; historical Network reads and new HTTP requests have separate contracts.

## Facts, assertions and coverage

A compaction checkpoint is historical context, not proof that state survived a panel reload or an operation succeeded. Compaction does not restart the REPL; stop/reset or panel reload does. Inspect actual files/page/state when uncertain.

Installation/version facts must come from scripts.apply/status, not constants added to a returned object. A declared version in metadata does not establish which code executed in the current document. Installation, injection and observed behavior are separate claims.

A tool's success flag describes execution. A verification's passed flag describes its supplied boolean expression. Neither establishes that the expression matches the user's requirement. Choose assertions from the actual task, inspect their results and preserve relevant existing behavior. Do not weaken a failing assertion merely to accept a regression.

Absence of a target before an action does not exercise the action. Report whether behavior was triggered, already satisfied or not tested. Container existence alone does not establish its contents, visibility or interactions. Determine relevant page states and lifecycle changes from observations; do not infer rendering behavior merely from a framework tag or application state from one optional CSS class.

Document readiness is not necessarily application readiness. A state observed after a delay does not establish when it first occurred or what happened between observations. Tool durationMs is the entire invocation, not DOM latency or a frame measurement. Aggregate layout changes alone do not establish the cause of an individual element's movement.

scripts.status.verification is the latest stored assertion, not an aggregate suite. It is null when unavailable. It does not track document navigation: recheck relevant behavior on the current page, and do not treat a later pass as proof that every earlier failure resolved. Earlier results remain in operation records.

## Logs and retained evidence

Connect before testing so native error collection is active. Bookmark before a reload/action; read events since that point and paginate if needed. An empty list means no matching events in the retained range, not proof that the whole site has no errors. No need to inject late page error handlers that only collect future errors.

```js
await browser.connect();
state.logStart = (await browser.events({tail:true,limit:1})).at(-1)?.seq ?? 0;
await browser.reload();
const events = await browser.events({after:state.logStart,
  methods:['Runtime.exceptionThrown','Runtime.consoleAPICalled','Log.entryAdded'],limit:200});
return events.filter(e => e.method === 'Runtime.exceptionThrown' ||
  e.params.type === 'error' || e.params.entry?.level === 'error');
```

Use the returned ARRAY directly. Never use `(events.events || [])`: it discards real events. Runtime.exceptionThrown is an exception even if its message does not contain the word "error". Do not swallow navigation/wait failures with catch(()=>null) and then claim the page was verified. Report failed waits and inspect current readiness before continuing.

The buffer is limited to 2000 events or about 2 MiB, including unrelated events; already evicted data cannot be recovered. Use causal comparisons only when needed, restore the intended state and clean up diagnostics. Screenshot references are not visual evidence for a text-only model.

## Error semantics

| Evidence | Meaning / response |
| --- | --- |
| invalid_input | Correct the call using its documented signature. No automatic argument rewriting occurs. |
| HTTP/body errors | Read /docs/http-api.md or /docs/networks-api.md for that interface; historical reads do not replay requests. |
| Output-saving error or truncated artifact result | Use /docs/tool-output.md to distinguish preflight, completed execution and persistence failure; do not rerun mutations to recover output. |
| unsupported_global | Check whether the code belongs in QuickJS or inside browser.evaluate. The available environments differ. |
| undefined warnings | Use the serialization and direct-value rules in /docs/repl-api.md; missing fields do not prove success. |
| context_changed | Reacquire affected contexts/handles; their old identifiers are invalid. Same-document navigation does not necessarily replace the execution context. |
| debugger_detached | Reconnect explicitly with browser.connect. |
| Native protocol_error | Inspect the original browser message and official CDP contract. Check command/domain support; do not invent aliases. |
| page_exception / native exceptionDetails | Page code raised an exception. Helpers throw; native Runtime.evaluate retains exceptionDetails in its result. Existing Error text stacks are preserved once. Missing SyntaxError coordinates are appended as 1-based line/column; non-Error values use a bounded literal/browser preview. No duplicate details or automatic re-execution are added. |
| REPL compilation error | A reliable QuickJS position is mapped to user code and appended once as `(line N, column M)`, using the same 1-based/UTF-16 format as page syntax errors. Unknown columns or generated-wrapper positions are omitted. Runtime JSON.parse, host and page errors retain their original messages and codes. |
| timeout / interrupted / unknown | An action may already have taken effect. Inspect current state before repeating a mutation. Do not suppress the error and claim success. |
| passed:false | The supplied assertion failed. Diagnose the assertion and implementation against the original task. |

browser.evaluate throws page_exception for page errors. Native Error messages and their existing text stacks are preserved without adding duplicate description/stack/details fields. A SyntaxError without an existing location gets its reliable CDP position appended once as `(line N, column M)` (1-based; column omitted when unavailable). Non-Error thrown values are identified as `Thrown value: ...`; objects use the browser-provided preview only, at most five properties and 2000 UTF-16 characters, with `…` / `[truncated]` marking omissions. These previews are diagnostic text, not complete JSON or a new evaluation of the thrown object. No getters are invoked or code retried to expand them. Use browser.send('Runtime.evaluate', ...) when the original protocol exceptionDetails are required.

REPL compilation errors use the same `(line N, column M)` suffix. Both formats use 1-based user-code lines and UTF-16 columns; tabs count as one column. QuickJS coordinates are mapped past the async wrapper and converted from its code-point/LF coordinates, including emoji and CR/Unicode line separators. A missing column is omitted. A position in generated wrapper code or an ambiguous/unavailable coordinate is left out. Runtime errors (including JSON.parse SyntaxError), host errors and page_exception keep their existing messages/codes; a page position is never shifted by the REPL wrapper. Existing located messages/stacks remain intact without another suffix or duplicate stack/details fields.

When paused, use native Debugger.evaluateOnCallFrame with its callFrameId. For iframe/Worker work use browser.contexts and the corresponding contextId/sessionId. The target remains the bound inspected tab and its owned child sessions.
