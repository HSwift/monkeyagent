# Browser REPL API

Shared execution/return rules are in [/docs/repl-api.md](/docs/repl-api.md). This document owns browser-specific parameters, IDs, navigation and protocol behavior.

All browser operations target the bound inspected tab and its attached iframe/Worker sessions, regardless of the active tab.

## Quick page views

`await bu.state({max:3000})` returns and displays a compact accessibility text view of the main document. The options object is optional; max is a 200–12000 character upper bound, with a separate 7 KB JSON budget to keep results inline. Current dialog is preferred over main content; repeated text is omitted, but pages without landmarks can still include sidebar links. Controls include real backendDOMNodeIds and states. An explicit [more] marker means content was shortened. These are semantic nodes, not guaranteed pixel-visible or actionable elements. Use a focused DOM query for complete structured extraction; AX is not a substitute for fields represented only by CSS/classes.

`await inspect_element('.dialog-heading')` returns and displays the first match as {url,title,selector,matched_count,element,parent,previous_sibling,next_sibling,links,link_count,truncated,notice}. element contains tag/attributes/text/html/visible/layout. Nearby links use full resolved href when it fits; href_truncated is explicit otherwise. No match has element:null and matched_count:0. Invalid CSS rejects with invalid_input. Large fields are shortened to keep structured output inline; inspect exact fields with browser.evaluate when needed. Layout is viewport CSS pixels; visible uses checkVisibility rather than a hit test. These views do not mutate or scroll the page, and cover the main document rather than OOPIF/shadow-root traversal.

