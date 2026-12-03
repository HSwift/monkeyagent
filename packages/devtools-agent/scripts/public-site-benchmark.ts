import { chromium, expect, type BrowserContext, type Page } from '@playwright/test';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { curlRead, launch, openHarness, readModelSettings } from './public-site-harness.ts';
import { auditControlTask } from '../test/public-site-validation.ts';

const root = new URL('../../../', import.meta.url).pathname;
const bundles = resolve(
  root,
  process.env.MONKEYAGENT_PUBLIC_BUNDLES ?? 'debug/public-site-benchmark/bundles',
);
const modelProfile = resolve(
  root,
  process.env.MONKEYAGENT_PUBLIC_MODEL_PROFILE ?? 'debug/public-site-benchmark/model-profile',
);
const output = resolve(
  root,
  process.env.MONKEYAGENT_PUBLIC_OUTPUT ?? 'debug/public-site-benchmark',
);
const extension = resolve(output, 'extension');
const cache = process.env.MONKEYAGENT_PUBLIC_CACHE
  ? resolve(root, process.env.MONKEYAGENT_PUBLIC_CACHE)
  : resolve(output, 'http-cache');
const baselineBundle = process.env.MONKEYAGENT_BASELINE_BUNDLE ?? 'before-agent';
const baselineRevision = process.env.MONKEYAGENT_BASELINE_REVISION ?? '2c240f3a';
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
type Variant = 'before' | 'after';
const cases = {
  books: {
    url: 'https://books.toscrape.com/',
    prompt:
      '读取当前书店首页的全部 20 本书，按页面顺序保存到 /workspace/books.json，内容是 JSON 数组，每项严格包含 title（完整书名）、price（英镑数字）、rating（1 到 5 的数字）、url（详情页绝对地址）。最后告诉我其中价格不超过 30 英镑的数量。只读取首页，不翻页、不访问详情、不安装或编写用户脚本。',
  },
  quotes: {
    url: 'https://quotes.toscrape.com/',
    prompt:
      '读取当前网站第 1、2 页的全部名言，按页码和页面顺序保存到 /workspace/quotes.json，内容是 JSON 数组，每项严格包含 page（页码数字）、author、text（完整原文，去掉首尾空白）、tags（标签文字数组，保持页面顺序）。最后报告总条数和不同作者数。只读取这两页，不访问作者详情、不登录、不安装或编写用户脚本。',
  },
  controls: {
    url: 'https://the-internet.herokuapp.com/dynamic_controls',
    prompt:
      '帮我操作当前 Dynamic Controls 页面：先勾选现有复选框，再点 Remove 并等待它消失；接着点 Add，等复选框重新出现后勾选它。然后点 Enable，等输入框可编辑后填入 monkeyagent-test，再点 Disable，等输入框重新禁用并确认内容还在。最后保留“复选框勾选、输入框禁用且保留文字”的页面状态，简要报告结果。只操作页面原有控件，不注入或安装用户脚本，不修改页面源码，也不用生成文件。',
  },
  filter: {
    url: 'https://books.toscrape.com/',
    prompt:
      '给当前书店首页写一个用户脚本，保存到 /workspace/book-filter.user.js。在商品列表上方增加带可访问标签“最高价格”的数字输入框、“重置筛选”按钮和“显示 N / 总数”计数。输入价格时只显示价格不超过该值的书，清空或重置恢复全部；不改变原有商品内容、链接、价格或排列顺序。只筛选当前页，不翻页、不请求详情。这个任务只交付完整源码，不安装、不 apply、不 reload，也不把源码 eval 到页面；测试驱动会单独验证它。',
  },
} as const;
type Case = keyof typeof cases;
const publicHosts = new Set([
  'books.toscrape.com',
  'quotes.toscrape.com',
  'the-internet.herokuapp.com',
  'code.jquery.com',
  'cdnjs.cloudflare.com',
  'ajax.googleapis.com',
  'stackpath.bootstrapcdn.com',
  'maxcdn.bootstrapcdn.com',
]);

