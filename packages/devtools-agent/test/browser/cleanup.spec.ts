import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { createServer } from 'node:http';
import { instrumentPanel, rpc } from './helpers';

async function setup() {
  const extension = new URL('../../fixtures/extension/', import.meta.url).pathname;
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await instrumentPanel(context);
  await context.route(/^https:\/\/([a-z]+\.)?example\.(com|org)\//, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>Cleanup fixture</title>',
    }),
  );
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  async function open(url: string) {
    const target = await context.newPage();
    await target.goto(url);
    const tabId = (await worker.evaluate(() => chrome.tabs.query({}))).find(
      (tab) => tab.url === url,
    )!.id;
    const page = await context.newPage();
    await page.goto(worker.url().replace('fixture.js', `devtools.html?tabId=${tabId}`));
    const panel = page.frameLocator('iframe');
    await panel.getByRole('button', { name: 'Model settings', exact: true }).waitFor();
    const frame = page.frames().find((frame) => frame.url().endsWith('/agent/panel.html'))!;
    return { target, page, panel, frame };
  }
  return { context, open };
}

test('session history can delete old and current sessions, cancel deletion and protect another window', async () => {
  const { context, open } = await setup();
  try {
    const a = await open('https://one.example.com/');
    const b = await open('https://two.example.com/');
    const original = await rpc(a.frame, 'snapshot');
    const file = await rpc(a.frame, 'files.write', '/workspace/keep.txt', 'shared file');
    await rpc(a.frame, 'repl.run', 'state.old = true; return "history record";');
    const next = await rpc(a.frame, 'session.new');
    await expect(a.panel.getByRole('heading', { name: 'How can I help?' })).toBeVisible();
    await a.panel.getByRole('button', { name: 'More actions', exact: true }).click();
    await a.panel.getByRole('menuitem', { name: 'Session history', exact: true }).click();
    await expect(a.panel.locator('.history-entry')).toHaveCount(3);
    // Select the noncurrent row explicitly; the two local sessions have the same generated title.
    const old = a.panel
      .locator('.history-entry:not(.selected)')
      .filter({ hasText: 'https://one.example.com/' });
    await old.getByRole('button', { name: 'Delete session: New session', exact: true }).click();
    await a.panel.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((await rpc(a.frame, 'snapshot')).history).toHaveLength(3);
    await old.getByRole('button', { name: 'Delete session: New session', exact: true }).click();
    await a.panel.getByRole('button', { name: 'Delete session', exact: true }).click();
    await expect(a.panel.locator('.history-entry')).toHaveCount(2);
    const after = await rpc(a.frame, 'snapshot');
    expect(after.session.id).toBe(next.session.id);
    expect(after.history.some((item: any) => item.id === original.session.id)).toBe(false);
    await expect(rpc(a.frame, 'session.open', original.session.id)).rejects.toThrow('not_found');
    await expect(
      rpc(a.frame, 'session.delete', (await rpc(b.frame, 'snapshot')).session.id),
    ).rejects.toThrow('session_busy');
    await a.panel
      .locator('.history-entry.selected')
      .getByRole('button', { name: 'Delete session: New session', exact: true })
      .click();
    await a.panel.getByRole('button', { name: 'Delete session', exact: true }).click();
    await expect
      .poll(async () => (await rpc(a.frame, 'snapshot')).session.id)
      .not.toBe(next.session.id);
    const fresh = await rpc(a.frame, 'snapshot');
    expect(fresh.messages).toEqual([]);
    expect(fresh.operations).toEqual([]);
    expect(fresh.files).toEqual([file]);
    expect(fresh.history).toHaveLength(2);
    await a.page.reload();
    await a.panel.getByRole('button', { name: 'Model settings', exact: true }).waitFor();
    const frame = a.page.frames().find((frame) => frame.url().endsWith('/agent/panel.html'))!;
    expect((await rpc(frame, 'snapshot')).session.id).toBe(fresh.session.id);
    expect((await rpc(frame, 'snapshot')).history).toHaveLength(2);
  } finally {
    await context.close();
  }
});

