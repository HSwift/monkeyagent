import {
  createMCPClient,
  type MCPClient,
  type ListToolsResult,
  type CallToolResult,
  UnauthorizedError,
} from '@ai-sdk/mcp';
import { dynamicTool, jsonSchema, type ToolSet } from 'ai';
import type { ToolResult } from '../protocol/types';
import { AgentError, errorData } from '../protocol/errors';
import { createRedactor } from '../debug/redact';
import { BrowserOAuth, withMcpAuthLock } from './auth';
import { authKey, getMcpScope, readStored, validateMcpServers, type McpServer } from './settings';

export function mcpToolName(server: string, name: string) {
  const prefix = `mcp_${server}__`;
  const clean = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (clean === name && prefix.length + name.length <= 64) return prefix + name;
  let hash = 2166136261;
  for (const character of name) hash = Math.imul(hash ^ character.charCodeAt(0), 16777619);
  return (
    prefix +
    clean.slice(0, 64 - prefix.length - 9) +
    '_' +
    (hash >>> 0).toString(16).padStart(8, '0')
  );
}

async function discoverTools(client: MCPClient): Promise<ListToolsResult> {
  const definitions = await client.listTools();
  const tools = [...definitions.tools];
  let cursor = definitions.nextCursor;
  const seen = new Set<string>();
  while (cursor !== undefined) {
    if (seen.has(cursor))
      throw new AgentError('mcp_protocol', 'MCP tool pagination repeated a cursor.');
    seen.add(cursor);
    const page = await client.listTools({ params: { cursor } });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  }
  return { tools };
}

async function connectionError(siteId: string, config: McpServer, error: unknown) {
  if (error instanceof UnauthorizedError && config.auth !== 'oauth')
    return new AgentError(
      'mcp_auth_required',
      `MCP “${config.id}” requires authentication. Edit the server to configure OAuth, a bearer token or an Authorization header.`,
    );
  const stored = await readStored(authKey(siteId, config.id));
  const redactor = createRedactor([config.token, ...Object.values(config.headers)], [stored]);
  const data = errorData(error);
  return new AgentError(
    data.code,
    `MCP “${config.id}”: ${redactor.text(data.message).split(config.url).join('MCP endpoint').slice(0, 700)}`,
    redactor.value(data.details),
  );
}

async function connect(
  siteId: string,
  config: McpServer,
  interactive: boolean,
  signal?: AbortSignal,
) {
  const scope = await getMcpScope(siteId, config);
  const fetcher: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.any([
        // Persistent inbound SSE must not expire with a normal request deadline.
        ...((init?.method ?? 'GET').toUpperCase() === 'GET' &&
        new Headers(init?.headers).get('accept')?.includes('text/event-stream')
          ? []
          : [AbortSignal.timeout(60000)]),
        ...(signal ? [signal] : []),
        ...(init?.signal ? [init.signal] : []),
      ]),
    });
  const provider =
    config.auth === 'oauth' ? new BrowserOAuth(scope, config, interactive, fetcher) : undefined;
  const headers = {
    ...config.headers,
    ...(config.auth === 'bearer' ? { Authorization: `Bearer ${config.token}` } : {}),
  };
  return withMcpAuthLock(
    siteId,
    config.id,
    async () => {
      try {
        await provider?.refreshIfNeeded();
        await provider?.finish();
        const open = () =>
          createMCPClient({
            clientName: 'monkeyagent',
            initializationOptions: { timeout: interactive ? 300000 : 20000, signal },
            maxRetries: 0,
            transport: {
              type: config.transport,
              url: config.url,
              headers,
              authProvider: provider,
              fetch: fetcher,
            },
            // Start with initialize for broad compatibility with existing remote MCP servers.
            protocolVersionDiscovery: false,
          });
        try {
          return await open();
        } catch (error) {
          if (await provider?.finish()) return await open();
          throw error;
        }
      } catch (error) {
        throw await connectionError(siteId, config, error);
      }
    },
    signal,
  );
}