Page views and action/wait results also emit observations; the common envelope, deduplication and partial-failure rules are in [/docs/repl-api.md](/docs/repl-api.md#direct-values-and-the-tool-envelope).

## Click, type and wait

- `await bu.click(id)` uses an ID from bu.state or wait_for_element. It scrolls into view, checks visibility/disabled state and hit target, dispatches native mouse events, and returns `{action,id,performed,tag,name,state}`. Hidden/disabled/covered elements fail before clicking. A navigation or removed node can make post-click state null; performed still records the dispatched click. Do not retry an already performed action blindly.
- `await bu.type(id,text,{enter:false})` replaces visible editable input/textarea text through native keyboard/text input. Empty text clears; enter optionally dispatches Enter after replacement. It returns `{action,id,performed,value,value_length,enter}`; value is at most 500 characters. It does not handle select, file inputs, checkboxes, contenteditable or child-frame controls. Reobserve after navigation; removed nodes need a new ID.
- `await wait_for_element(selector,{state:'visible',timeout:10})` polls the first CSS match, default timeout 10 seconds (0–60). States: attached/detached, visible/hidden, enabled/disabled, checked/unchecked. Hidden includes absence; enabled requires visible and not disabled. It returns `{matched,selector,state,id,timed_out}`. A timeout returns an object with `matched:false` and `timed_out:true`, not a bare boolean; check matched before dependent work. If an element exists, its current id is usable directly for click/type, including after a node was rebuilt. No full AX read is required. Stop/deadline cancels polling; increase the outer repl timeout when combining several waits.

```js
const field = await wait_for_element('#input-example input', {state:'enabled',timeout:10});
if (!field.matched) throw new Error('Input did not become enabled');
await bu.type(field.id, 'monkeyagent-test');
```

These helpers operate on the main document and use native CDP internally. Installed-script verification and its browser.verify compatibility alias are defined in [/docs/script-api.md](/docs/script-api.md). More specialized operations continue through browser.evaluate/send. They are thin project helpers, not a locator platform.

## Bridge helpers and native CDP

`browser.evaluate/navigate/reload/events/waitForEvent/screenshot` are project-defined helpers, not CDP commands. Their arguments, defaults and results are defined here. For example, navigate waits for readiness and returns an event; evaluate unwraps the page value and throws page exceptions. `sleep` is a REPL helper.

`browser.send(method, params, sessionId?)` is the native CDP escape hatch. Use the official command name, parameter names and result fields as documented by CDP. It does not translate arguments or unwrap/rename result fields. For example, Runtime.evaluate returns `{result, exceptionDetails?}`, while Page.navigate returns `{frameId, loaderId?, errorText?, ...}` and does not itself wait for document readiness. A successful protocol call can still contain exceptionDetails or errorText; inspect them. Use send when helper defaults do not fit, such as evaluation with remote objects or navigation with referrer/frameId.

This transport enforces the inspected-tab scope, owned child sessions, stale-handle checks and a 256*1024 UTF-16-character limit on the serialized protocol result (not a UTF-8 byte limit). Unsupported commands/domains remain subject to Chrome's debugger restrictions. Errors keep the browser's message inside the harness error envelope; they are not invented CDP results. See /docs/debugging-workflow.md for recovery and verification recipes.

## Browser method reference

| Call | Result / behavior |
| --- | --- |
| browser.connect(), browser.disconnect() | Native debugger attachment/detachment. First operation connects automatically; after detach, reconnect explicitly. |
| browser.evaluate(expression, {contextId?, sessionId?}) | Evaluates a JavaScript STRING in the page, awaits promises and returns JSON. Page code has DOM/timers, but no REPL fs/scripts/state. Exceptions fail the tool. |
| browser.navigate(absoluteUrl, {waitUntil?, timeoutMs?}) | Navigates to HTTP(S), registering readiness listeners BEFORE navigation. Handles same-document navigation too. |
| browser.reload({waitUntil?, timeoutMs?}) | Reloads the bound tab to exercise configured script injection; readiness is not proof of injection. Default waitUntil is domcontentloaded; load is also supported. |
| browser.send(method, params = {}, sessionId?) | Native CDP command, returning the protocol object unchanged. Target discovery/attachment is managed internally. |
| browser.contexts() | ARRAY of {id, name, origin, auxData?, sessionId?}. |
| browser.events({after?, methods?, limit?, tail?}) | ARRAY of {seq, method, params, at, sessionId?}, not {events:…}. Page with the last seq as after. Default 50, maximum 200. tail:true selects the latest entries, useful for bookmarking before an action. |
| browser.waitForEvent(method, {timeoutMs?, sessionId?}) | Waits for a NEW event, not one already buffered. Register before an action; prefer navigate/reload for navigation. |
| browser.screenshot({format?: 'png' \| 'jpeg'}) | Saves a Blob; returns {id, path, mimeType, size}. Return the reference to attach it to an image-capable model. A text-only model cannot inspect pixels. |
| browser.responseBody(requestId, sessionId?) | {body, base64Encoded}, subject to browser.send's serialized-character limit. Read only relevant responses. |

Navigation timeoutMs defaults to 15 s, at most 60 s. The repl tool's timeout defaults to 15 s TOTAL: set it high enough for navigation plus checks. Use Input.dispatchMouseEvent / Input.dispatchKeyEvent for native interaction and Debugger.evaluateOnCallFrame when paused. Navigation invalidates context IDs, remote objects and callFrame IDs; reacquire after context_changed.

Page exceptions, thrown-value previews and user-code coordinates are described in [/docs/debugging-workflow.md](/docs/debugging-workflow.md#error-semantics).

```js
await browser.navigate('https://example.com/', {waitUntil:'domcontentloaded'});
return await browser.evaluate('({ready:document.readyState,count:document.querySelectorAll(".target").length})');
```

For logs and retained evidence use [/docs/debugging-workflow.md](/docs/debugging-workflow.md#logs-and-retained-evidence). File operations and result persistence are defined in [/docs/file-tools.md](/docs/file-tools.md) and [/docs/tool-output.md](/docs/tool-output.md).

Native references: [chrome.debugger transport and restrictions](https://developer.chrome.com/docs/extensions/reference/api/debugger), [Runtime.evaluate](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-evaluate), [Page.navigate](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-navigate). The browser's implemented protocol version is authoritative; tip-of-tree documentation can include newer commands.