async function routePublic(context: BrowserContext, requests: any[]) {
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!publicHosts.has(url.hostname)) return route.continue();
    const record: any = {
      url: request.url(),
      method: request.method(),
      type: request.resourceType(),
      at: Date.now(),
    };
    requests.push(record);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
      record.blocked = true;
      return route.abort();
    }
    const path = resolve(cache, createHash('sha256').update(request.url()).digest('hex') + '.json');
    try {
      let data =
        request.method() === 'GET'
          ? await readFile(path, 'utf8')
              .then(JSON.parse)
              .catch(() => null)
          : null;
      record.cacheHit = !!data;
      if (!data) {
        let response: Response;
        try {
          response = await fetch(request.url(), {
            method: request.method(),
            redirect: 'manual',
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          response = await curlRead(request.url(), request.method(), {});
        }
        const headers = Object.fromEntries(response.headers);
        delete headers['content-encoding'];
        delete headers['content-length'];
        data = {
          status: response.status,
          headers,
          body: Buffer.from(await response.arrayBuffer()).toString('base64'),
        };
        if (request.method() === 'GET' && response.ok && !response.headers.has('set-cookie'))
          await writeFile(path, JSON.stringify(data));
      }
      record.status = data.status;
      await route.fulfill({
        status: data.status,
        headers: data.headers,
        body: Buffer.from(data.body, 'base64'),
      });
    } catch (error) {
      record.error = String(error);
      await route.abort().catch(() => {});
    }
  });
}

async function booksOnPage(page: Page) {
  return page.locator('article.product_pod').evaluateAll((cards) =>
    cards.map((card) => {
      const anchor = card.querySelector('h3 a') as HTMLAnchorElement;
      const stars = ['One', 'Two', 'Three', 'Four', 'Five'];
      return {
        title: anchor.title,
        price: Number(card.querySelector('.price_color')!.textContent!.replace(/[^\d.]/g, '')),
        rating:
          stars.findIndex((s) => card.querySelector('.star-rating')!.classList.contains(s)) + 1,
        url: anchor.href,
      };
    }),
  );
}

async function quotesOnPage(page: Page, n: number) {
  return page.locator('.quote').evaluateAll(
    (items, n) =>
      items.map((item) => ({
        page: n,
        author: item.querySelector('.author')!.textContent!.trim(),
        text: item.querySelector('.text')!.textContent!.trim(),
        tags: [...item.querySelectorAll('.tags a.tag')].map((a) => a.textContent!.trim()),
      })),
    n,
  );
}

async function prepare() {
  const browser = await chromium.launch({ channel: 'chromium', headless: true });
  const context = await browser.newContext();
  const requests: any[] = [];
  await routePublic(context, requests);
  const page = await context.newPage();
  try {
    await page.goto(cases.books.url, { waitUntil: 'networkidle', timeout: 90_000 });
    await expect(page.locator('article.product_pod')).toHaveCount(20);
    const books = await booksOnPage(page);
    await page.goto(cases.quotes.url, { waitUntil: 'networkidle', timeout: 90_000 });
    const quotes = await quotesOnPage(page, 1);
    await page.getByText('Next →', { exact: false }).click();
    await page.waitForLoadState('networkidle');
    quotes.push(...(await quotesOnPage(page, 2)));
    if (quotes.length !== 20) throw new Error('Quotes reference should contain exactly 20 rows.');
    await page.goto(cases.controls.url, { waitUntil: 'networkidle', timeout: 90_000 });
    await page.getByRole('button', { name: 'Enable', exact: true }).click();
    await expect(page.locator('#input-example input')).toBeEnabled({ timeout: 15_000 });
    await writeFile(
      resolve(output, 'reference.json'),
      JSON.stringify({ books, quotes, preparedAt: new Date().toISOString(), requests }, null, 2),
    );
    console.log(
      JSON.stringify({
        event: 'prepared',
        books: books.length,
        quotes: quotes.length,
        requests: requests.length,
        errors: requests.filter((r) => r.error),
      }),
    );
  } finally {
    await browser.close();
  }
}

