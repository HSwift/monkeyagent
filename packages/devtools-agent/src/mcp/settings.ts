import { AgentError } from '../protocol/errors';

export interface McpServer {
  id: string;
  url: string;
  transport: 'http' | 'sse';
  enabled: boolean;
  auth: 'none' | 'bearer' | 'oauth';
  token: string;
  headers: Record<string, string>;
}

const LEGACY_KEY = 'monkeyagent:mcp:v1';
const legacyAuthKey = (id: string) => `monkeyagent:mcp-auth:v1:${id}`;
function scopeKey(siteId: string) {
  if (typeof siteId !== 'string' || !siteId.startsWith('site:') || siteId.length <= 5)
    throw new AgentError('site_scope', 'A site workspace is required for MCP settings.');
  return encodeURIComponent(siteId);
}
const settingsKey = (siteId: string) => `monkeyagent:mcp:v2:${scopeKey(siteId)}`;
const authPrefix = (siteId: string) => `monkeyagent:mcp-auth:v2:${scopeKey(siteId)}:`;
export const authKey = (siteId: string, id: string) => `${authPrefix(siteId)}${id}`;
export interface McpScope {
  siteId: string;
  generation: string;
}
interface StoredSettings {
  generation: string;
  servers: McpServer[];
}
export interface McpSiteSettings {
  siteId: string;
  servers: McpServer[];
  legacyAvailable: boolean;
}

export async function withMcpSettingsLock<T>(siteId: string, run: () => Promise<T>) {
  const key = settingsKey(siteId);
  return navigator.locks ? navigator.locks.request(key, run) : run();
}

