import { z } from 'zod';
import { AgentError } from '../protocol/errors';
import { httpRequestSchema } from '../http/client';

const text = z.string();
const id = text.min(1);
const timeoutMs = z.number().int().min(1).max(60000).optional();
const navigation = z
  .strictObject({ waitUntil: z.enum(['domcontentloaded', 'load']).optional(), timeoutMs })
  .optional();
const contracts: Record<string, z.ZodType> = {
  'runtime.sleep': z.tuple([z.number().min(0).max(60000)]),
  'bu.state': z.tuple([
    z.strictObject({ max: z.number().int().min(200).max(12000).optional() }).optional(),
  ]),
  'bu.click': z.tuple([z.number().int().positive()]),
  'bu.type': z.tuple([
    z.number().int().positive(),
    text.max(20000),
    z.strictObject({ enter: z.boolean().optional() }).optional(),
  ]),
  inspect_element: z.tuple([text.trim().min(1).max(2000)]),
  wait_for_element: z.tuple([
    text.trim().min(1).max(2000),
    z
      .strictObject({
        state: z
          .enum([
            'attached',
            'detached',
            'visible',
            'hidden',
            'enabled',
            'disabled',
            'checked',
            'unchecked',
          ])
          .optional(),
        timeout: z.number().min(0).max(60).optional(),
      })
      .optional(),
  ]),
  'http.request': httpRequestSchema,
  'networks.status': z.tuple([]),
  'networks.getHAR': z.tuple([]),
  'networks.list': z.tuple([
    z
      .strictObject({
        urlFilter: text.max(8192).optional(),
        methods: z.array(id.max(64)).max(32).optional(),
        types: z.array(id.max(64)).max(32).optional(),
        statusCodes: z.array(z.number().int().min(0).max(999)).max(1000).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .optional(),
  ]),
  'networks.get': z.tuple([id]),
  'networks.requestBody': z.tuple([id]),
  'networks.responseBody': z.tuple([
    id,
    z
      .strictObject({
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(64000).optional(),
      })
      .optional(),
  ]),
  'fs.list': z.tuple([text.optional()]),
  'fs.read': z.tuple([
    id,
    z
      .strictObject({
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(64000).optional(),
      })
      .optional(),
  ]),
  'fs.read_file': z.tuple([id]),
  'fs.read_range': z.tuple([
    id,
    z
      .strictObject({
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(64000).optional(),
      })
      .optional(),
  ]),
  'fs.write': z.tuple([id, text, id.optional()]),
  'fs.edit': z.tuple([id, text.min(1), text, id.optional()]),
  'fs.remove': z.tuple([id, id.optional()]),
  'fs.rename': z.tuple([id, id, id.optional()]),
  'fs.search': z.tuple([text, text.optional()]),
  'browser.connect': z.tuple([]),
  'browser.disconnect': z.tuple([]),
  'browser.evaluate': z.tuple([
    text,
    z.strictObject({ contextId: z.number().int().optional(), sessionId: id.optional() }).optional(),
  ]),
  // Validate only the transport envelope. CDP parameter fields belong to the browser.
  'browser.send': z.tuple([id, z.record(text, z.unknown()).optional(), id.optional()]),
  'browser.contexts': z.tuple([]),
  'browser.events': z.tuple([
    z
      .strictObject({
        after: z.number().int().min(0).optional(),
        methods: z.array(id).optional(),
        limit: z.number().int().min(1).max(200).optional(),
        tail: z.boolean().optional(),
      })
      .optional(),
  ]),
  'browser.waitForEvent': z.tuple([
    id,
    z.strictObject({ timeoutMs, sessionId: id.optional() }).optional(),
  ]),
  'browser.reload': z.tuple([navigation]),
  'browser.navigate': z.tuple([id, navigation]),
  'browser.screenshot': z.tuple([
    z.strictObject({ format: z.enum(['png', 'jpeg']).optional() }).optional(),
  ]),
  'browser.responseBody': z.tuple([id, id.optional()]),
  'browser.verify': z.tuple([id, text.min(1)]),
  'scripts.list': z.tuple([]),
  'scripts.import': z.tuple([id, id]),
  'scripts.apply': z.tuple([id]),
  'scripts.status': z.tuple([id]),
  'scripts.setEnabled': z.tuple([id, z.boolean()]),
  'scripts.verify': z.tuple([id, text.min(1)]),
};

const signatures: Record<string, string> = {
  'bu.state':
    'await bu.state({max:3000}); IDs are backendDOMNodeIds for bu.click/type. Use a focused DOM query for bulk data; a preview may be shortened.',
  'bu.click':
    'await bu.click(id); id is a numeric element ID from bu.state() or wait_for_element().',
  'bu.type':
    'await bu.type(id, text, {enter:false}); replaces input/textarea text; empty text clears it.',
  wait_for_element:
    'await wait_for_element(selector, {state:"visible",timeout:10}); timeout is seconds; states: attached/detached/visible/hidden/enabled/disabled/checked/unchecked. Check .matched; .id is usable by bu.click/type.',
  'fs.read_file':
    'await fs.read_file(path) returns complete TEXT, up to 64000 characters. JSON.parse(await fs.read_file(path)).',
  'fs.read':
    'await fs.read(path,{offset:0,limit:2000}) returns {content,revision,...}, NOT text. Prefer fs.read_file(path) for whole text, or fs.read_range(path,{offset,limit}) for 0-based character ranges.',
  'fs.read_range':
    'await fs.read_range(path,{offset:0,limit:2000}) returns {content,offset,totalLength,truncated,revision}. offset/limit count characters, not lines.',
  'fs.write':
    'await fs.write(path,text); reads/writes share automatic revision tracking with Read/Write/Edit. Read existing files first. Optional legacy third argument is a revision STRING, not an options object.',
  'fs.edit':
    'await fs.edit(path,old_string,new_string); read first; exactly one match. Revisions are tracked automatically.',
  'fs.remove': 'await fs.remove(path); read first; revisions are tracked automatically.',
  'fs.rename':
    'await fs.rename(path,to); read first; destination must not exist; revisions are tracked automatically.',
  'browser.evaluate':
    'return await browser.evaluate(expression, {contextId,sessionId}); returns the page value directly. No timeout option here: set timeout in the outer repl tool (milliseconds). Save cross-call data in state, e.g. state.rows = await browser.evaluate(expression).',
  'browser.reload':
    'await browser.reload({waitUntil:"domcontentloaded",timeoutMs:15000}); timeoutMs is milliseconds.',
  'browser.navigate':
    'await browser.navigate(url,{waitUntil:"domcontentloaded",timeoutMs:15000}); timeoutMs is milliseconds.',
  'scripts.verify':
    'await scripts.verify(path, booleanExpression); only for a current installed userscript. Data-only tasks compare data directly; no installation is needed.',
};

export function validateHostCall(method: string, args: unknown[]) {
  const contract = Object.hasOwn(contracts, method) ? contracts[method] : undefined;
  if (!contract) throw new AgentError('unknown_host_method', `Unknown host method: ${method}.`);
  const result = contract.safeParse(args);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 4)
      .map(
        (issue) =>
          `args${issue.path.map((key) => `[${JSON.stringify(key)}]`).join('')}: ${issue.message}`,
      )
      .join('; ');
    throw new AgentError(
      'invalid_input',
      `${method}: ${issues}. ${signatures[method] ?? 'See /docs/agent-guide.md for this API.'}`,
    );
  }
}
