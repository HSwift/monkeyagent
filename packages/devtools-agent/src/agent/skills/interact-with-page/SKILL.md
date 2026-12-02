---
name: interact-with-page
description: Operate existing page controls, including input and asynchronous state changes. Use for browser interaction tasks rather than writing a userscript.
---

# Interact with page controls

Use `bu.state()` to discover control names, values, states and numeric IDs. It returns a text string; helper observations are displayed by the outer tool automatically. Use `inspect_element(selector)` when the task needs DOM relationships or a stable selector, not as an automatic second full-page inspection.

Use `bu.click(id)` for native clicking and `bu.type(id,text,{enter:false})` to replace input/textarea text; empty text clears it. IDs come from a current preview or a successful `wait_for_element` result. Keep repeated data in `state` if it must survive the REPL call.

Choose a readiness condition that matches the task instead of constructing polling loops. `wait_for_element(selector,{state,timeout})` supports attached/detached, visible/hidden, enabled/disabled and checked/unchecked; timeout is seconds. Check `matched` before using the returned ID. Related actions and waits can share a REPL call, whose outer timeout must cover the total wait time.

A false/timed-out readiness check is an unmet prerequisite. Inspect and resolve it before continuing dependent steps; returning the failed check in a summary does not satisfy it. Identify the actual input/control, since a container can be visible and clickable without changing its child control's state.

```js
const ready = await wait_for_element('input[name="message"]', {state:'enabled',timeout:10});
if (!ready.matched) throw new Error('The requested input did not become enabled');
await bu.type(ready.id, 'requested text');
```

After a control is rebuilt, reacquire its ID or inspect its new structure. The replacement need not retain the previous element's wrappers or selector relationships. If a wait does not match, inspect current state before repeating the action; a prior action may already have completed.

For additional assertions, use `return await browser.evaluate('page expression')`. This API takes a JavaScript expression **string**, not a function. Its result is the page value directly. See [/docs/repl-api.md](/docs/repl-api.md) for the distinction between helper values and the outer tool result; see [/docs/browser-api.md](/docs/browser-api.md) for advanced options and unsupported control types.

Check the requested final values/states, then finish. An interaction-only task does not need workspace scripts, installation or `scripts.verify`.