export async function readStored<T>(key: string): Promise<T | undefined> {
  if (globalThis.chrome?.storage?.local) return (await chrome.storage.local.get(key))[key] as T;
  const value = localStorage.getItem(key);
  return value ? JSON.parse(value) : undefined;
}
export async function writeStored(key: string, value: unknown) {
  if (globalThis.chrome?.storage?.local) {
    if (value === undefined) await chrome.storage.local.remove(key);
    else await chrome.storage.local.set({ [key]: value });
  } else if (value === undefined) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify(value));
}
export async function loadMcpServers(siteId: string): Promise<McpServer[]> {
  return (await readStored<StoredSettings>(settingsKey(siteId)))?.servers ?? [];
}
export async function loadMcpSiteSettings(siteId: string): Promise<McpSiteSettings> {
  return {
    siteId,
    servers: await loadMcpServers(siteId),
    legacyAvailable: !!(await readStored<McpServer[]>(LEGACY_KEY))?.length,
  };
}
export async function getMcpScope(siteId: string, server: McpServer): Promise<McpScope> {
  const stored = await readStored<StoredSettings>(settingsKey(siteId));
  const current = stored?.servers.find((entry) => entry.id === server.id);
  if (!stored || !current || current.url !== server.url || current.auth !== server.auth)
    throw new AgentError(
      'mcp_context_changed',
      'MCP configuration changed. Reopen this site’s MCP settings.',
    );
  return { siteId, generation: stored.generation };
}
export async function assertMcpScope(scope: McpScope, server: McpServer) {
  const current = await getMcpScope(scope.siteId, server);
  if (current.generation !== scope.generation)
    throw new AgentError(
      'mcp_context_changed',
      'Site MCP data was cleared. Authorize the current configuration again.',
    );
}
export function validateMcpServers(servers: McpServer[]) {
  if (!Array.isArray(servers) || servers.length > 20)
    throw new AgentError('invalid_mcp', 'Configure at most 20 MCP servers.');
  const ids = new Set<string>();
  for (const server of servers) {
    if (!server || typeof server.id !== 'string' || typeof server.url !== 'string')
      throw new AgentError('invalid_mcp', 'MCP servers need a name and endpoint URL.');
    if (!/^[a-z][a-z0-9_-]{0,23}$/.test(server.id) || ids.has(server.id))
      throw new AgentError(
        'invalid_mcp',
        'Use unique server names: 1–24 lowercase letters, digits, _ or -, starting with a letter.',
      );
    ids.add(server.id);
    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      throw new AgentError('invalid_mcp', 'Enter a valid MCP endpoint URL.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw new AgentError(
        'invalid_mcp',
        'MCP endpoints must use HTTP(S), without URL userinfo or fragments.',
      );
    if (
      !['http', 'sse'].includes(server.transport) ||
      !['none', 'bearer', 'oauth'].includes(server.auth) ||
      typeof server.enabled !== 'boolean' ||
      typeof server.token !== 'string'
    )
      throw new AgentError('invalid_mcp', 'Invalid MCP transport or authentication settings.');
    if (!server.headers || typeof server.headers !== 'object' || Array.isArray(server.headers))
      throw new AgentError('invalid_mcp', 'Headers must be a JSON object of string values.');
    for (const [name, value] of Object.entries(server.headers))
      if (
        typeof value !== 'string' ||
        /[\r\n]/.test(name + value) ||
        !/^[!#$%&'*+.^_`|~\da-z-]+$/i.test(name)
      )
        throw new AgentError('invalid_mcp', 'Invalid HTTP header.');
    if (server.auth === 'bearer' && (!server.token.trim() || /[\r\n]/.test(server.token)))
      throw new AgentError('invalid_mcp', 'A bearer token is required.');
    if (
      server.auth !== 'none' &&
      Object.keys(server.headers).some((name) => name.toLowerCase() === 'authorization')
    )
      throw new AgentError(
        'invalid_mcp',
        'Set Authorization through the selected authentication mode, or use None with custom headers.',
      );
  }
}
export async function saveMcpServers(siteId: string, servers: McpServer[]) {
  validateMcpServers(servers);
  await withMcpSettingsLock(siteId, async () => {
    const previous = await readStored<StoredSettings>(settingsKey(siteId));
    for (const old of previous?.servers ?? []) {
      const next = servers.find((server) => server.id === old.id);
      if (!next || next.url !== old.url || next.auth !== old.auth)
        await writeStored(authKey(siteId, old.id), undefined);
    }
    await writeStored(settingsKey(siteId), {
      generation: previous?.generation ?? crypto.randomUUID(),
      servers,
    });
  });
}

export async function clearMcpSite(siteId: string) {
  await withMcpSettingsLock(siteId, async () => {
    const keys = globalThis.chrome?.storage?.local
      ? await chrome.storage.local.getKeys()
      : Object.keys(localStorage);
    const remove = keys.filter(
      (key) => key === settingsKey(siteId) || key.startsWith(authPrefix(siteId)),
    );
    if (globalThis.chrome?.storage?.local) await chrome.storage.local.remove(remove);
    else for (const key of remove) localStorage.removeItem(key);
  });
}

export async function forgetMcpAuthorization(siteId: string, id: string) {
  await withMcpSettingsLock(siteId, () => writeStored(authKey(siteId, id), undefined));
}

/** Old global configuration is inactive until explicitly moved to one chosen site. */
export async function importLegacyMcp(siteId: string) {
  const move = () =>
    withMcpSettingsLock(siteId, async () => {
      if ((await loadMcpServers(siteId)).length)
        throw new AgentError(
          'conflict',
          'Import previous configuration into a site with no MCP servers.',
        );
      const servers = await readStored<McpServer[]>(LEGACY_KEY);
      if (!servers?.length)
        throw new AgentError('not_found', 'No previous MCP configuration remains to import.');
      validateMcpServers(servers);
      for (const server of servers) {
        const credentials = await readStored(legacyAuthKey(server.id));
        if (credentials !== undefined) await writeStored(authKey(siteId, server.id), credentials);
      }
      await writeStored(settingsKey(siteId), { generation: crypto.randomUUID(), servers });
      for (const server of servers) {
        await writeStored(legacyAuthKey(server.id), undefined);
      }
      await writeStored(LEGACY_KEY, undefined);
    });
  if (navigator.locks) await navigator.locks.request('monkeyagent:mcp-legacy-import', move);
  else await move();
  return loadMcpSiteSettings(siteId);
}
