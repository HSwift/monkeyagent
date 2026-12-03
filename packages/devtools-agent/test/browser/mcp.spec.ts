import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { createServer, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { instrumentPanel, rpc, mcpRpc, routeExampleSite } from './helpers';
import { authKey } from '../../src/mcp/settings';

async function panel() {
  const extension = new URL('../../fixtures/extension/', import.meta.url).pathname;
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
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
  return { context, page, ui, frame, worker };
}
const initialize = {
  protocolVersion: '2025-03-26',
  capabilities: { tools: {} },
  serverInfo: { name: 'fixture', version: '1.0' },
};
const definition = {
  name: 'search',
  description: 'Search the fixture catalog',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      labels: { type: 'object', additionalProperties: { type: 'string' } },
    },
    required: ['query'],
    additionalProperties: false,
  },
};
function completion(response: ServerResponse, delta: object, tool = false) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = (delta: object, finish_reason: string | null) => ({
    id: 'fixture-model',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason }],
  });
  response.write(`data: ${JSON.stringify(chunk(delta, null))}\n\n`);
  response.write(`data: ${JSON.stringify(chunk({}, tool ? 'tool_calls' : 'stop'))}\n\n`);
  response.end('data: [DONE]\n\n');
}

test('MCP settings register original schemas with the model, execute through the queue and cancel pending calls', async () => {
  const modelRequests: any[] = [];
  const calls: any[] = [];
  let waiting = false,
    cancelled = false;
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
    if (request.url === '/v1/chat/completions') {
      modelRequests.push(data);
      const hasResult = data.messages.some((message: any) => message.role === 'tool');
      const isWaiting = data.messages.some(
        (message: any) => message.role === 'user' && message.content === 'wait for cancellation',
      );
      const isFailure = data.messages.some(
        (message: any) => message.role === 'user' && message.content === 'server reports error',
      );
      if (!hasResult || isWaiting)
        completion(
          response,
          {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'mcp-call',
                type: 'function',
                function: {
                  name: 'mcp_catalog__search',
                  arguments: JSON.stringify({
                    query: isWaiting ? 'wait' : isFailure ? 'error' : 'fixture',
                    labels: { team: 'test' },
                  }),
                },
              },
            ],
          },
          true,
        );
      else completion(response, { role: 'assistant', content: 'MCP call completed.' });
      return;
    }
    expect(request.headers.authorization).toBe('Bearer fixture-secret');
    expect(request.headers['x-workspace']).toBe('fixture');
    if (data.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    let result: unknown;
    if (data.method === 'initialize') result = initialize;
    else if (data.method === 'tools/list')
      result = data.params?.cursor
        ? { tools: [{ ...definition, name: 'Read' }] }
        : { tools: [definition], nextCursor: 'second' };
    else if (data.method === 'tools/call') {
      calls.push(data.params);
      if (data.params.arguments.query === 'wait') {
        waiting = true;
        response.on('close', () => {
          cancelled = true;
        });
        return;
      }
      result =
        data.params.arguments.query === 'error'
          ? {
              isError: true,
              content: [{ type: 'text', text: 'catalog rejected the query' }],
            }
          : {
              content: [{ type: 'text', text: 'catalog summary' }],
              structuredContent: { matched: ['fixture-result'] },
            };
    } else {
      response.writeHead(400).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: data.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let context: BrowserContext | undefined;
  try {
    const fixture = await panel();
    context = fixture.context;
    const { ui, frame } = fixture;
    await ui.getByRole('button', { name: 'More actions', exact: true }).click();
    await ui.getByRole('menuitem', { name: 'MCP servers', exact: true }).click();
    await ui.getByRole('button', { name: 'Add MCP server', exact: true }).click();
    await ui.getByLabel('Server name', { exact: true }).fill('catalog');
    await ui.getByLabel('MCP endpoint URL', { exact: true }).fill(base + '/mcp');
    await ui.getByLabel('Authentication', { exact: true }).selectOption('bearer');
    await ui.getByLabel('Bearer token', { exact: true }).fill('fixture-secret');
    await ui.locator('.mcp-advanced > summary').click();
    await ui.getByLabel('Custom headers (JSON)', { exact: true }).fill('{"X-Workspace":"fixture"}');
    await ui.getByRole('button', { name: 'Save server', exact: true }).click();
    await ui.getByRole('button', { name: 'Manage MCP server catalog', exact: true }).click();
    await ui.getByRole('button', { name: 'Test connection', exact: true }).click();
    await expect(ui.getByText('Connected · 2 tools', { exact: true })).toBeVisible();
    await ui.getByRole('button', { name: 'Close', exact: true }).click();
    await ui.getByRole('button', { name: 'Close', exact: true }).click();
    await rpc(frame, 'settings.save', {
      provider: 'openai-compatible',
      baseURL: base + '/v1',
      model: 'test-model',
      apiKey: '',
      supportsImages: false,
      theme: 'light',
    });
    let snapshot = await rpc(frame, 'snapshot');
    await rpc(
      frame,
      'chat.start',
      'mcp-stream',
      [{ id: 'u', role: 'user', parts: [{ type: 'text', text: 'search the fixture catalog' }] }],
      snapshot.session.id,
    );
    await expect.poll(async () => (await rpc(frame, 'snapshot')).run?.status).toBe('completed');
    expect(calls).toEqual([
      { name: 'search', arguments: { query: 'fixture', labels: { team: 'test' } } },
    ]);
    expect(modelRequests[0].tools.map((tool: any) => tool.function.name)).toEqual(
      expect.arrayContaining(['Read', 'repl', 'mcp_catalog__Read', 'mcp_catalog__search']),
    );
    expect(modelRequests[0].tools.map((tool: any) => tool.function.name)).not.toContain('files');
    const schema = modelRequests[0].tools.find(
      (tool: any) => tool.function.name === 'mcp_catalog__search',
    ).function.parameters;
    expect(schema.properties.labels.additionalProperties).toEqual({ type: 'string' });
    expect(schema.required).toEqual(['query']);
    expect(
      JSON.stringify(modelRequests[1].messages.filter((message: any) => message.role === 'tool')),
    ).toContain('fixture-result');
    expect(JSON.stringify(modelRequests)).not.toContain('fixture-secret');
    snapshot = await rpc(frame, 'snapshot');
    expect(snapshot.operations[0]).toMatchObject({
      name: 'mcp_catalog__search',
      status: 'completed',
      output: { success: true },
    });
    expect(snapshot.run.tools.filter((tool: any) => tool.name.startsWith('mcp_'))).toHaveLength(2);
    const failure = await rpc(frame, 'session.new');
    await rpc(
      frame,
      'chat.start',
      'mcp-error',
      [{ id: 'error-user', role: 'user', parts: [{ type: 'text', text: 'server reports error' }] }],
      failure.session.id,
    );
    await expect.poll(async () => (await rpc(frame, 'snapshot')).run?.status).toBe('completed');
    expect((await rpc(frame, 'snapshot')).operations[0]).toMatchObject({
      status: 'failed',
      output: {
        success: false,
        error: { code: 'mcp_tool_error', details: { result: { isError: true } } },
      },
    });
    expect(JSON.stringify(modelRequests.at(-1).messages)).toContain('catalog rejected the query');
    const servers = (await mcpRpc(frame, 'mcp.list')).servers;
    await rpc(frame, 'workspace.clear', snapshot.workspace.id);
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([]);
    await mcpRpc(frame, 'mcp.save', servers);
    snapshot = await rpc(frame, 'snapshot');
    await rpc(
      frame,
      'chat.start',
      'mcp-wait',
      [{ id: 'w', role: 'user', parts: [{ type: 'text', text: 'wait for cancellation' }] }],
      snapshot.session.id,
    );
    await expect.poll(() => waiting).toBe(true);
    await rpc(frame, 'stop');
    await expect.poll(() => cancelled).toBe(true);
    await expect.poll(async () => (await rpc(frame, 'snapshot')).run?.status).toBe('interrupted');
    expect((await rpc(frame, 'snapshot')).operations[0].status).toBe('unknown');
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('OAuth discovers metadata, completes native browser PKCE flow and refreshes without reopening login', async () => {
  let base = '',
    challenge = '',
    authorized = 0,
    refreshed = 0;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, base);
    const json = (value: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      json({ resource: base + '/mcp', authorization_servers: [base] });
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      json({
        issuer: base,
        authorization_endpoint: base + '/authorize',
        token_endpoint: base + '/token',
        registration_endpoint: base + '/register',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
      });
      return;
    }
    if (url.pathname === '/authorize') {
      authorized++;
      challenge = url.searchParams.get('code_challenge')!;
      const callback = new URL(url.searchParams.get('redirect_uri')!);
      callback.searchParams.set('code', 'fixture-code');
      callback.searchParams.set('state', url.searchParams.get('state')!);
      response.writeHead(302, { Location: callback.href }).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    if (url.pathname === '/register') {
      json({ ...JSON.parse(body), client_id: 'fixture-client' });
      return;
    }
    if (url.pathname === '/token') {
      const params = new URLSearchParams(body);
      if (params.get('grant_type') === 'authorization_code') {
        expect(createHash('sha256').update(params.get('code_verifier')!).digest('base64url')).toBe(
          challenge,
        );
        expect(params.get('code')).toBe('fixture-code');
      } else {
        expect(params.get('refresh_token')).toBe('fixture-refresh');
        refreshed++;
      }
      json({
        access_token: 'fixture-access',
        token_type: 'Bearer',
        refresh_token: 'fixture-refresh',
        expires_in: 3600,
      });
      return;
    }
    if (request.headers.authorization !== 'Bearer fixture-access') {
      response
        .writeHead(401, {
          'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
        })
        .end();
      return;
    }
    if (!body) {
      response.writeHead(405).end();
      return;
    }
    const data = JSON.parse(body);
    if (data.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    json({
      jsonrpc: '2.0',
      id: data.id,
      result: data.method === 'initialize' ? initialize : { tools: [definition] },
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let context: BrowserContext | undefined;
  try {
    const fixture = await panel();
    context = fixture.context;
    await mcpRpc(fixture.frame, 'mcp.save', [
      {
        id: 'oauth',
        url: base + '/mcp',
        enabled: true,
        transport: 'http',
        auth: 'oauth',
        token: '',
        headers: {},
      },
    ]);
    await expect(mcpRpc(fixture.frame, 'mcp.test', 'oauth')).rejects.toThrow('mcp_auth_required');
    expect(authorized).toBe(0);
    const result = await mcpRpc(fixture.frame, 'mcp.authorize', 'oauth');
    expect(result.tools[0].name).toBe('mcp_oauth__search');
    expect(authorized).toBe(1);
    await fixture.worker.evaluate(
      async (key) => {
        const data = (await chrome.storage.local.get(key))[key] as Record<string, unknown>;
        await chrome.storage.local.set({ [key]: { ...data, expiresAt: 0 } });
      },
      authKey((await rpc(fixture.frame, 'snapshot')).workspace.id, 'oauth'),
    );
    expect((await mcpRpc(fixture.frame, 'mcp.test', 'oauth')).tools).toHaveLength(1);
    expect(refreshed).toBe(1);
    expect(authorized).toBe(1);
    await mcpRpc(fixture.frame, 'mcp.disconnect', 'oauth');
    await expect(mcpRpc(fixture.frame, 'mcp.test', 'oauth')).rejects.toThrow('mcp_auth_required');
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('legacy SSE discovers tools and closes its stream', async () => {
  let stream: ServerResponse | undefined,
    closed = false;
  const server = createServer(async (request, response) => {
    if (request.url === '/sse') {
      stream = response;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('event: endpoint\ndata: /messages\n\n');
      response.on('close', () => {
        closed = true;
      });
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const data = JSON.parse(body);
    response.writeHead(202).end();
    if (data.id !== undefined)
      stream?.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: data.id, result: data.method === 'initialize' ? initialize : { tools: [definition] } })}\n\n`,
      );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let context: BrowserContext | undefined;
  try {
    const fixture = await panel();
    context = fixture.context;
    await mcpRpc(fixture.frame, 'mcp.save', [
      {
        id: 'legacy',
        url: base + '/sse',
        enabled: true,
        transport: 'sse',
        auth: 'none',
        token: '',
        headers: {},
      },
    ]);
    expect((await mcpRpc(fixture.frame, 'mcp.test', 'legacy')).tools[0].name).toBe(
      'mcp_legacy__search',
    );
    await expect.poll(() => closed).toBe(true);
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('site MCP configuration controls model tools, rejects stale actions and clears only its own data', async () => {
  const requests: any[] = [];
  const authenticated: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.writeHead(405).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const data = JSON.parse(body);
    if (request.url === '/v1/chat/completions') {
      requests.push(data);
      completion(response, { role: 'assistant', content: 'Site tool check completed.' });
      return;
    }
    const site = request.url === '/mcp-a' ? 'a' : 'b';
    expect(request.headers.authorization).toBe(`Bearer site-${site}`);
    authenticated.push(site);
    if (data.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: data.id,
        result:
          data.method === 'initialize'
            ? initialize
            : {
                tools: [
                  {
                    name: `from_${site}`,
                    description: `Site ${site} fixture tool`,
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let context: BrowserContext | undefined;
  try {
    const fixture = await panel();
    context = fixture.context;
    const { frame, ui, worker } = fixture;
    await context.route(/^https:\/\/(sub\.example\.com|example\.org)\//, (route) =>
      route.fulfill({ contentType: 'text/html', body: '<title>Site scope fixture</title>' }),
    );
    const a = {
      id: 'shared',
      url: base + '/mcp-a',
      auth: 'bearer',
      token: 'site-a',
      enabled: true,
      transport: 'http',
      headers: {},
    };
    const b = { ...a, url: base + '/mcp-b', token: 'site-b' };
    await worker.evaluate(
      async (config) => chrome.storage.local.set({ 'monkeyagent:mcp:v1': [config] }),
      a,
    );
    const siteA = (await rpc(frame, 'snapshot')).workspace.id;
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([]);
    await ui.getByRole('button', { name: 'More actions', exact: true }).click();
    await ui.getByRole('menuitem', { name: 'MCP servers', exact: true }).click();
    await expect(ui.getByRole('dialog')).toContainText('apply only to example.com');
    await ui
      .getByRole('button', { name: 'Import previous configuration into example.com', exact: true })
      .click();
    await expect(ui.getByRole('region', { name: 'MCP server shared', exact: true })).toBeVisible();
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([a]);
    await ui.getByRole('button', { name: 'Close', exact: true }).click();
    await rpc(frame, 'settings.save', {
      provider: 'openai-compatible',
      baseURL: base + '/v1',
      model: 'test-model',
      apiKey: '',
      supportsImages: false,
      theme: 'light',
    });
    const run = async () => {
      const snapshot = await rpc(frame, 'session.new');
      await rpc(
        frame,
        'chat.start',
        crypto.randomUUID(),
        [
          {
            id: crypto.randomUUID(),
            role: 'user',
            parts: [{ type: 'text', text: 'Check available site tools.' }],
          },
        ],
        snapshot.session.id,
      );
      await expect.poll(async () => (await rpc(frame, 'snapshot')).run?.status).toBe('completed');
      return requests
        .at(-1)
        .tools.map((tool: any) => tool.function.name)
        .filter((name: string) => name.startsWith('mcp_'));
    };
    expect(await run()).toEqual(['mcp_shared__from_a']);
    await ui.getByRole('button', { name: 'More actions', exact: true }).click();
    await ui.getByRole('menuitem', { name: 'MCP servers', exact: true }).click();
    await ui.getByRole('button', { name: 'Manage MCP server shared', exact: true }).click();
    await context.pages()[0].goto('https://example.org/');
    await expect
      .poll(async () => (await rpc(frame, 'snapshot')).workspace.site)
      .toBe('example.org');
    await expect(ui.getByRole('dialog', { name: 'MCP servers', exact: true })).toHaveCount(0);
    const siteB = (await rpc(frame, 'snapshot')).workspace.id;
    await expect(rpc(frame, 'mcp.save', [a], siteA)).rejects.toThrow('site_scope');
    await expect(rpc(frame, 'mcp.test', 'shared', siteA)).rejects.toThrow('site_scope');
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([]);
    expect(await run()).toEqual([]);
    await mcpRpc(frame, 'mcp.save', [b]);
    expect(await run()).toEqual(['mcp_shared__from_b']);
    await rpc(frame, 'workspace.clear', siteB);
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([]);
    await context.pages()[0].goto('https://sub.example.com/');
    await expect.poll(async () => (await rpc(frame, 'snapshot')).workspace.id).toBe(siteA);
    expect((await mcpRpc(frame, 'mcp.list')).servers).toEqual([a]);
    expect(await run()).toEqual(['mcp_shared__from_a']);
    await expect(rpc(frame, 'mcp.disconnect', 'shared', siteB)).rejects.toThrow('site_scope');
    expect(authenticated).toEqual(expect.arrayContaining(['a', 'b']));
  } finally {
    await context?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
