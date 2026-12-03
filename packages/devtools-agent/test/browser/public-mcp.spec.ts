import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { instrumentPanel, rpc, mcpRpc, routeExampleSite } from './helpers';

// Public, no-auth, read-only smoke test. Official endpoint: https://docs.devin.ai/work-with-devin/deepwiki-mcp
test('public MCP tools register with the model and read a public repository', async () => {
  test.skip(process.env.MONKEYAGENT_PUBLIC_MCP !== '1', 'Opt in to the public network smoke test.');
  test.setTimeout(90000);
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const tool = requests.length === 1;
    const delta = tool
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'public-read',
              type: 'function',
              function: {
                name: 'mcp_public__read_wiki_structure',
                arguments: JSON.stringify({ repoName: 'facebook/react' }),
              },
            },
          ],
        }
      : { role: 'assistant', content: 'Public repository read completed.' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [content, finish] of [
      [delta, null],
      [{}, tool ? 'tool_calls' : 'stop'],
    ])
      response.write(
        `data: ${JSON.stringify({ id: 'public-mcp', object: 'chat.completion.chunk', created: 1, model: 'test-model', choices: [{ index: 0, delta: content, finish_reason: finish }] })}\n\n`,
      );
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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
    await page
      .frameLocator('iframe')
      .getByRole('button', { name: 'Model settings', exact: true })
      .waitFor();
    const frame = page.frames().find((frame) => frame.url().endsWith('/agent/panel.html'))!;
    await mcpRpc(frame, 'mcp.save', [
      {
        id: 'public',
        url: 'https://mcp.deepwiki.com/mcp',
        transport: 'http',
        enabled: true,
        auth: 'none',
        token: '',
        headers: {},
      },
    ]);
    await rpc(frame, 'settings.save', {
      provider: 'openai-compatible',
      baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: 'test-model',
      apiKey: '',
      supportsImages: false,
      theme: 'light',
    });
    const snapshot = await rpc(frame, 'snapshot');
    await rpc(
      frame,
      'chat.start',
      'public-stream',
      [
        {
          id: 'public-user',
          role: 'user',
          parts: [{ type: 'text', text: 'Read the public repository wiki structure.' }],
        },
      ],
      snapshot.session.id,
    );
    await expect
      .poll(async () => (await rpc(frame, 'snapshot')).run?.status, { timeout: 60000 })
      .toBe('completed');
    const result = await rpc(frame, 'snapshot');
    expect(
      requests[0].tools.some(
        (tool: any) => tool.function.name === 'mcp_public__read_wiki_structure',
      ),
    ).toBe(true);
    expect(result.operations).toHaveLength(1);
    expect(result.operations[0]).toMatchObject({
      name: 'mcp_public__read_wiki_structure',
      status: 'completed',
      output: { success: true },
    });
    expect(JSON.stringify(result.operations[0].output.value)).toContain('React');
    expect(requests).toHaveLength(2);
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
