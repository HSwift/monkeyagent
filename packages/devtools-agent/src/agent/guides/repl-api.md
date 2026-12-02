# Shared REPL contract

This document owns execution, persistence and the common result/error envelope. Task workflows live in `/skills`; browser/file/script parameters belong to their specific API manuals.

## Execution and persistence

The outer `repl` tool takes `{code,timeout?,description?,output_file?}`. timeout is milliseconds, default 15000, allowed 50–60000; description is a short purpose. There is no background mode. `await sleep(ms)` accepts 0–60000 milliseconds and is cancelled by stop.

QuickJS memory is limited to 64 MiB. Stop, deadline expiry or a Worker reset discard interpreter state; already dispatched host effects are not rolled back.

QuickJS supports await and explicit return, with direct fs/http/networks/browser/scripts/state and the page helpers. It has no DOM, Node, shell, chrome, global fetch, setTimeout or setInterval. DOM/timers and page fetch belong inside a page expression; extension requests use [/docs/http-api.md](/docs/http-api.md).

REPL locals last one invocation. Only `state` persists across calls until stop/reset or a new session. Page code has separate globals and cannot capture REPL variables. Compaction changes model input, not REPL state; panel reload rebuilds the Worker. Reobserve when unsure whether state survived.

```js
state.rows = await browser.evaluate('Array.from(document.querySelectorAll(".record"), el => el.textContent.trim())');
return {count:state.rows.length};
```

`browser.evaluate` accepts a JavaScript expression STRING, awaits page promises and returns the page value directly. It does not accept functions or return a native CDP envelope. Full options are in [/docs/browser-api.md](/docs/browser-api.md).

## Direct values and the tool envelope

| Call inside REPL | Direct value |
| --- | --- |
| bu.state(options?) | Accessibility TEXT string |
| inspect_element(selector) | DOM inspection object |
| bu.click(id), bu.type(id,text,options?) | Action receipt object |
| wait_for_element(selector,options?) | {matched,id,selector,state,timed_out}; inspect matched |
| fs.read_file(path) | Complete TEXT string within the file API limit |
| fs.read_range(path,options?), legacy fs.read(path,options?) | Record with .content and revision; ranges include offset/totalLength/truncated |

The outer tool returns `{success,value?,observations?,error?,durationMs,warnings?,artifacts?,truncated?}`. Those fields do not wrap values returned by individual helpers. `const text=await bu.state()` yields a string, not `text.observations[0].value`. Native browser.send has its own untouched CDP result envelope.

Page views, action/wait results and completed fs mutations emit observations even without return and even if later code fails. At most the latest two observations are retained per invocation, not carried across calls. A directly returned observation is shown once. Ordinary values still need explicit return or storage in state. output_file saves only the final value, not observations or all state; its full contract is in [/docs/tool-output.md](/docs/tool-output.md).

success means execution completed, not that a returned boolean or task assertion passed. durationMs covers the entire invocation, not DOM latency. Check readiness/verification results independently. Arguments/options are validated before that host call; later failure does not roll back earlier calls. Inspect completed mutation receipts before repeating writes.

## Errors and diagnostics

The outer error is `{code,message,details?}`. In a REPL catch, host errors expose code and optional details; name retains the host code for compatibility. Signature errors describe accepted usage. Normal page/runtime errors retain their original semantics; they are not silently rewritten or retried.

Serialization reports up to 10 warnings for undefined values. Object fields are omitted; array entries become null. undefined_return asks for an explicit ordinary return; helper-only observation calls suppress that warning. Warnings do not mark a completed operation as failed. A missing field is not evidence that a check passed; use null for intentional absence.

For file revisions/ranges use [/docs/file-tools.md](/docs/file-tools.md). For saved output failures and recovery use [/docs/tool-output.md](/docs/tool-output.md). For syntax positions, logging and assertion coverage use [/docs/debugging-workflow.md](/docs/debugging-workflow.md).
