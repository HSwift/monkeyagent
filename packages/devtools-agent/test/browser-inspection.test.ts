import { expect, it } from 'vitest';
import { formatPageState, type AXNode } from '../src/browser/inspection';

const node = (nodeId: string, role: string, name = '', rest: Partial<AXNode> = {}): AXNode => ({
  nodeId,
  role: { value: role },
  name: { value: name },
  ...rest,
});
const info = { url: 'https://example.com/jobs', title: 'Jobs' };

it('shows the current dialog with real DOM IDs, values and states, omitting duplicate labels and background', () => {
  const nodes = [
    node('root', 'RootWebArea', '', { childIds: ['nav', 'main', 'dialog'] }),
    node('nav', 'link', 'Noise', { parentId: 'root', backendDOMNodeId: 8 }),
    node('main', 'main', '', { parentId: 'root', childIds: ['background'] }),
    node('background', 'StaticText', 'Background report', { parentId: 'main' }),
    node('dialog', 'dialog', 'Job 123', {
      parentId: 'root',
      childIds: ['wrap'],
      properties: [{ name: 'modal', value: { value: true } }],
    }),
    node('wrap', 'generic', '', {
      parentId: 'dialog',
      ignored: true,
      childIds: ['heading', 'input', 'button', 'check'],
    }),
    node('heading', 'heading', 'Job 123', { parentId: 'wrap', childIds: ['headingText'] }),
    node('headingText', 'StaticText', 'Job 123', { parentId: 'heading' }),
    node('input', 'textbox', 'Cluster', {
      parentId: 'wrap',
      backendDOMNodeId: 1234,
      value: { value: 'demo-region' },
    }),
    node('button', 'button', 'Export', {
      parentId: 'wrap',
      backendDOMNodeId: 5678,
      childIds: ['buttonText'],
      properties: [{ name: 'disabled', value: { value: true } }],
    }),
    node('buttonText', 'StaticText', 'Export', { parentId: 'button' }),
    node('check', 'checkbox', 'Selected', {
      parentId: 'wrap',
      backendDOMNodeId: 7777,
      properties: [{ name: 'checked', value: { value: false } }],
    }),
  ];
  const view = formatPageState(nodes, info);
  expect(view).toContain('[scope] dialog "Job 123"');
  expect(view).toContain('[1234] textbox "Cluster" = "demo-region"');
  expect(view).toContain('[5678] button "Export" disabled');
  expect(view).toContain('[7777] checkbox "Selected" unchecked');
  expect(view).not.toContain('Noise');
  expect(view).not.toContain('Background report');
  expect(view.split('\n').filter((line) => line === 'Job 123' || line === 'Export')).toEqual([]);
});

it('ignores hidden dialogs while retaining meaningful descendants of ignored layout wrappers', () => {
  const view = formatPageState(
    [
      node('root', 'RootWebArea', '', { childIds: ['hidden', 'main'] }),
      node('hidden', 'dialog', 'Hidden success', {
        parentId: 'root',
        ignored: true,
        ignoredReasons: [{ name: 'ariaHiddenSubtree' }],
        childIds: ['fake'],
      }),
      node('fake', 'StaticText', 'Success banner', { parentId: 'hidden' }),
      node('main', 'main', '', { parentId: 'root', childIds: ['wrapper'] }),
      node('wrapper', 'generic', '', { parentId: 'main', ignored: true, childIds: ['text'] }),
      node('text', 'StaticText', 'Actual report', { parentId: 'wrapper' }),
    ],
    info,
  );
  expect(view).toContain('[scope] main');
  expect(view).toContain('Actual report');
  expect(view).not.toContain('Success banner');
});

it('keeps previews within the existing output budget and truncates Unicode without breaking surrogate pairs', () => {
  const children = Array.from({ length: 200 }, (_, i) =>
    node(String(i), 'StaticText', `${i} ${'报告😀'.repeat(150)}`, { parentId: 'root' }),
  );
  const view = formatPageState(
    [node('root', 'RootWebArea', '', { childIds: children.map((n) => n.nodeId) }), ...children],
    info,
    12000,
  );
  expect(new TextEncoder().encode(JSON.stringify(view)).length).toBeLessThanOrEqual(7000);
  expect(view).toContain('[more]');
  expect(view).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
  );
});

it('reports empty semantic content with the page identity and a focused inspection fallback', () => {
  const view = formatPageState([node('root', 'RootWebArea')], info);
  expect(view).toContain('Jobs | https://example.com/jobs');
  expect(view).toContain('[empty]');
  expect(view).toContain('inspect_element(selector)');
});
