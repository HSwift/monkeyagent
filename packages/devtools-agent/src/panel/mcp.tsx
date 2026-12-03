import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Globe2,
  LoaderCircle,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { Button, Modal, Tabs } from '../components/ui';
import type { ControllerClient } from '../protocol/client';
import type { McpServer, McpSiteSettings } from '../mcp/settings';

const empty = (): McpServer => ({
  id: '',
  url: '',
  enabled: true,
  transport: 'http',
  auth: 'none',
  token: '',
  headers: {},
});
type Connection = {
  server: string;
  tools: { name: string; originalName: string; description?: string; inputSchema?: unknown }[];
};
type DetailTab = 'configuration' | 'tools';
const transportLabel = (server: McpServer) => (server.transport === 'http' ? 'HTTP' : 'SSE');
const authLabel = (server: McpServer) =>
  server.auth === 'oauth'
    ? 'OAuth'
    : server.auth === 'bearer'
      ? 'Bearer'
      : Object.keys(server.headers).length
        ? 'Headers'
        : 'No auth';
function endpointLabel(value: string) {
  try {
    const url = new URL(value);
    return url.host + (url.pathname === '/' ? '' : url.pathname);
  } catch {
    return value;
  }
}
function sameConfiguration(first: McpServer, second: McpServer) {
  return (
    first.id === second.id &&
    first.url === second.url &&
    first.transport === second.transport &&
    first.auth === second.auth &&
    first.token === second.token &&
    first.enabled === second.enabled &&
    JSON.stringify(Object.entries(first.headers).sort()) ===
      JSON.stringify(Object.entries(second.headers).sort())
  );
}

