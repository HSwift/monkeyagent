import { chromium, expect, type BrowserContext, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { targetSession } from '../test/browser/helpers.ts';

export async function curlRead(
  url: string,
  method: string,
  headers: Record<string, string>,
): Promise<Response> {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method))
    throw new Error('Read transport rejects writes.');
  const quote = (value: string) =>
    '"' +
    value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n') +
    '"';
  // Credentials go to curl's stdin, never process arguments or a settings file.
  const config = [
    `url = ${quote(url)}`,
    `request = ${quote(method)}`,
    ...Object.entries(headers)
      .filter(
        ([key]) =>
          !['accept-encoding', 'connection', 'transfer-encoding'].includes(key.toLowerCase()),
      )
      .map(([key, value]) => `header = ${quote(key + ': ' + value)}`),
  ].join('\n');
  const data = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      'curl',
      [
        '--silent',
        '--show-error',
        '--max-time',
        '60',
        '--include',
        '--compressed',
        '--config',
        '-',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 128 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(Buffer.concat(chunks))
        : reject(new Error('curl read transport exited with code ' + code)),
    );
    child.stdin.end(config + '\n');
  });
  let offset = 0;
  for (;;) {
    const end = data.indexOf('\r\n\r\n', offset);
    if (end < 0) throw new Error('Read transport returned incomplete HTTP headers.');
    const lines = data.subarray(offset, end).toString('latin1').split('\r\n');
    const status = Number(lines.shift()?.match(/^HTTP\/\S+\s+(\d+)/)?.[1]);
    offset = end + 4;
    if (status >= 100 && status < 200) continue;
    if (!status) throw new Error('Read transport returned an invalid HTTP status.');
    const resultHeaders = new Headers();
    for (const line of lines) {
      const split = line.indexOf(':');
      if (
        split > 0 &&
        !['content-encoding', 'content-length', 'transfer-encoding'].includes(
          line.slice(0, split).toLowerCase(),
        )
      )
        resultHeaders.append(line.slice(0, split), line.slice(split + 1).trim());
    }
    return new Response(
      method === 'HEAD' || [204, 205, 304].includes(status)
        ? null
        : new Uint8Array(data.subarray(offset)),
      { status, headers: resultHeaders },
    );
  }
}

export async function launch(profile: string, extension: string, headless = true, devtools = true) {
  return chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless,
    viewport: { width: 1440, height: 1000 },
    args: [
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
      ...(devtools ? ['--auto-open-devtools-for-tabs'] : []),
    ],
  });
}

export async function readModelSettings(profileDir: string, extension: string) {
  const context = await launch(profileDir, extension, true, false);
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const settings = (await worker.evaluate(
      async () => (await chrome.storage.local.get('monkeyagent:model:v1'))['monkeyagent:model:v1'],
    )) as { apiKey: string; model: string; [key: string]: unknown } | undefined;
    if (!settings?.apiKey || !settings.model)
      throw new Error(
        'Configure the isolated public benchmark model profile with test:public-sites --setup first.',
      );
    return settings;
  } finally {
    await context.close();
  }
}

export async function openHarness(
  context: BrowserContext,
  targetUrl: string,
  ready: (page: Page) => Promise<void>,
) {
  const target = context.pages()[0];
  await target.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  await ready(target);
  const rootSession = await context.browser()!.newBrowserCDPSession();
  let controllerId: string | undefined;
  let inspectorId: string | undefined;
  await expect
    .poll(async () => {
      const targets = (await rootSession.send('Target.getTargets')).targetInfos;
      controllerId = targets.find(
        (t) => t.url.startsWith('chrome-extension://') && t.url.endsWith('/agent/devtools.html'),
      )?.targetId;
      inspectorId = targets.find(
        (t) => t.url.startsWith('devtools://') && t.title.includes(new URL(targetUrl).host),
      )?.targetId;
      return !!controllerId && !!inspectorId;
    })
    .toBe(true);
  const controller = await targetSession(rootSession, controllerId!);
  const evaluate = async <T = any>(expression: string): Promise<T> =>
    (
      await controller.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
    ).result.value;
  // Test-only transport instrumentation, before the real panel's first onShown.
  // Normal panel traffic still travels through its original MessageChannel.
  await evaluate(`(() => {
    const pending = new Map(); const Native = window.MessageChannel;
    window.MessageChannel = class extends Native {
      constructor() { super(); const port = this.port1; window.__replayPort = port;
        const send = port.postMessage.bind(port);
        port.postMessage = (packet, ...rest) => {
          const resolve = packet.type === 'response' && pending.get(packet.id);
          if (resolve) { pending.delete(packet.id); resolve(packet); } else send(packet, ...rest);
        };
      }
    };
    window.__replayRPC = (method, args) => new Promise((resolve, reject) => {
      const id = 'replay-' + crypto.randomUUID();
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('RPC timeout: ' + method)); }, 90000);
      pending.set(id, packet => { clearTimeout(timer); packet.error ? reject(new Error(JSON.stringify(packet.error))) : resolve(packet.result); });
      window.__replayPort.onmessage({data:{type:'request',id,method,args}});
    });
  })()`);
  const inspector = await targetSession(rootSession, inspectorId!);
  await expect
    .poll(
      async () =>
        (
          await inspector.send('Runtime.evaluate', {
            expression: `(async()=>{const UI=await import('./ui/legacy/legacy.js');const view=UI.InspectorView.InspectorView.instance();const id=view.tabbedPane.tabIds().find(id=>id.endsWith('Agent'));if(!id)return false;await view.showPanel(id);return true;})()`,
            awaitPromise: true,
            returnByValue: true,
          })
        ).result.value,
    )
    .toBe(true);
  await expect.poll(() => evaluate(`!!window.__replayPort?.onmessage`)).toBe(true);
  const rpc = <T = any>(method: string, ...args: unknown[]) =>
    evaluate<T>(`window.__replayRPC(${JSON.stringify(method)},${JSON.stringify(args)})`);
  await rpc('snapshot');
  return { target, rpc, evaluate, rootSession };
}
