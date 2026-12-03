import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { instrumentPanel, mcpRpc, routeExampleSite } from './helpers';

test('MCP cards stay compact while dialogs edit configuration and show searchable tool details', async () => {
  let toolLists = 0;
  const tools = [
    {
      name: 'search_documents',
      description:
        'Search documents by a phrase. Results include the document title and a short preview.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
    {
      name: 'read_document',
      description: 'Read one document by its identifier.',
      inputSchema: {
        type: 'object',
        properties: { document_id: { type: 'string' } },
        required: ['document_id'],
      },
    },
  ];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    if (!body) {
      response.writeHead(204).end();
      return;
    }
    const data = JSON.parse(body);
    if (data.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    if (data.method === 'tools/list') toolLists++;
    const result =
      data.method === 'initialize'
        ? {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'UI fixture', version: '1.0' },
          }
        : { tools };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const extension = new URL('../../fixtures/extension/', import.meta.url).pathname;
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    await instrumentPanel(context);
    await routeExampleSite(context);
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await context.pages()[0].goto('https://example.com/');
    const tabId = (await worker.evaluate(() => chrome.tabs.query({}))).find(
      (tab) => tab.url === 'https://example.com/',
    )!.id;
    const page = await context.newPage();
    await page.goto(worker.url().replace('fixture.js', `devtools.html?tabId=${tabId}`));
    const ui = page.frameLocator('iframe');
    await ui.getByRole('button', { name: 'Model settings', exact: true }).waitFor();
    const frame = page.frames().find((frame) => frame.url().endsWith('/agent/panel.html'))!;
    const primary = {
      id: 'documents',
      url: base + '/mcp?key=fixture-url-secret',
      transport: 'http',
      enabled: true,
      auth: 'none',
      token: '',
      headers: {},
    };
    const secondary = {
      ...primary,
      id: 'secondary_service',
      url: base + '/sse',
      enabled: false,
      transport: 'sse',
      auth: 'oauth',
    };
    await mcpRpc(frame, 'mcp.save', [primary, secondary]);
    const capture = async (name: string) => {
      if (!process.env.MCP_UI_CAPTURE) return;
      await mkdir(process.env.MCP_UI_CAPTURE, { recursive: true });
      await page.screenshot({
        path: resolve(process.env.MCP_UI_CAPTURE, `${name}.png`),
        animations: 'disabled',
      });
    };
    const noOverflow = async () => {
      expect(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      for (const dialog of await ui.getByRole('dialog').all())
        expect(
          await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
        ).toBe(true);
    };
    await ui.getByRole('button', { name: 'More actions', exact: true }).click();
    await ui.getByRole('menuitem', { name: 'MCP servers', exact: true }).click();
    const sheet = ui.getByRole('dialog', { name: 'MCP servers', exact: true });
    await expect(sheet.locator('.mcp-card')).toHaveCount(2);
    await expect(sheet.getByRole('textbox')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Test connection', exact: true })).toHaveCount(
      0,
    );
    expect(await sheet.innerText()).not.toContain('fixture-url-secret');
    for (const width of [360, 1080]) {
      await page.setViewportSize({ width, height: 780 });
      await noOverflow();
      for (const card of await sheet.locator('.mcp-card').all()) {
        const box = await card.boundingBox();
        expect(box!.height).toBeLessThan(90);
        for (const line of ['.mcp-card-title', '.mcp-card-meta'])
          expect((await card.locator(line).boundingBox())!.height).toBeLessThan(26);
      }
      await capture(`sidebar-${width}`);
    }
    const manage = ui.getByRole('button', { name: 'Manage MCP server documents', exact: true });
    await manage.click();
    let dialog = ui.getByRole('dialog', { name: 'MCP server documents', exact: true });
    await expect(dialog.getByLabel('MCP endpoint URL', { exact: true })).toHaveValue(primary.url);
    await capture('configuration-wide');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(manage).toBeFocused();
    await manage.click();
    await dialog.getByLabel('MCP endpoint URL', { exact: true }).fill(base + '/unsaved');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect((await mcpRpc(frame, 'mcp.list')).servers[0].url).toBe(primary.url);
    await manage.click();
    await dialog.locator('.mcp-advanced > summary').click();
    await dialog.getByLabel('Custom headers (JSON)', { exact: true }).fill('[]');
    await dialog.getByRole('button', { name: 'Save server', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Headers must be a JSON object');
    expect((await mcpRpc(frame, 'mcp.list')).servers[0].headers).toEqual({});
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await manage.click();
    await dialog.getByLabel('Authentication', { exact: true }).selectOption('bearer');
    await dialog.getByLabel('Bearer token', { exact: true }).fill('fixture-token');
    await dialog.getByRole('button', { name: 'Save server', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect((await mcpRpc(frame, 'mcp.list')).servers[0].auth).toBe('bearer');
    await manage.click();
    await dialog.getByRole('tab', { name: 'Tools', exact: true }).click();
    await expect(dialog.getByText('Connected · 2 tools', { exact: true })).toBeVisible();
    await expect(dialog.locator('.mcp-tool')).toHaveCount(2);
    expect(toolLists).toBe(1);
    await dialog.getByRole('searchbox', { name: 'Search MCP tools', exact: true }).fill('read');
    await expect(dialog.locator('.mcp-tool')).toHaveCount(1);
    await dialog.locator('.mcp-tool > summary').click();
    await expect(dialog.locator('.mcp-tool-detail')).toContainText('mcp_documents__read_document');
    await expect(dialog.locator('.mcp-tool-detail pre')).toContainText('document_id');
    await noOverflow();
    await capture('tools-wide');
    await page.setViewportSize({ width: 360, height: 780 });
    await noOverflow();
    await capture('tools-narrow');
    await frame.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await noOverflow();
    await capture('tools-dark');
    await dialog.getByRole('button', { name: 'Refresh tools', exact: true }).click();
    await expect.poll(() => toolLists).toBe(2);
    await expect(dialog.getByText('Connected · 2 tools', { exact: true })).toBeVisible();
    await dialog
      .getByRole('searchbox', { name: 'Search MCP tools', exact: true })
      .fill('missing-tool');
    await expect(dialog.getByText('No matching tools.', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(sheet).toBeVisible();
    const toggle = ui.getByRole('switch', {
      name: 'Enable MCP server secondary_service',
      exact: true,
    });
    await toggle.click();
    await expect(toggle).toBeChecked();
    expect((await mcpRpc(frame, 'mcp.list')).servers[1].enabled).toBe(true);
    await capture('sidebar-dark');
    await ui
      .getByRole('button', { name: 'Manage MCP server secondary_service', exact: true })
      .click();
    dialog = ui.getByRole('dialog', { name: 'MCP server secondary_service', exact: true });
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(sheet.locator('.mcp-card')).toHaveCount(1);
    await expect(ui.getByRole('button', { name: 'Add MCP server', exact: true })).toBeFocused();
    await ui.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    dialog = ui.getByRole('dialog', { name: 'Add MCP server', exact: true });
    await dialog.getByLabel('Server name', { exact: true }).fill('documents');
    await dialog.getByLabel('MCP endpoint URL', { exact: true }).fill(base + '/other');
    await dialog.getByRole('button', { name: 'Save server', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('already exists');
    expect((await mcpRpc(frame, 'mcp.list')).servers).toHaveLength(1);
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