export async function testMcpServer(siteId: string, config: McpServer, interactive = false) {
  validateMcpServers([config]);
  const client = await connect(siteId, config, interactive);
  try {
    const { tools } = await discoverTools(client);
    return {
      server: config.id,
      tools: tools.map((definition) => ({
        name: mcpToolName(config.id, definition.name),
        originalName: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
      })),
    };
  } catch (error) {
    throw await connectionError(siteId, config, error);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function connectMcpTools(
  siteId: string,
  servers: McpServer[],
  options: {
    signal: AbortSignal;
    supportsImages: boolean;
    execute: (
      name: string,
      input: unknown,
      fn: () => Promise<unknown>,
      signal?: AbortSignal,
    ) => Promise<ToolResult>;
  },
) {
  validateMcpServers(servers);
  const clients: MCPClient[] = [];
  const tools: ToolSet = {};
  const close = async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
  };
  try {
    for (const config of servers.filter((server) => server.enabled)) {
      options.signal.throwIfAborted();
      const client = await connect(siteId, config, false, options.signal);
      clients.push(client);
      const definitions = await discoverTools(client).catch(async (error) => {
        throw await connectionError(siteId, config, error);
      });
      const adapters = client.toolsFromDefinitions(definitions);
      for (const definition of definitions.tools) {
        const originalName = definition.name;
        const adapter = adapters[originalName];
        const name = mcpToolName(config.id, originalName);
        if (tools[name]) throw new AgentError('mcp_tool_name', `Duplicate MCP tool name: ${name}`);
        tools[name] = dynamicTool({
          description: `MCP server ${config.id}, tool ${originalName}. ${definition.description ?? ''}`,
          // Pass plain JSON Schema across SDK package versions; never pass branded schema objects.
          inputSchema: jsonSchema(definition.inputSchema as Parameters<typeof jsonSchema>[0]),
          execute: (input, { abortSignal }) =>
            options.execute(
              name,
              input,
              async () => {
                try {
                  if (!input || typeof input !== 'object' || Array.isArray(input))
                    throw new AgentError('invalid_input', 'MCP tool arguments must be an object.');
                  const result = await withMcpAuthLock(
                    siteId,
                    config.id,
                    () =>
                      client.callTool({
                        name: originalName,
                        arguments: input as Record<string, unknown>,
                        options: { signal: abortSignal },
                      }),
                    abortSignal,
                  );
                  if (result.isError)
                    throw new AgentError('mcp_tool_error', 'The MCP tool reported an error.', {
                      result,
                    });
                  return result;
                } catch (error) {
                  throw await connectionError(siteId, config, error);
                }
              },
              abortSignal,
            ),
          toModelOutput: async ({ output, ...context }) => {
            const result = output as ToolResult;
            if (result.success && !result.truncated && adapter.toModelOutput) {
              const converted = await adapter.toModelOutput({
                ...context,
                output: result.value as CallToolResult,
              });
              const structured = (result.value as CallToolResult).structuredContent;
              if (structured !== undefined && converted.type === 'content') {
                const text = JSON.stringify(structured);
                if (!converted.value.some((part) => part.type === 'text' && part.text === text))
                  converted.value.push({ type: 'text', text });
              }
              if (!options.supportsImages && converted.type === 'content')
                return {
                  ...converted,
                  value: converted.value.some((part) => part.type === 'text')
                    ? converted.value.filter((part) => part.type === 'text')
                    : [
                        {
                          type: 'text',
                          text: 'MCP returned non-text content. Image input is disabled for this model.',
                        },
                      ],
                };
              return converted;
            }
            return { type: 'json', value: JSON.parse(JSON.stringify(result)) };
          },
        });
      }
    }
    return { tools, close };
  } catch (error) {
    await close();
    throw error;
  }
}
