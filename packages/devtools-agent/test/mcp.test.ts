import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  authKey,
  loadMcpServers,
  saveMcpServers,
  validateMcpServers,
  readStored,
  writeStored,
  type McpServer,
  getMcpScope,
  clearMcpSite,
  importLegacyMcp,
  loadMcpSiteSettings,
} from '../src/mcp/settings';
import { mcpToolName } from '../src/mcp/client';
import { BrowserOAuth } from '../src/mcp/auth';

const SITE = 'site:example.com';

const server = (): McpServer => ({
  id: 'catalog',
  url: 'https://mcp.example.com/mcp',
  transport: 'http',
  enabled: true,
  auth: 'none',
  token: '',
  headers: {},
});
beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it('validates endpoint, names, authentication and custom headers before persisting', async () => {
  const config = server();
  await saveMcpServers(SITE, [config]);
  expect(await loadMcpServers(SITE)).toEqual([config]);
  for (const invalid of [
    { ...config, id: 'Bad name' },
    { ...config, url: 'file:///tmp/mcp' },
    { ...config, url: 'https://user:secret@example.com/mcp' },
    { ...config, auth: 'bearer', token: '' },
    { ...config, headers: { Authorization: 'a\r\nb' } },
    { ...config, auth: 'oauth', headers: { authorization: 'Bearer wrong-mode' } },
  ])
    await expect(saveMcpServers(SITE, [invalid as McpServer])).rejects.toMatchObject({
      code: 'invalid_mcp',
    });
  expect(() => validateMcpServers([config, config])).toThrow('unique');
  expect(await loadMcpServers(SITE)).toEqual([config]);
});

it('preserves authorization when toggled but removes it when the endpoint changes or server is removed', async () => {
  const config = { ...server(), auth: 'oauth' as const };
  await saveMcpServers(SITE, [config]);
  await writeStored(authKey(SITE, config.id), { tokens: { access_token: 'private-test-token' } });
  await saveMcpServers(SITE, [{ ...config, enabled: false }]);
  expect(await readStored(authKey(SITE, config.id))).toBeDefined();
  await saveMcpServers(SITE, [{ ...config, url: 'https://other.example.com/mcp' }]);
  expect(await readStored(authKey(SITE, config.id))).toBeUndefined();
  await writeStored(authKey(SITE, config.id), { tokens: {} });
  await saveMcpServers(SITE, []);
  expect(await readStored(authKey(SITE, config.id))).toBeUndefined();
});

it('uses stable provider-compatible tool names without overriding local tools or colliding on sanitization', () => {
  expect(mcpToolName('catalog', 'Read')).toBe('mcp_catalog__Read');
  const names = ['read.doc', 'read/doc', 'read_doc', '搜索文档', 'a'.repeat(100)].map((name) =>
    mcpToolName('catalog', name),
  );
  expect(new Set(names).size).toBe(names.length);
  expect(names.every((name) => /^[a-zA-Z0-9_-]{1,64}$/.test(name))).toBe(true);
  expect(mcpToolName('catalog', 'read.doc')).toBe(names[0]);
});

it('requires explicit interactive authorization and rejects mismatched callback state', async () => {
  const config = { ...server(), auth: 'oauth' as const };
  const launch = vi.fn(async () => 'https://extension.chromiumapp.org/mcp?code=test&state=wrong');
  vi.stubGlobal('chrome', {
    identity: {
      getRedirectURL: () => 'https://extension.chromiumapp.org/mcp',
      launchWebAuthFlow: launch,
    },
  });
  await saveMcpServers(SITE, [config]);
  const scope = await getMcpScope(SITE, config);
  const passive = new BrowserOAuth(scope, config, false, fetch);
  await expect(
    passive.redirectToAuthorization(new URL('https://auth.example.com/authorize')),
  ).rejects.toMatchObject({ code: 'mcp_auth_required' });
  expect(launch).not.toHaveBeenCalled();
  const active = new BrowserOAuth(scope, config, true, fetch);
  await active.saveState('expected');
  await expect(
    active.redirectToAuthorization(new URL('https://auth.example.com/authorize')),
  ).rejects.toMatchObject({ code: 'mcp_oauth' });
  expect(active.callback).toBeUndefined();
  await expect(active.codeVerifier()).rejects.toMatchObject({ code: 'mcp_oauth' });
});

