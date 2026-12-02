import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { instrumentPanel, rpc } from './helpers';

test('native actions, cancellable state waits and shared file revisions work through the REPL', async () => {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Actions fixture</title><main>
      <section id="checkbox-example"><div id="checkbox"><label><input type="checkbox"> Pick me</label></div><button id="toggle">Remove</button></section>
      <section id="input-example"><label>Message <input disabled value="initial"></label><button id="enable">Enable</button></section>
      <label>Amount <input type="number" value="123"></label>
      <button id="blocked" disabled>Blocked</button>
      <script>
      window.events=[];
      document.addEventListener('click',e=>window.events.push({type:'click',trusted:e.isTrusted}));
      document.addEventListener('input',e=>window.events.push({type:'input',trusted:e.isTrusted}));
      document.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();window.events.push({type:'enter',trusted:e.isTrusted});}});
      toggle.onclick=()=>{toggle.disabled=true;setTimeout(()=>{
        if(document.querySelector('#checkbox-example input')){document.getElementById('checkbox').remove();toggle.textContent='Add';}
        else{toggle.insertAdjacentHTML('beforebegin','<input id="checkbox" type="checkbox">');toggle.textContent='Remove';}
        toggle.disabled=false;
      },150);};
      enable.onclick=()=>{enable.disabled=true;setTimeout(()=>{const input=document.querySelector('#input-example input');input.disabled=!input.disabled;enable.textContent=input.disabled?'Enable':'Disable';enable.disabled=false;},150);};
      </script></main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const extension = new URL('../../fixtures/extension/', import.meta.url).pathname;
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    await instrumentPanel(context);
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const target = context.pages()[0];
    await target.goto(`http://127.0.0.1:${port}/`);
    const tabId = (await worker.evaluate(() => chrome.tabs.query({}))).find(
      (tab) => tab.url === `http://127.0.0.1:${port}/`,
    )!.id;
    const panel = await context.newPage();
    await panel.goto(worker.url().replace('fixture.js', `devtools.html?tabId=${tabId}`));
    await panel
      .frameLocator('iframe')
      .getByRole('button', { name: 'Model settings', exact: true })
      .waitFor();
    const frame = panel.frames().find((f) => f.url().endsWith('/agent/panel.html'))!;
    const run = (code: string, timeout?: number) => rpc<any>(frame, 'repl.run', code, timeout);
    const view = await run('return await bu.state();');
    const removeId = Number(view.value.match(/\[(\d+)\] button "Remove"/)[1]);
    const enableId = Number(view.value.match(/\[(\d+)\] button "Enable"/)[1]);
    const blockedId = Number(view.value.match(/\[(\d+)\] button "Blocked"/)[1]);
    const checkboxId = Number(view.value.match(/\[(\d+)\] checkbox/)[1]);
    const removed = await run(
      `await bu.click(${checkboxId});await bu.click(${removeId});return await wait_for_element('#checkbox-example input',{state:'detached',timeout:2});`,
    );
    expect(removed.value).toMatchObject({ matched: true, id: null });
    expect(removed.warnings).toBeUndefined();
    const added = await run(
      `await bu.click(${removeId});const box=await wait_for_element('#checkbox-example input',{state:'visible',timeout:2});await bu.click(box.id);return box;`,
    );
    expect(added.value.matched).toBe(true);
    expect(added.value.id).not.toBe(checkboxId);
    await expect(target.locator('#checkbox-example input')).toBeChecked();
    expect((await run(`return await bu.click(${checkboxId});`)).success).toBe(false);
    const typed = await run(
      `await bu.click(${enableId});state.field=await wait_for_element('#input-example input',{state:'enabled',timeout:2});await bu.type(state.field.id,'replacement');await bu.type(state.field.id,'');await bu.type(state.field.id,'monkeyagent-test',{enter:true});`,
    );
    expect(typed.success).toBe(true);
    expect(typed.warnings).toBeUndefined();
    await expect(target.locator('#input-example input')).toHaveValue('monkeyagent-test');
    expect(
      (
        await run(
          `await bu.click(${enableId});return await wait_for_element('#input-example input',{state:'disabled',timeout:2});`,
        )
      ).value.matched,
    ).toBe(true);
    const numeric = await run(
      `const n=await wait_for_element('input[type=number]');await bu.type(n.id,'30');await bu.type(n.id,'');return await bu.type(n.id,'7');`,
    );
    expect(numeric.success).toBe(true);
    await expect(target.locator('input[type=number]')).toHaveValue('7');
    const blocked = await run(`return await bu.click(${blockedId});`);
    expect(blocked.error.code).toBe('not_interactable');
    expect(
      (await run(`return await wait_for_element('.missing',{timeout:0});`)).value,
    ).toMatchObject({ matched: false, timed_out: true });
    expect((await run(`return await wait_for_element('[',{timeout:0});`)).error.code).toBe(
      'invalid_input',
    );
    const events = await target.evaluate(() => (window as any).events);
    expect(events.filter((e: any) => e.type === 'input').length).toBeGreaterThanOrEqual(6);
    expect(events.some((e: any) => e.type === 'enter')).toBe(true);
    expect(events.every((e: any) => e.trusted)).toBe(true);

    // Named and REPL APIs use the same observations; writes remain valid after a partial error.
    const first = await run(
      `await fs.write('/workspace/data.json','{"count":1}');throw new Error('after saving');`,
    );
    expect(first.success).toBe(false);
    expect(first.observations[0]).toMatchObject({
      name: 'fs.write',
      value: { path: '/workspace/data.json' },
    });
    expect(
      (
        await run(
          `const data=JSON.parse(await fs.read_file('/workspace/data.json'));data.count++;await fs.write('/workspace/data.json',JSON.stringify(data));return JSON.parse(await fs.read_file('/workspace/data.json'));`,
        )
      ).value,
    ).toEqual({ count: 2 });
    await run(
      `await fs.edit('/workspace/data.json','2','3');await fs.rename('/workspace/data.json','/workspace/moved.json');`,
    );
    expect(
      (await run(`return await fs.read_range('/workspace/moved.json',{offset:0,limit:2});`)).value,
    ).toMatchObject({ content: '{"', truncated: true });
    expect((await run(`return await fs.remove('/workspace/moved.json');`)).success).toBe(true);
    expect((await run(`return await browser.evaluate('1',{timeout:10});`)).error.message).toContain(
      'outer repl tool',
    );
    const pending = run(`return await wait_for_element('.never-created',{timeout:60});`, 60000);
    await target.waitForTimeout(150);
    await rpc(frame, 'stop');
    expect((await pending).success).toBe(false);
    expect((await run('return 42;')).value).toBe(42);
    await run('await browser.reload();');
    expect((await run(`return await bu.click(${removeId});`)).error.code).toBe('context_changed');
  } finally {
    await context.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