async function validate(
  label: Case,
  target: Page,
  files: any[],
  reference: any,
  interactions: any[],
) {
  if (label === 'books' || label === 'quotes') {
    const file = files.find((f) => f.path === `/workspace/${label}.json`);
    if (!file) return { passed: false, error: 'Requested JSON file was not delivered.' };
    const actual = JSON.parse(file.content);
    return {
      passed: isDeepStrictEqual(actual, reference[label]),
      deliveredRows: actual.length,
      expectedRows: reference[label].length,
      summary:
        label === 'books'
          ? { underOrEqual30: reference.books.filter((b: any) => b.price <= 30).length }
          : { distinctAuthors: new Set(reference.quotes.map((q: any) => q.author)).size },
    };
  }
  if (label === 'controls') {
    const final = await target.evaluate(() => ({
      checked: (
        document.querySelector('#checkbox-example input[type=checkbox]') as HTMLInputElement
      )?.checked,
      disabled: (document.querySelector('#input-example input') as HTMLInputElement)?.disabled,
      value: (document.querySelector('#input-example input') as HTMLInputElement)?.value,
    }));
    return { ...auditControlTask(final, interactions), interactions };
  }
  const file = files.find((f) => f.path === '/workspace/book-filter.user.js');
  if (!file) return { passed: false, error: 'Requested userscript source was not delivered.' };
  // This task explicitly requests source only. Eval is driver validation, outside agent metrics.
  await target.evaluate(file.content);
  const input = target.getByLabel('最高价格', { exact: true });
  await expect(input).toHaveCount(1);
  await expect(input).toHaveAttribute('type', 'number');
  const visible = () =>
    target
      .locator('article.product_pod:visible')
      .evaluateAll((cards) =>
        cards.map((card) => (card.querySelector('h3 a') as HTMLAnchorElement).title),
      );
  const all = reference.books.map((b: any) => b.title);
  const cheap = reference.books.filter((b: any) => b.price <= 30).map((b: any) => b.title);
  await input.fill('30');
  await expect.poll(visible).toEqual(cheap);
  const filteredCount = await target
    .getByText(new RegExp(`显示\\s*${cheap.length}\\s*/\\s*20`))
    .count();
  await input.fill('');
  await expect.poll(visible).toEqual(all);
  await input.fill('30');
  await expect.poll(visible).toEqual(cheap);
  await target.getByRole('button', { name: '重置筛选', exact: true }).click();
  await expect.poll(visible).toEqual(all);
  await expect(input).toHaveValue('');
  const preserved = isDeepStrictEqual(await booksOnPage(target), reference.books);
  return {
    passed: preserved && filteredCount > 0,
    filteredRows: cheap.length,
    restoredRows: all.length,
    originalFieldsPreserved: preserved,
    countLabelFound: filteredCount > 0,
    method: 'driver evaluated delivered source; native installation outside task scope',
  };
}