it('isolates same-named servers and OAuth credentials between sites', async () => {
  const otherSite = 'site:example.org';
  const a = { ...server(), auth: 'oauth' as const };
  const b = { ...a, url: 'https://other.example.com/mcp' };
  await saveMcpServers(SITE, [a]);
  await saveMcpServers(otherSite, [b]);
  const first = new BrowserOAuth(await getMcpScope(SITE, a), a, false, fetch);
  const second = new BrowserOAuth(await getMcpScope(otherSite, b), b, false, fetch);
  await first.saveTokens({ access_token: 'site-a-token', token_type: 'Bearer' });
  await second.saveTokens({ access_token: 'site-b-token', token_type: 'Bearer' });
  expect(await loadMcpServers(SITE)).toEqual([a]);
  expect(await loadMcpServers(otherSite)).toEqual([b]);
  expect((await first.tokens())?.access_token).toBe('site-a-token');
  expect((await second.tokens())?.access_token).toBe('site-b-token');
  await clearMcpSite(SITE);
  expect(await loadMcpServers(SITE)).toEqual([]);
  expect(await loadMcpServers(otherSite)).toEqual([b]);
  expect((await second.tokens())?.access_token).toBe('site-b-token');
});

it('clears site credentials and rejects late OAuth writes even when the same server is re-added', async () => {
  const config = { ...server(), auth: 'oauth' as const };
  await saveMcpServers(SITE, [config]);
  const original = await getMcpScope(SITE, config);
  const pending = new BrowserOAuth(original, config, false, fetch);
  await pending.saveTokens({ access_token: 'old-token', token_type: 'Bearer' });
  await writeStored(authKey(SITE, 'orphan'), { tokens: { access_token: 'orphan-token' } });
  await writeStored('monkeyagent:model:v1', { model: 'keep-model' });
  await clearMcpSite(SITE);
  expect(await readStored(authKey(SITE, config.id))).toBeUndefined();
  expect(await readStored(authKey(SITE, 'orphan'))).toBeUndefined();
  await expect(
    pending.saveTokens({ access_token: 'late-token', token_type: 'Bearer' }),
  ).rejects.toMatchObject({ code: 'mcp_context_changed' });
  await saveMcpServers(SITE, [config]);
  expect((await getMcpScope(SITE, config)).generation).not.toBe(original.generation);
  await expect(
    pending.saveTokens({ access_token: 'late-token', token_type: 'Bearer' }),
  ).rejects.toMatchObject({ code: 'mcp_context_changed' });
  expect(await readStored(authKey(SITE, config.id))).toBeUndefined();
  expect(await readStored('monkeyagent:model:v1')).toEqual({ model: 'keep-model' });
});

it('keeps previous global configuration inactive until explicitly moved to a single site', async () => {
  const config = { ...server(), auth: 'oauth' as const };
  const credentials = { tokens: { access_token: 'legacy-token', token_type: 'Bearer' } };
  await writeStored('monkeyagent:mcp:v1', [config]);
  await writeStored(`monkeyagent:mcp-auth:v1:${config.id}`, credentials);
  expect((await loadMcpSiteSettings(SITE)).legacyAvailable).toBe(true);
  expect(await loadMcpServers(SITE)).toEqual([]);
  expect(await loadMcpServers('site:example.org')).toEqual([]);
  expect((await importLegacyMcp(SITE)).servers).toEqual([config]);
  expect(await readStored(authKey(SITE, config.id))).toEqual(credentials);
  expect(await readStored('monkeyagent:mcp:v1')).toBeUndefined();
  expect(await readStored(`monkeyagent:mcp-auth:v1:${config.id}`)).toBeUndefined();
  expect(await loadMcpServers('site:example.org')).toEqual([]);
  await expect(importLegacyMcp('site:example.org')).rejects.toMatchObject({ code: 'not_found' });
});
