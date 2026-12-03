import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { instrumentPanel, rpc } from './helpers';

test('REPL page views expose focused AX and bounded DOM details without requiring return', async () => {
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(`<!doctype html><title>Inspection fixture</title>
      <nav>${Array.from({ length: 80 }, (_, i) => `<a href="#nav${i}">Navigation noise ${i}</a>`).join('')}</nav>
      <main><h1>Job table</h1><button>Open source Job</button></main>
      <div role="dialog" aria-modal="true" aria-label="Job source-123">
        <div class="dialog-heading" style="display:flex;gap:8px"><h2>Job source-123</h2><button disabled>Export</button></div>
        <div class="dialog-content"><label>Cluster <input value="demo-region"></label>
          <a href="https://example.com/#/jobs?jobId=source-123&amp;cluster=demo-region">Example console</a>
        </div><footer><button>Close</button></footer>
      </div>`);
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
    const page = await context.newPage();
    await page.goto(worker.url().replace('fixture.js', `devtools.html?tabId=${tabId}`));
    await page
      .frameLocator('iframe')
      .getByRole('button', { name: 'Model settings', exact: true })
      .waitFor();
    const frame = page.frames().find((f) => f.url().endsWith('/agent/panel.html'))!;
    const run = (code: string) => rpc(frame, 'repl.run', code);

    const observed = await run('await bu.state();');
    expect(observed.success).toBe(true);
    expect(observed.warnings).toBeUndefined();
    const view = observed.observations[0].value;
    expect(view).toContain('[scope] dialog "Job source-123"');
    expect(view).toContain('textbox "Cluster');
    expect(view).toContain('"demo-region"');
    expect(view).toContain('button "Export" disabled');
    expect(view).not.toContain('Navigation noise');
    const id = Number(view.match(/\[(\d+)\] button "Export"/)[1]);
    const native = await run(
      `return await browser.send('DOM.describeNode',{backendNodeId:${id}});`,
    );
    expect(native.value.node.nodeName).toBe('BUTTON');

    const inspected = await run('await inspect_element(".dialog-heading"); return 42;');
    expect(inspected.value).toBe(42);
    const detail = inspected.observations[0].value;
    expect(detail.matched_count).toBe(1);
    expect(detail.element.tag).toBe('div');
    expect(detail.element.layout.display).toBe('flex');
    expect(detail.parent.html).toContain('dialog-content');
    expect(detail.next_sibling.tag).toBe('div');
    expect(detail.links[0]).toMatchObject({
      href: 'https://example.com/#/jobs?jobId=source-123&cluster=demo-region',
      href_truncated: false,
    });
    const direct = await run('return await inspect_element(".dialog-heading");');
    expect(direct.observations).toBeUndefined();
    expect(direct.value.matched_count).toBe(1);
    const failed = await run('await bu.state(); throw new Error("after look");');
    expect(failed.success).toBe(false);
    expect(failed.observations[0].value).toContain('Job source-123');
    const invalid = await run('return await inspect_element("[");');
    expect(invalid.error.code).toBe('invalid_input');
    expect(invalid.observations).toBeUndefined();
    expect((await run('return await inspect_element(".missing");')).value).toMatchObject({
      matched_count: 0,
      element: null,
    });

    await target.locator('[role=dialog]').evaluate((element) => element.setAttribute('hidden', ''));
    const background = await run('return await bu.state();');
    expect(background.observations).toBeUndefined();
    expect(background.value).toContain('Job table');
    expect(background.value).not.toContain('Job source-123');

    // A raw AX response exceeds the public protocol limit; state formats it inside the host.
    await target.evaluate(() => {
      document.body.innerHTML =
        '<main><h1>Large report</h1>' +
        Array.from(
          { length: 1200 },
          (_, i) => `<a href="#${i}">任务报告 ${i} ${'内容😀'.repeat(20)}</a>`,
        ).join('') +
        '</main>';
    });
    const raw = await run('return await browser.send("Accessibility.getFullAXTree");');
    expect(raw.error.code).toBe('size_limit');
    const large = await run('return await bu.state({max:12000});');
    expect(large.success).toBe(true);
    expect(large.truncated).toBeUndefined();
    expect(large.value).toContain('[more]');
    expect(new TextEncoder().encode(JSON.stringify(large.value)).length).toBeLessThanOrEqual(7000);
    const long = await run('return await inspect_element("main");');
    expect(long.value.truncated).toBe(true);
    expect(long.truncated).toBeUndefined();
    expect(new TextEncoder().encode(JSON.stringify(long.value)).length).toBeLessThan(7000);
  } finally {
    await context.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