export function McpSettings({
  open,
  onOpenChange,
  client,
  workspaceId,
  site,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: ControllerClient;
  workspaceId: string;
  site: string;
}) {
  const [servers, setServers] = useState<McpServer[]>([]);
  const [legacyAvailable, setLegacyAvailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<McpServer>();
  const [editing, setEditing] = useState(false);
  const [headers, setHeaders] = useState('{}');
  const [detailTab, setDetailTab] = useState<DetailTab>('configuration');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('Working…');
  const [error, setError] = useState('');
  const [connections, setConnections] = useState<Record<string, Connection>>({});
  const detailTrigger = useRef<HTMLButtonElement>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const actionInProgress = useRef(false);
  const selected = editing ? servers.find((server) => server.id === draft?.id) : undefined;
  const connection = selected && connections[selected.id];
  let changed = !!draft;
  if (draft && selected) {
    try {
      const parsedHeaders: unknown = JSON.parse(headers);
      if (parsedHeaders && typeof parsedHeaders === 'object' && !Array.isArray(parsedHeaders))
        changed = !sameConfiguration(
          {
            ...draft,
            id: draft.id.trim(),
            url: draft.url.trim(),
            headers: parsedHeaders as Record<string, string>,
          },
          selected,
        );
    } catch {
      /* Invalid JSON remains an unsaved change. */
    }
  }
  const tools =
    connection?.tools.filter((tool) =>
      `${tool.originalName} ${tool.name} ${tool.description ?? ''}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    ) ?? [];

  useEffect(() => {
    if (!open) {
      setDraft(undefined);
      return;
    }
    let active = true;
    setError('');
    setDraft(undefined);
    setConnections({});
    setLoading(true);
    void client
      .call<McpSiteSettings>('mcp.list', workspaceId)
      .then((settings) => {
        if (active) {
          setServers(settings.servers);
          setLegacyAvailable(settings.legacyAvailable);
        }
      })
      .catch((error) => {
        if (active) setError(error.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, workspaceId]);

  async function action(run: () => Promise<void>, label = 'Saving…') {
    // Tabs can activate on both pointer-down and focus before React commits busy state.
    if (actionInProgress.current) return;
    actionInProgress.current = true;
    setBusy(true);
    setBusyLabel(label);
    setError('');
    try {
      await run();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      actionInProgress.current = false;
      setBusy(false);
    }
  }
  async function persist(next: McpServer[]) {
    await client.call('mcp.save', next, workspaceId);
    setServers(next);
  }
  function edit(server: McpServer, trigger: HTMLButtonElement, existing = true) {
    detailTrigger.current = trigger;
    setEditing(existing);
    setDraft({ ...server });
    setHeaders(JSON.stringify(server.headers, null, 2));
    setDetailTab('configuration');
    setQuery('');
    setError('');
  }
  function closeDetails() {
    setDraft(undefined);
    setError('');
  }
  function forgetConnection(id: string) {
    setConnections((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }
  async function save() {
    if (!draft) return;
    const server = {
      ...draft,
      id: draft.id.trim(),
      url: draft.url.trim(),
      headers: JSON.parse(headers),
    };
    if (!selected && servers.some((value) => value.id === server.id))
      throw new Error('A server with this name already exists.');
    await persist(
      selected
        ? servers.map((value) => (value.id === selected.id ? server : value))
        : [...servers, server],
    );
    if (changed) forgetConnection(server.id);
    closeDetails();
  }
  async function check(server: McpServer, authorize = false) {
    forgetConnection(server.id);
    const result = await client.call<Connection>(
      authorize ? 'mcp.authorize' : 'mcp.test',
      server.id,
      workspaceId,
    );
    setConnections((current) => ({ ...current, [server.id]: result }));
    setDetailTab('tools');
  }
  function showTools() {
    setDetailTab('tools');
    if (selected && !changed && !connection && !busy)
      void action(() => check(selected), 'Loading tools…');
  }
  const connectionStatus = busy
    ? busyLabel
    : connection
      ? `Connected · ${connection.tools.length} tools`
      : 'Connection not checked';
  const notice = (
    <>
      {busy && (
        <p className="mcp-progress" role="status">
          <LoaderCircle size={14} className="spin" />
          {busyLabel}
        </p>
      )}
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
    </>
  );

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(value) => {
          if (!busy) {
            if (!value) closeDetails();
            onOpenChange(value);
          }
        }}
        title="MCP servers"
        description={`MCP tools apply only to ${site} and its same-site subdomains.`}
        className="mcp-sheet"
        sheet
      >
        <div className="mcp-site-label">
          <Globe2 size={13} />
          <span title={site}>{site}</span>
          <span>
            {servers.length} {servers.length === 1 ? 'server' : 'servers'}
          </span>
        </div>
        <div className="mcp-list-toolbar">
          <span>Services</span>
          <Button
            variant="ghost"
            ref={addTrigger}
            aria-label="Add MCP server"
            disabled={busy || loading || servers.length >= 20}
            onClick={(event) => edit(empty(), event.currentTarget, false)}
          >
            <Plus size={14} />
            Add server
          </Button>
        </div>
        <div className="mcp-settings">
          {loading ? (
            <p className="muted small">Loading servers…</p>
          ) : (
            <>
              {legacyAvailable && !servers.length && (
                <div className="mcp-import">
                  <strong>Previous configuration available</strong>
                  <p>Move your previous MCP settings and authorization to this site.</p>
                  <Button
                    disabled={busy}
                    aria-label={`Import previous configuration into ${site}`}
                    onClick={() =>
                      void action(async () => {
                        const settings = await client.call<McpSiteSettings>(
                          'mcp.import',
                          workspaceId,
                        );
                        setServers(settings.servers);
                        setLegacyAvailable(settings.legacyAvailable);
                      }, 'Importing…')
                    }
                  >
                    Import previous configuration
                  </Button>
                </div>
              )}
              {!servers.length && !legacyAvailable && (
                <div className="mcp-empty">
                  <Plug size={25} />
                  <strong>No MCP servers yet</strong>
                  <p>Add a service to give Agent tools on this site.</p>
                </div>
              )}
              <div className="mcp-card-list">
                {servers.map((server) => {
                  const metadata = `${endpointLabel(server.url)} · ${transportLabel(server)} · ${authLabel(server)}`;
                  return (
                    <section
                      className={`mcp-card ${server.enabled ? '' : 'mcp-card-disabled'}`}
                      key={server.id}
                      aria-label={`MCP server ${server.id}`}
                    >
                      <button
                        className="mcp-card-button"
                        disabled={busy}
                        aria-label={`Manage MCP server ${server.id}`}
                        onClick={(event) => edit(server, event.currentTarget)}
                      >
                        <span className="mcp-card-icon">
                          <Plug size={17} />
                        </span>
                        <span className="mcp-card-copy">
                          <span className="mcp-card-title">
                            <strong>{server.id}</strong>
                            <span className="mcp-card-badge">
                              {!server.enabled
                                ? 'Off'
                                : connections[server.id]
                                  ? `${connections[server.id].tools.length} tools`
                                  : 'Enabled'}
                            </span>
                          </span>
                          <span className="mcp-card-meta" title={metadata}>
                            <span>{endpointLabel(server.url)}</span>
                            <span>
                              {transportLabel(server)} · {authLabel(server)}
                            </span>
                          </span>
                        </span>
                      </button>
                      <button
                        className="mcp-toggle"
                        type="button"
                        role="switch"
                        aria-label={`Enable MCP server ${server.id}`}
                        aria-checked={server.enabled}
                        disabled={busy}
                        onClick={() =>
                          void action(() =>
                            persist(
                              servers.map((item) =>
                                item.id === server.id ? { ...item, enabled: !item.enabled } : item,
                              ),
                            ),
                          )
                        }
                      >
                        <span />
                      </button>
                    </section>
                  );
                })}
              </div>
            </>
          )}
          {!draft && notice}
        </div>
      </Modal>

      <Modal
        open={!!draft}
        onOpenChange={(value) => {
          if (!value && !busy) closeDetails();
        }}
        title={selected ? `MCP server ${selected.id}` : 'Add MCP server'}
        description={
          selected
            ? `${site} · ${transportLabel(selected)} · ${authLabel(selected)}`
            : `Add tools for ${site}.`
        }
        className="mcp-detail-dialog"
        overlayClassName="mcp-detail-overlay"
        onCloseAutoFocus={(event) => {
          const trigger = detailTrigger.current?.isConnected
            ? detailTrigger.current
            : addTrigger.current;
          if (trigger?.isConnected) {
            event.preventDefault();
            trigger.focus({ preventScroll: true });
          }
        }}
      >
        {draft && (
          <Tabs.Root
            value={detailTab}
            onValueChange={(value) =>
              value === 'tools' ? showTools() : setDetailTab('configuration')
            }
            className="mcp-detail-layout"
          >
            {selected && (
              <Tabs.List className="mcp-detail-tabs" aria-label="MCP details">
                <Tabs.Trigger value="configuration">Configuration</Tabs.Trigger>
                <Tabs.Trigger value="tools" aria-label="Tools" disabled={busy}>
                  Tools{connection && <span>{connection.tools.length}</span>}
                </Tabs.Trigger>
              </Tabs.List>
            )}
            <Tabs.Content value="configuration" className="mcp-config-panel">
              <form
                className="mcp-config-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void action(save);
                }}
              >
                <div className="settings-form mcp-form-fields">
                  <label>
                    Server name
                    <input
                      aria-label="Server name"
                      value={draft.id}
                      required
                      pattern="[a-z][a-z0-9_-]{0,23}"
                      readOnly={editing}
                      placeholder="notes"
                      onChange={(event) => setDraft({ ...draft, id: event.target.value })}
                    />
                    <span className="muted small">
                      {selected
                        ? 'The server name is used in model tool names.'
                        : 'A short name using lowercase letters, digits, _ or -.'}
                    </span>
                  </label>
                  <label>
                    MCP endpoint URL
                    <input
                      type="url"
                      value={draft.url}
                      required
                      placeholder="https://mcp.example.com/mcp"
                      onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                    />
                  </label>
                  <div className="mcp-field-row">
                    <label>
                      Transport
                      <select
                        aria-label="Transport"
                        value={draft.transport}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            transport: event.target.value as McpServer['transport'],
                          })
                        }
                      >
                        <option value="http">Streamable HTTP</option>
                        <option value="sse">SSE (legacy)</option>
                      </select>
                    </label>
                    <label>
                      Authentication
                      <select
                        aria-label="Authentication"
                        value={draft.auth}
                        onChange={(event) =>
                          setDraft({ ...draft, auth: event.target.value as McpServer['auth'] })
                        }
                      >
                        <option value="none">None / custom headers</option>
                        <option value="bearer">Bearer token</option>
                        <option value="oauth">OAuth</option>
                      </select>
                    </label>
                  </div>
                  {draft.auth === 'bearer' && (
                    <label>
                      Bearer token
                      <input
                        type="password"
                        autoComplete="off"
                        required
                        value={draft.token}
                        onChange={(event) => setDraft({ ...draft, token: event.target.value })}
                      />
                    </label>
                  )}
                  <details className="mcp-advanced">
                    <summary>
                      Custom headers
                      <ChevronDown size={13} />
                    </summary>
                    <label>
                      Headers (JSON)
                      <textarea
                        aria-label="Custom headers (JSON)"
                        value={headers}
                        spellCheck={false}
                        rows={4}
                        onChange={(event) => setHeaders(event.target.value)}
                      />
                    </label>
                  </details>
                  {selected && (
                    <section className="mcp-connection">
                      <div className="mcp-connection-status">
                        {connection ? <Check size={14} /> : <Plug size={14} />}
                        <span>{connectionStatus}</span>
                      </div>
                      {changed && (
                        <p className="muted small">
                          Save changes before testing the new configuration.
                        </p>
                      )}
                      <div className="mcp-connection-actions">
                        <Button
                          disabled={busy || changed}
                          onClick={() => void action(() => check(selected), 'Connecting…')}
                        >
                          <RefreshCw size={13} />
                          Test connection
                        </Button>
                        {selected.auth === 'oauth' && (
                          <>
                            <Button
                              disabled={busy || changed}
                              onClick={() =>
                                void action(
                                  () => check(selected, true),
                                  'Waiting for authorization…',
                                )
                              }
                            >
                              Authorize
                            </Button>
                            <Button
                              variant="ghost"
                              disabled={busy}
                              onClick={() =>
                                void action(async () => {
                                  await client.call('mcp.disconnect', selected.id, workspaceId);
                                  forgetConnection(selected.id);
                                })
                              }
                            >
                              Forget authorization
                            </Button>
                          </>
                        )}
                      </div>
                    </section>
                  )}
                </div>
                <div className="mcp-modal-notice">{notice}</div>
                <div className="mcp-modal-footer">
                  {selected ? (
                    <Button
                      variant="ghost"
                      className="mcp-remove"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          await persist(servers.filter((server) => server.id !== selected.id));
                          forgetConnection(selected.id);
                          closeDetails();
                        }, 'Removing…')
                      }
                    >
                      <Trash2 size={14} />
                      Remove
                    </Button>
                  ) : (
                    <span />
                  )}
                  <div>
                    <Button disabled={busy} onClick={closeDetails}>
                      Cancel
                    </Button>
                    <Button
                      disabled={busy || (!!selected && !changed)}
                      variant="primary"
                      type="submit"
                    >
                      Save server
                    </Button>
                  </div>
                </div>
              </form>
            </Tabs.Content>
            <Tabs.Content value="tools" className="mcp-tools-panel">
              <div className="mcp-tools-toolbar">
                <span className="mcp-connection-status">
                  {connection ? <Check size={14} /> : <Plug size={14} />}
                  {connectionStatus}
                </span>
                <Button
                  variant="ghost"
                  disabled={busy || changed || !selected}
                  aria-label="Refresh tools"
                  onClick={() => selected && void action(() => check(selected), 'Loading tools…')}
                >
                  <RefreshCw size={14} />
                </Button>
              </div>
              {changed && (
                <p className="muted small">Save configuration changes to refresh tools.</p>
              )}
              {connection && connection.tools.length > 0 && (
                <label className="mcp-tool-search">
                  <Search size={14} />
                  <input
                    type="search"
                    aria-label="Search MCP tools"
                    placeholder="Search tools"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                </label>
              )}
              <div className="mcp-tool-list">
                {tools.map((tool) => (
                  <details className="mcp-tool" key={tool.name}>
                    <summary>
                      <span>
                        <code>{tool.originalName}</code>
                        {tool.description && <p>{tool.description}</p>}
                      </span>
                      <ChevronDown size={14} />
                    </summary>
                    <div className="mcp-tool-detail">
                      <span className="muted small">Model tool</span>
                      <code>{tool.name}</code>
                      <span className="muted small">Parameters</span>
                      <pre>{JSON.stringify(tool.inputSchema ?? {}, null, 2)}</pre>
                    </div>
                  </details>
                ))}
                {connection && !tools.length && (
                  <p className="mcp-tools-empty">
                    {query ? 'No matching tools.' : 'This server exposes no tools.'}
                  </p>
                )}
                {!connection && !busy && !error && (
                  <p className="mcp-tools-empty">
                    Refresh to load the tools available from this server.
                  </p>
                )}
              </div>
              <div className="mcp-modal-notice">
                {notice}
                {error && selected?.auth === 'oauth' && (
                  <Button
                    disabled={busy || changed}
                    onClick={() =>
                      void action(() => check(selected, true), 'Waiting for authorization…')
                    }
                  >
                    Authorize
                  </Button>
                )}
              </div>
              <div className="mcp-modal-footer mcp-tools-footer">
                <Button onClick={closeDetails} disabled={busy}>
                  Done
                </Button>
              </div>
            </Tabs.Content>
          </Tabs.Root>
        )}
      </Modal>
    </>
  );
}
