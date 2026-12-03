import { expect, it } from 'vitest';
import { validateHostCall } from '../src/repl/contracts';

it('rejects misspelled helper options and invalid argument types before dispatch', () => {
  expect(() => validateHostCall('browser.reload', [{ timeout: 1000 }])).toThrow('timeout');
  expect(() => validateHostCall('scripts.setEnabled', ['/workspace/a.js', 'false'])).toThrow(
    'scripts.setEnabled',
  );
  expect(() => validateHostCall('browser.evaluate', [{ expression: 'document.title' }])).toThrow(
    'browser.evaluate',
  );
  expect(() => validateHostCall('fs.read', ['/workspace/a.js', { limit: 0 }])).toThrow();
  expect(() => validateHostCall('toString', [])).toThrow('Unknown host method');
});

it('leaves native CDP parameters to the browser and never strips or rewrites them', () => {
  const params = {
    expression: 'document.body',
    returnByValue: false,
    serializationOptions: { serialization: 'deep', maxDepth: 2 },
    browserSpecificFutureOption: true,
  };
  const before = structuredClone(params);
  expect(() => validateHostCall('browser.send', ['Runtime.evaluate', params])).not.toThrow();
  expect(params).toEqual(before);
  expect(() => validateHostCall('browser.send', ['Page.navigate'])).not.toThrow();
});

it('validates the bounded page inspection helpers', () => {
  expect(() => validateHostCall('bu.state', [])).not.toThrow();
  expect(() => validateHostCall('bu.state', [{ max: 3000 }])).not.toThrow();
  expect(() => validateHostCall('bu.state', [{ max: 0 }])).toThrow('bu.state');
  expect(() => validateHostCall('bu.state', [{ max: 12001 }])).toThrow();
  expect(() => validateHostCall('bu.state', [{ scope: 'body' }])).toThrow();
  expect(() => validateHostCall('inspect_element', ['.dialog-heading'])).not.toThrow();
  expect(() => validateHostCall('inspect_element', ['  '])).toThrow();
  expect(() => validateHostCall('inspect_element', ['.modal', { all: true }])).toThrow();
});

it('provides local signatures for common mistakes and accepts revision-free file actions', () => {
  expect(() => validateHostCall('fs.edit', ['/workspace/a.js', 'old', 'new'])).not.toThrow();
  expect(() => validateHostCall('fs.rename', ['/workspace/a.js', '/workspace/b.js'])).not.toThrow();
  expect(() => validateHostCall('fs.read_file', ['/workspace/data.json'])).not.toThrow();
  expect(() => validateHostCall('fs.write', ['/workspace/a.js', 'x', { revision: 'v1' }])).toThrow(
    'revision STRING',
  );
  expect(() => validateHostCall('browser.evaluate', ['1', { timeout: 1000 }])).toThrow(
    'outer repl tool',
  );
  expect(() => validateHostCall('bu.click', [5])).not.toThrow();
  expect(() => validateHostCall('bu.type', [5, '', { enter: false }])).not.toThrow();
  expect(() => validateHostCall('bu.click', ['#button'])).toThrow('numeric element ID');
  expect(() =>
    validateHostCall('wait_for_element', ['#button', { state: 'enabled', timeout: 0 }]),
  ).not.toThrow();
  expect(() =>
    validateHostCall('wait_for_element', ['#button', { state: 'enabled', timeoutMs: 1000 }]),
  ).toThrow('timeout is seconds');
});
