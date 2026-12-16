import { routeExampleSite } from './helpers';
import { test, expect, chromium } from '@playwright/test';
import { createServer } from 'node:http';

test('AI SDK browser loop backs off on rate limits and continues a multi-step tool conversation', async () => {
  let calls = 0;
  const requests: any[] = [];
  const secondStepAttempts: number[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (calls === 1) {
      secondStepAttempts.push(performance.now());
      if (secondStepAttempts.length <= 2) {
        response.writeHead(secondStepAttempts.length === 1 ? 500 : 429, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
        });
        response.end(
          JSON.stringify({ error: { message: 'InternalError.Algo: [Too many requests.]' } }),
        );
        return;
      }
    }
    requests.push(JSON.parse(body));
    calls++;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Access-Control-Allow-Origin': '*',
    });
    const delta =
      calls === 1
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'file-create',
                type: 'function',
                function: {
                  name: 'Write',
                  arguments: JSON.stringify({
                    file_path: '/workspace/agent.user.js',
                    content: '// ==UserScript==\n// @name Agent Test\n// ==/UserScript==\n',
                  }),
                },
              },
            ],
          }
        : calls === 2
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: 'page-title',
                  type: 'function',
                  function: {
                    name: 'repl',
                    arguments: JSON.stringify({
                      code: 'return {title: await browser.evaluate("document.title"), screenshot: await browser.screenshot()};',
                    }),
                  },
                },
              ],
            }
          : {
              role: 'assistant',
              content:
                '已创建 agent.user.js，并读取当前网页标题。\n\n[ \\frac{\\sum\\text{通过漏洞数}}{\\sum\\text{漏洞总数}} ]',
            };
    const payload = (delta: object, finish: string | null) => ({
      id: 'completion-' + calls,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
    response.write(`data: ${JSON.stringify(payload(delta, null))}\n\n`);
    response.write(`data: ${JSON.stringify(payload({}, calls < 3 ? 'tool_calls' : 'stop'))}\n\n`);
    response.end('data: [DONE]\n\n');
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
    await routeExampleSite(context);
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const target = context.pages()[0];
    await target.goto('https://example.com');
    const tabId = (await worker.evaluate(() => chrome.tabs.query({}))).find(
      (tab) => tab.url === 'https://example.com/',
    )!.id;
    const page = await context.newPage();
    await page.goto(worker.url().replace('fixture.js', `devtools.html?tabId=${tabId}`));
    const panel = page.frameLocator('iframe');
    await panel.getByRole('button', { name: 'Model settings', exact: true }).click();
    await panel.getByLabel('API Base URL').fill(`http://127.0.0.1:${port}/v1`);
    await panel.getByLabel('Model name').fill('test-model');
    await panel.getByLabel('Model supports images and page screenshots').check();
    await panel.getByRole('button', { name: 'Save settings', exact: true }).click();
    await panel.getByRole('textbox', { name: 'Message Agent' }).fill('创建脚本并读取网页标题');
    await panel.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(panel.getByText('Completed', { exact: true })).toBeVisible({ timeout: 20000 });
    await expect(
      panel.getByText('已创建 agent.user.js，并读取当前网页标题。', { exact: true }),
    ).toBeVisible();
    expect(calls).toBe(3);
    expect(secondStepAttempts).toHaveLength(3);
    expect(secondStepAttempts[1] - secondStepAttempts[0]).toBeGreaterThanOrEqual(1950);
    expect(secondStepAttempts[2] - secondStepAttempts[1]).toBeGreaterThanOrEqual(3950);
    expect(
      requests[1].messages.some(
        (message: any) => message.role === 'tool' && message.content.includes('"success":true'),
      ),
    ).toBe(true);
    expect(
      requests[2].messages.some(
        (message: any) => message.role === 'tool' && message.content.includes('Example Domain'),
      ),
    ).toBe(true);
    expect(
      requests[2].messages
        .filter((message: any) => message.role === 'tool')
        .every((message: any) => !message.content.includes('base64')),
    ).toBe(true);
    expect(
      requests[2].messages.some(
        (message: any) =>
          message.role === 'user' &&
          Array.isArray(message.content) &&
          message.content.some(
            (part: any) =>
              part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,'),
          ),
      ),
    ).toBe(true);
    await page.reload();
    await expect(
      panel.getByText('已创建 agent.user.js，并读取当前网页标题。', { exact: true }),
    ).toBeVisible();
    const labels = panel.locator('math mfrac mtext');
    await expect(labels).toHaveText(['通过漏洞数', '漏洞总数']);
    const numerator = await labels.first().boundingBox();
    const denominator = await labels.last().boundingBox();
    expect(numerator!.y + numerator!.height).toBeLessThanOrEqual(denominator!.y);
  } finally {
    await context.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