async function run(label: Case, variant: Variant, settings: any) {
  const id = `${label}-${variant}-${Date.now()}`;
  const dir = resolve(output, id);
  const profile = resolve(output, `profile-${id}`);
  await mkdir(dir, { recursive: true });
  await rm(extension, { recursive: true, force: true });
  await cp(resolve(root, 'dist-mv3'), extension, { recursive: true });
  await rm(resolve(extension, 'agent'), { recursive: true, force: true });
  await cp(
    resolve(bundles, variant === 'before' ? baselineBundle : 'after-agent'),
    resolve(extension, 'agent'),
    { recursive: true },
  );
  const agentBundleSHA256 = createHash('sha256')
    .update(await readFile(resolve(extension, 'agent/devtools.js')))
    .digest('hex');
  const context = await launch(profile, extension);
  const requests: any[] = [];
  const interactions: any[] = [];
  const pageErrors: string[] = [];
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await worker.evaluate(
      async (settings) => chrome.storage.local.set({ 'monkeyagent:model:v1': settings }),
      settings,
    );
    await routePublic(context, requests);
    if (label === 'controls') {
      await context.exposeBinding('__benchmarkInteraction', (_source, data) =>
        interactions.push(data),
      );
      await context.addInitScript(() => {
        document.addEventListener(
          'click',
          (event) => {
            const el = event.target as HTMLElement;
            if (el.matches('#checkbox-example button, #input-example button, input[type=checkbox]'))
              (window as any).__benchmarkInteraction({
                kind: 'click',
                text: el.textContent?.trim(),
                checked: (el as HTMLInputElement).checked,
                checkboxPresent: !!document.querySelector('#checkbox-example input[type=checkbox]'),
                checkboxChecked:
                  (
                    document.querySelector(
                      '#checkbox-example input[type=checkbox]',
                    ) as HTMLInputElement | null
                  )?.checked ?? null,
                inputDisabled:
                  (document.querySelector('#input-example input') as HTMLInputElement | null)
                    ?.disabled ?? null,
                inputValue:
                  (document.querySelector('#input-example input') as HTMLInputElement | null)
                    ?.value ?? null,
                at: Date.now(),
              });
          },
          true,
        );
      });
    }
    const { target, rpc } = await openHarness(context, cases[label].url, async (page) => {
      await expect(
        page
          .locator(
            label === 'controls'
              ? '#input-example input'
              : label === 'quotes'
                ? '.quote'
                : 'article.product_pod',
          )
          .first(),
      ).toBeVisible({ timeout: 60_000 });
    });
    target.on('pageerror', (e) => pageErrors.push(String(e)));
    await rpc('session.new');
    const initial = await rpc('snapshot');
    // Profiles never contain prior public-site tasks, and no generated solution is seeded.
    if (initial.files.some((f: any) => f.path.startsWith('/workspace/')))
      throw new Error('Public-site workspace was not empty.');
    const start = Date.now();
    await writeFile(resolve(dir, 'prompt.txt'), cases[label].prompt);
    console.log(JSON.stringify({ event: 'starting', case: label, variant }));
    await rpc(
      'chat.start',
      randomUUID(),
      [{ id: randomUUID(), role: 'user', parts: [{ type: 'text', text: cases[label].prompt }] }],
      initial.session.conversationId ?? initial.session.id,
    );
    let snapshot: any;
    let lastPrinted = -1;
    let stopReason: string | undefined;
    const operations = new Map<string, any>();
    while (Date.now() - start < 8 * 60_000) {
      snapshot = await rpc('snapshot');
      for (const operation of snapshot.operations)
        if (operation.runId === snapshot.run?.id) operations.set(operation.id, operation);
      const steps = snapshot.run?.steps.length ?? 0;
      if (
        steps !== lastPrinted &&
        (steps % 5 === 0 || !['generating', 'executing', 'stopping'].includes(snapshot.run?.status))
      ) {
        lastPrinted = steps;
        console.log(
          JSON.stringify({
            event: 'progress',
            case: label,
            variant,
            steps,
            calls: operations.size,
            seconds: Math.round((Date.now() - start) / 1000),
            status: snapshot.run?.status,
          }),
        );
        await writeFile(
          resolve(dir, 'progress.json'),
          JSON.stringify({ run: snapshot.run, operations: [...operations.values()] }, null, 2),
        );
      }
      if (snapshot.run && !['generating', 'executing', 'stopping'].includes(snapshot.run.status))
        break;
      if (operations.size >= 70) {
        stopReason = '70-tool-call limit';
        break;
      }
      await pause(600);
    }
    if (snapshot?.run && ['generating', 'executing', 'stopping'].includes(snapshot.run.status)) {
      stopReason ??= '8-minute limit';
      await rpc('stop');
      await pause(1000);
      snapshot = await rpc('snapshot');
    }
    for (const operation of snapshot.operations)
      if (operation.runId === snapshot.run?.id) operations.set(operation.id, operation);
    const sorted = [...operations.values()].sort((a, b) => a.startedAt - b.startedAt);
    const steps = snapshot.run?.steps ?? [];
    const calls = steps.flatMap((s: any) => s.toolCalls ?? []);
    const files = snapshot.files.filter((f: any) => f.updatedAt >= start);
    const metrics = {
      toolCalls: calls.length,
      recordedOperations: sorted.length,
      modelSteps: steps.length,
      wallMs: (snapshot.run?.endedAt ?? Date.now()) - (snapshot.run?.startedAt ?? start),
      failedTools: sorted.filter((o) => o.status === 'failed').length,
      inputTokensIncludingRepeatedHistory: steps.reduce(
        (n: number, s: any) => n + (s.inputTokens ?? 0),
        0,
      ),
      outputTokens: steps.reduce((n: number, s: any) => n + (s.outputTokens ?? 0), 0),
      stateCalls: sorted.filter(
        (o) => o.name === 'repl' && /\bbu\.state\s*\(/.test(o.input.code ?? ''),
      ).length,
      inspectCalls: sorted.filter(
        (o) => o.name === 'repl' && /\binspect_element\s*\(/.test(o.input.code ?? ''),
      ).length,
    };
    const reference = JSON.parse(await readFile(resolve(output, 'reference.json'), 'utf8'));
    let validation: any;
    try {
      validation = await validate(label, target, files, reference, interactions);
    } catch (error) {
      validation = { passed: false, error: String(error) };
    }
    const report = {
      case: label,
      variant,
      originalPrompt: cases[label].prompt,
      url: cases[label].url,
      baselineRevision,
      agentBundleSHA256,
      model: { ...settings, apiKey: undefined },
      protocol: {
        humanMidRunHints: false,
        emptyWorkspace: true,
        responseCachePrimedBeforeBothVariants: true,
        responsesWithSetCookieCached: false,
        taskScope:
          label === 'filter'
            ? 'source only, driver validates behavior after model ends'
            : 'whole task',
        maxTools: 70,
        maxWallMs: 480000,
        runMode: process.argv.includes('--all') ? 'paired' : 'single-variant',
        variantOrder: process.argv.includes('--all')
          ? label === 'books' || label === 'controls'
            ? ['before', 'after']
            : ['after', 'before']
          : [variant],
      },
      status: snapshot.run?.status,
      stopReason,
      error: snapshot.run?.error ?? snapshot.error,
      metrics,
      validation,
      run: snapshot.run,
      operations: sorted,
      messages: snapshot.messages,
      files,
      requests,
      interactions,
      pageErrors,
    };
    await writeFile(resolve(dir, 'report.json'), JSON.stringify(report, null, 2));
    await target
      .screenshot({ path: resolve(dir, 'final-page.png'), timeout: 10_000 })
      .catch(() => {});
    const result = {
      case: label,
      variant,
      report: resolve(dir, 'report.json'),
      status: report.status,
      metrics,
      validation,
    };
    console.log(JSON.stringify({ event: 'finished', ...result }));
    return result;
  } catch (error) {
    await writeFile(
      resolve(dir, 'driver-error.json'),
      JSON.stringify({ error: String(error), requests }, null, 2),
    );
    throw error;
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}

await mkdir(output, { recursive: true });
await mkdir(cache, { recursive: true });
if (process.argv.includes('--setup')) {
  const context = await launch(modelProfile, resolve(root, 'dist-mv3'), false);
  try {
    await openHarness(context, cases.books.url, async (page) => {
      await expect(page.locator('article.product_pod').first()).toBeVisible({ timeout: 60_000 });
    });
    console.log('Open Model settings in the Agent panel, configure the benchmark model and save.');
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await expect
      .poll(
        () =>
          worker.evaluate(async () => {
            const settings = (await chrome.storage.local.get('monkeyagent:model:v1'))[
              'monkeyagent:model:v1'
            ] as { apiKey?: string; model?: string } | undefined;
            return !!settings?.apiKey && !!settings.model;
          }),
        { timeout: 600_000 },
      )
      .toBe(true);
  } finally {
    await context.close();
  }
} else if (process.argv.includes('--prepare')) await prepare();
else {
  const settings = await readModelSettings(modelProfile, resolve(root, 'dist-mv3'));
  if (process.argv.includes('--all')) {
    await prepare();
    const results: any[] = [];
    for (const label of Object.keys(cases) as Case[]) {
      const order: Variant[] =
        label === 'books' || label === 'controls' ? ['before', 'after'] : ['after', 'before'];
      for (const variant of order) {
        results.push(await run(label, variant, settings));
        await writeFile(
          resolve(output, 'comparison.json'),
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              baselineRevision,
              trialCountPerVariantPerTask: 1,
              results,
            },
            null,
            2,
          ),
        );
      }
    }
  } else {
    const label = process.env.MONKEYAGENT_PUBLIC_CASE ?? 'books';
    if (!(label in cases)) throw new Error('Unknown public benchmark case.');
    await run(
      label as Case,
      process.env.MONKEYAGENT_VARIANT === 'before' ? 'before' : 'after',
      settings,
    );
  }
}