test('site cleanup stops peer tasks, clears all Agent data and keeps host scripts, settings and other sites', async () => {
  let modelStarted = false;
  let modelAborted = false;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      /* consume request */
    }
    modelStarted = true;
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(
      `data: ${JSON.stringify({ id: 'cleanup', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Working until cleanup' }, finish_reason: null }] })}\n\n`,
    );
    response.on('close', () => {
      modelAborted = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  let context: BrowserContext | undefined;
  try {
    const fixture = await setup();
    context = fixture.context;
    const a = await fixture.open('https://one.example.com/');
    const b = await fixture.open('https://two.example.com/');
    const other = await fixture.open('https://example.org/');
    const settings = {
      provider: 'openai-compatible',
      baseURL: `http://127.0.0.1:${port}/v1`,
      model: 'test-model',
      apiKey: 'cleanup-fixture-key',
      supportsImages: false,
      theme: 'light',
      autoCompactTokenLimit: 64000,
    };
    await rpc(a.frame, 'settings.save', settings);
    const before = await rpc(a.frame, 'snapshot');
    const peerBefore = await rpc(b.frame, 'snapshot');
    const file = await rpc(
      a.frame,
      'files.write',
      '/workspace/main.user.js',
      '// ==UserScript==\n// @name Preserve Cleanup Test\n// ==/UserScript==\nconsole.log("kept");',
    );
    const applied = await rpc(a.frame, 'scripts.apply', file.path);
    expect(applied.success).toBe(true);
    const hostScripts = await rpc(a.frame, 'scripts.list');
    const hostHistory = await rpc(a.frame, 'scripts.history', file.path);
    await rpc(a.frame, 'repl.run', 'state.private = "discard"; return "x".repeat(70000);');
    expect((await rpc(a.frame, 'artifacts.list')).length).toBeGreaterThan(0);
    const otherFile = await rpc(
      other.frame,
      'files.write',
      '/workspace/other.txt',
      'other site stays',
    );
    await rpc(other.frame, 'repl.run', 'state.other = "preserved"; return state.other;');
    const otherBefore = await rpc(other.frame, 'snapshot');
    await a.target.evaluate(() => {
      localStorage.setItem('website-data', 'preserved');
      document.cookie = 'site-cookie=preserved; path=/';
    });
    await expect(rpc(a.frame, 'session.delete', otherBefore.session.id)).rejects.toThrow(
      'site_scope',
    );
    await expect(rpc(a.frame, 'workspace.clear', otherBefore.workspace.id)).rejects.toThrow(
      'site_scope',
    );

    await rpc(
      b.frame,
      'chat.start',
      'cleanup-stream',
      [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'Do not retain this task' }] }],
      peerBefore.session.id,
    );
    await expect.poll(() => modelStarted).toBe(true);
    // Cancel once to establish that merely opening the product confirmation does not clear data.
    await a.panel.getByRole('button', { name: 'More actions', exact: true }).click();
    await a.panel.getByRole('menuitem', { name: 'Clear site data', exact: true }).click();
    await expect(a.panel.getByRole('dialog')).toContainText('example.com');
    await expect(a.panel.getByRole('dialog')).toContainText('Installed Monkey scripts');
    await a.panel.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((await rpc(a.frame, 'snapshot')).files).toEqual([file]);
    await a.panel.getByRole('button', { name: 'More actions', exact: true }).click();
    await a.panel.getByRole('menuitem', { name: 'Clear site data', exact: true }).click();
    await a.panel.getByRole('button', { name: 'Clear site data', exact: true }).click();
    await expect(a.panel.getByRole('dialog')).toHaveCount(0);
    await expect.poll(() => modelAborted).toBe(true);
    const fresh = await rpc(a.frame, 'snapshot');
    const peer = await rpc(b.frame, 'snapshot');
    expect(fresh.workspace.generation).not.toBe(before.workspace.generation);
    expect(peer.workspace.generation).toBe(fresh.workspace.generation);
    expect(fresh.session.id).not.toBe(before.session.id);
    expect(peer.session.id).not.toBe(peerBefore.session.id);
    for (const snapshot of [fresh, peer]) {
      expect(snapshot.files).toEqual([]);
      expect(snapshot.workspace.bindings).toEqual({});
      expect(snapshot.messages).toEqual([]);
      expect(snapshot.operations).toEqual([]);
      expect(snapshot.run).toBeUndefined();
      expect(snapshot.history).toHaveLength(2);
    }
    expect(await rpc(a.frame, 'artifacts.list')).toEqual([]);
    expect(await rpc(a.frame, 'settings.get')).toEqual(settings);
    expect(await rpc(a.frame, 'scripts.list')).toEqual(hostScripts);
    expect(await rpc(other.frame, 'files.read', otherFile.path)).toEqual(otherFile);
    expect((await rpc(other.frame, 'snapshot')).session).toEqual(otherBefore.session);
    expect((await rpc(other.frame, 'snapshot')).operations).toEqual(otherBefore.operations);
    expect((await rpc(other.frame, 'repl.run', 'return state.other;')).value).toBe('preserved');
    expect(
      await a.target.evaluate(() => [localStorage.getItem('website-data'), document.cookie]),
    ).toEqual(['preserved', 'site-cookie=preserved']);
    // Re-import the preserved host script to verify its version history is still available.
    expect((await rpc(a.frame, 'scripts.import', hostScripts[0].id, file.path)).success).toBe(true);
    expect(await rpc(a.frame, 'scripts.history', file.path)).toEqual(hostHistory);
    modelStarted = false;
    modelAborted = false;
    await rpc(
      a.frame,
      'chat.start',
      'own-stream',
      [{ id: 'own-user', role: 'user', parts: [{ type: 'text', text: 'Stop my own task too' }] }],
      fresh.session.id,
    );
    await expect.poll(() => modelStarted).toBe(true);
    await rpc(a.frame, 'workspace.clear', fresh.workspace.id);
    await expect.poll(() => modelAborted).toBe(true);
    await a.page.reload();
    await a.panel.getByRole('button', { name: 'Model settings', exact: true }).waitFor();
    const reopened = a.page.frames().find((frame) => frame.url().endsWith('/agent/panel.html'))!;
    expect((await rpc(reopened, 'snapshot')).files).toEqual([]);
    expect((await rpc(reopened, 'snapshot')).messages).toEqual([]);
    expect(await rpc(reopened, 'artifacts.list')).toEqual([]);
    expect((await rpc(reopened, 'repl.run', 'return typeof state.private;')).value).toBe(
      'undefined',
    );
    const current = await rpc(reopened, 'snapshot');
    modelStarted = false;
    modelAborted = false;
    await rpc(
      reopened,
      'chat.start',
      'delete-stream',
      [
        {
          id: 'delete-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Delete my running session' }],
        },
      ],
      current.session.id,
    );
    await expect.poll(() => modelStarted).toBe(true);
    await rpc(reopened, 'session.delete', current.session.id);
    await expect.poll(() => modelAborted).toBe(true);
    const deleted = await rpc(reopened, 'snapshot');
    expect(deleted.session.id).not.toBe(current.session.id);
    expect(deleted.messages).toEqual([]);
    expect(deleted.run).toBeUndefined();
    expect(deleted.operations).toEqual([]);
    await expect(rpc(reopened, 'session.open', current.session.id)).rejects.toThrow('not_found');
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('concurrent site cleanup and a newly opened controller settle without restoring old data', async () => {
  const { context, open } = await setup();
  try {
    const a = await open('https://one.example.com/');
    const b = await open('https://two.example.com/');
    const before = await rpc(a.frame, 'snapshot');
    await rpc(a.frame, 'files.write', '/workspace/removed.txt', 'discard');
    const clearing = Promise.allSettled([
      rpc(a.frame, 'workspace.clear', before.workspace.id),
      rpc(b.frame, 'workspace.clear', before.workspace.id),
    ]);
    const c = await open('https://three.example.com/');
    const results = await clearing;
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    for (const result of results)
      if (result.status === 'rejected') expect(String(result.reason)).toContain('busy');
    const snapshots = await Promise.all([a, b, c].map((window) => rpc(window.frame, 'snapshot')));
    const generation = snapshots[0].workspace.generation;
    for (const snapshot of snapshots) {
      expect(snapshot.workspace.generation).toBe(generation);
      expect(snapshot.workspace.generation).not.toBe(before.workspace.generation);
      expect(snapshot.files).toEqual([]);
      expect(snapshot.history).toHaveLength(3);
      expect(snapshot.history.some((session: any) => session.id === before.session.id)).toBe(false);
    }
    // Pending tools are cancelled before deletion, rather than persisting a late operation.
    const pending = rpc(a.frame, 'repl.run', 'await sleep(10000); return "too late";');
    await expect
      .poll(async () =>
        (await rpc(a.frame, 'snapshot')).operations.some((op: any) => op.status === 'started'),
      )
      .toBe(true);
    await rpc(b.frame, 'workspace.clear', before.workspace.id);
    const stopped = await pending;
    expect(stopped.success).toBe(false);
    expect((await rpc(a.frame, 'snapshot')).operations).toEqual([]);
    expect((await rpc(b.frame, 'snapshot')).operations).toEqual([]);
  } finally {
    await context.close();
  }
});
