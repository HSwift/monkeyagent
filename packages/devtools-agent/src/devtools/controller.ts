import {
  ToolLoopAgent,
  asSchema,
  jsonSchema,
  generateText,
  convertToModelMessages,
  readUIMessageStream,
  InvalidToolInputError,
  NoSuchToolError,
  type UIMessage,
  type UIMessageChunk,
  type ToolSet,
} from 'ai';
import { BrowserSession } from '../browser/session';
import { ReplClient } from '../repl/client';
import { HttpClient, type HttpOptions } from '../http/client';
import {
  DevtoolsNetworks,
  type NetworkListOptions,
  type NetworkBodyOptions,
} from '../networks/service';
import { validateHostCall } from '../repl/contracts';
import { ScriptService, installedSummary } from '../scripts/service';
import { openAgentDB, type AgentDB } from '../workspace/database';
import { WorkspaceService, fileSummary } from '../workspace/service';
import {
  acquireCleanupLease,
  acquireSessionLease,
  acquireWorkspaceLease,
} from '../workspace/lease';
import { clearWorkspace, deleteSession } from '../workspace/cleanup';
import { DEFAULT_SESSION_TITLE, SessionService } from '../workspace/session';
import { siteWorkspaceId } from '../workspace/site';
import {
  createModel,
  loadSettings,
  saveSettings,
  checkConnection,
  contextBudget,
  detectContextWindow,
} from '../model/settings';
import {
  loadMcpServers,
  loadMcpSiteSettings,
  saveMcpServers,
  forgetMcpAuthorization,
  importLegacyMcp,
  clearMcpSite,
  type McpServer,
} from '../mcp/settings';
import { createTools } from '../agent/tools';
import { prepareToolOutput } from '../agent/output';
import { FileTools } from '../agent/file-tools';
import { INSTRUCTIONS } from '../agent/prompt';
import { API_DOCS } from '../workspace/docs';
import { buildDebugPack, type DebugPackTool } from '../debug/export';
import { normalizeMessageIds, toolInputHint } from '../agent/messages';
import { applyInjections, interleave } from '../agent/interleave';
import { ContextCompactor, COMPACTION_PROMPT, applyContextCheckpoint } from '../agent/context';
import { AgentError, SerialQueue, errorData, sleep } from '../protocol/errors';
import type {
  ModelSettings,
  OperationRecord,
  PortEvent,
  PortRequest,
  RunRecord,
  ScriptStoreAdapter,
  Snapshot,
  ToolResult,
} from '../protocol/types';

const ACTIVE = new Set(['generating', 'executing', 'stopping']);
const MUTATIONS = new Set([
  'chat.start',
  'chat.queue',
  'repl.run',
  'files.write',
  'files.rename',
  'files.remove',
  'scripts.import',
  'scripts.apply',
  'scripts.restore',
  'scripts.setEnabled',
  'browser.connect',
  'mcp.save',
  'mcp.import',
  'mcp.disconnect',
]);
export class Controller {
  private db!: AgentDB;
  workspace!: WorkspaceService;
  session!: SessionService;
  browser!: BrowserSession;
  private scripts!: ScriptService;
  private fileTools!: FileTools;
  private repl!: ReplClient;
  private http = new HttpClient();
  private networks = new DevtoolsNetworks();
  private queue = new SerialQueue();
  private messages: UIMessage[] = [];
  private conversationId!: string;
  private clearing?: Promise<void>;
  private run?: RunRecord;
  private abort?: AbortController;
  private toolsAbort = new AbortController();
  private operationSignal?: AbortSignal;
  private replObservations: NonNullable<ToolResult['observations']> = [];
  private activeStream?: string;
  private chunks: UIMessageChunk[] = [];
  private ports = new Set<MessagePort>();
  private timer?: ReturnType<typeof setTimeout>;
  private streamTask?: Promise<void>;
  private error?: string;
  private releaseSession?: () => void;
  private releaseWorkspace?: () => void;
  private resetting = false;
  private mutations = new Set<Promise<unknown>>();
  private siteChanges: Promise<void> = Promise.resolve();
  private updates?: BroadcastChannel;
  private initialized!: Promise<void>;
  private disposed = false;
  private onTabUpdated = (id: number, change: chrome.tabs.OnUpdatedInfo) => {
    if (id === this.tabId && change.url) void this.syncTarget(change.url).catch(() => {});
  };
  constructor(
    public tabId: number,
    private adapter: ScriptStoreAdapter,
    private targetUrl = '',
    private beforeAttach: () => Promise<void> = async () => {},
  ) {}
  async init() {
    this.updates = new BroadcastChannel('monkeyagent:workspace-changes');
    this.updates.onmessage = ({ data }) => {
      void this.initialized
        .then(async () => {
          if (this.disposed) return;
          if (data === this.workspace.id) this.publish();
          else if (data?.type === 'workspace-reset' && data.workspaceId === this.workspace.id) {
            // A controller still initializing may receive the request after cleanup finished.
            if ((await this.workspace.metadata()).generation !== data.generation) return;
            await this.resetWorkspace(data.workspaceId, false);
          }
        })
        .catch((error) => {
          this.error = errorData(error).message;
          this.publish();
        });
    };
    this.initialized = this.initialize();
    try {
      await this.initialized;
    } catch (error) {
      this.updates.close();
      this.releaseSession?.();
      this.releaseWorkspace?.();
      this.db?.close();
      throw error;
    }
    return this;
  }
  private async initialize() {
    this.db = await openAgentDB();
    this.releaseWorkspace = await acquireWorkspaceLease(
      siteWorkspaceId(this.targetUrl || 'about:blank'),
    );
    this.workspace = await WorkspaceService.create(this.db, this.targetUrl || 'about:blank');
    await this.restoreSession();
    this.browser = this.createBrowser();
    await this.loadSession();
    chrome.tabs.onUpdated?.addListener(this.onTabUpdated);
  }
  private async restoreSession() {
    const [history, workspace, tabs] = await Promise.all([
      SessionService.list(this.db, this.workspace.id),
      this.workspace.metadata(),
      chrome.tabs.query({}),
    ]);
    const preferred = workspace.lastSessionByTab?.[this.tabId];
    const liveTabs = new Set(tabs.map((tab) => tab.id));
    const available = history.filter(
      (session) => session.targetTabId === undefined || !liveTabs.has(session.targetTabId),
    );
    const latest =
      history.find((session) => session.id === preferred) ??
      history.find((session) => session.targetTabId === this.tabId) ??
      available.find((session) => session.targetUrl === this.targetUrl) ??
      available[0];
    this.session = latest
      ? new SessionService(this.db, latest.id)
      : await SessionService.create(this.db, this.workspace.id, this.targetUrl, this.tabId);
    try {
      // Chrome may still be releasing the previous renderer's lock during a quick reopen.
      // The same inspected tab has one native DevTools window; wait for its handover.
      this.releaseSession = await acquireSessionLease(
        this.session.id,
        latest?.targetTabId === this.tabId,
      );
    } catch (error) {
      if (!(error instanceof AgentError) || error.code !== 'session_busy') throw error;
      this.session = await SessionService.create(
        this.db,
        this.workspace.id,
        this.targetUrl,
        this.tabId,
      );
      this.releaseSession = await acquireSessionLease(this.session.id);
    }
    await this.session.activate(this.targetUrl, this.tabId);
  }
  private syncTarget(url: string): Promise<void> {
    const change = this.siteChanges.then(async () => {
      if (url === this.targetUrl || this.disposed) return;
      await this.clearing;
      if (siteWorkspaceId(url) === this.workspace.id) {
        this.targetUrl = url;
        await this.session.patch({ targetUrl: url });
      } else {
        this.stop();
        await this.streamTask;
        await this.queue.onIdle();
        await Promise.allSettled([...this.mutations]);
        this.workspace.changed = () => {};
        await this.browser.dispose();
        this.releaseSession?.();
        this.releaseWorkspace?.();
        this.targetUrl = url;
        this.releaseWorkspace = await acquireWorkspaceLease(siteWorkspaceId(url));
        this.workspace = await WorkspaceService.create(this.db, url);
        await this.restoreSession();
        this.browser = this.createBrowser();
        await this.loadSession();
        this.error = undefined;
      }
      this.notifyWorkspace();
    });
    this.siteChanges = change.catch((error) => {
      this.error = errorData(error).message;
      this.publish();
    });
    return change;
  }
  private notifyWorkspace() {
    this.updates?.postMessage(this.workspace.id);
    this.publish();
  }
  async dispose() {
    this.disposed = true;
    this.networks.dispose();
    clearTimeout(this.timer);
    this.timer = undefined;
    chrome.tabs.onUpdated?.removeListener(this.onTabUpdated);
    this.updates?.close();
    this.updates = undefined;
    this.stop();
    await this.streamTask;
    await this.queue.onIdle();
    await this.siteChanges;
    await Promise.allSettled([...this.mutations]);
    await this.browser.dispose();
    this.releaseSession?.();
    this.releaseWorkspace?.();
    this.db.close();
  }
  private createBrowser() {
    return new BrowserSession(
      this.tabId,
      this.workspace,
      () => this.publish(),
      (reason) => {
        this.error = `Debugger disconnected: ${reason}`;
        this.stop();
        this.publish();
      },
      this.beforeAttach,
      (url) => {
        void this.syncTarget(url).catch(() => {});
      },
    );
  }
  private async loadSession() {
    this.workspace.sessionId = this.session.id;
    const workspaceId = this.workspace.id;
    this.workspace.changed = () => {
      this.updates?.postMessage(workspaceId);
      if (workspaceId === this.workspace.id) this.publish();
    };
    for (const run of await this.db.getAllFromIndex('runs', 'sessionId', this.session.id))
      if (ACTIVE.has(run.status))
        await this.db.put('runs', { ...run, status: 'interrupted', endedAt: Date.now() });
    for (const operation of await this.db.getAllFromIndex(
      'operations',
      'sessionId',
      this.session.id,
    ))
      if (operation.status === 'started')
        await this.db.put('operations', { ...operation, status: 'unknown' });
    this.scripts = new ScriptService(this.workspace, this.adapter);
    this.fileTools = new FileTools(this.workspace);
    this.repl?.stop();
    this.repl = new ReplClient((method, args, signal) => this.hostCall(method, args, signal));
    const storedMessages = (await this.db.get('conversations', this.session.id))?.messages ?? [];
    this.messages = normalizeMessageIds(storedMessages);
    if (this.messages.some((message, index) => message !== storedMessages[index]))
      await this.persistMessages();
    this.conversationId = (await this.session.metadata()).conversationId ?? this.session.id;
    this.chunks = [];
    this.activeStream = undefined;
    this.run = (await this.db.getAllFromIndex('runs', 'sessionId', this.session.id))
      .filter((run) => (run.conversationId ?? run.sessionId) === this.conversationId)
      .sort((a, b) => b.startedAt - a.startedAt)[0];
  }
  attach(port: MessagePort) {
    for (const previous of this.ports) previous.close();
    this.ports.clear();
    this.ports.add(port);
    port.onmessage = async ({ data }: MessageEvent<PortRequest>) => {
      if (data.type !== 'request') return;
      try {
        port.postMessage({
          type: 'response',
          id: data.id,
          result: await this.dispatch(data.method, data.args),
        });
      } catch (error) {
        port.postMessage({ type: 'response', id: data.id, error: errorData(error) });
      }
    };
    port.onmessageerror = () => {
      this.ports.delete(port);
      port.close();
    };
    port.start();
    this.publish();
  }
  async snapshot(): Promise<Snapshot> {
    for (;;) {
      const transition = this.siteChanges;
      await transition;
      const workspace = this.workspace;
      const session = this.session;
      const values = await Promise.all([
        workspace.metadata(),
        session.metadata(),
        workspace.allFiles(),
        SessionService.list(this.db, workspace.id),
        this.db.getAllFromIndex('operations', 'sessionId', session.id),
      ]).catch((error) => {
        if (transition !== this.siteChanges) return undefined;
        throw error;
      });
      // Navigation or a session switch may have happened while reading IndexedDB.
      if (!values || transition !== this.siteChanges) continue;
      const [metadata, current, files, history, operations] = values;
      return {
        workspace: metadata,
        session: current,
        files,
        messages: this.messages,
        run: this.run,
        connected: this.browser.connected,
        events: this.browser.recentEvents(),
        history,
        operations: operations.sort((a, b) => b.startedAt - a.startedAt).slice(0, 100),
        error: this.error,
      };
    }
  }

  private emit(event: PortEvent) {
    for (const port of this.ports)
      try {
        port.postMessage(event);
      } catch {
        this.ports.delete(port);
      }
  }
  private publish() {
    if (this.disposed || this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      try {
        this.emit({ type: 'event', event: 'snapshot', data: await this.snapshot() });
      } catch (error) {
        console.error(error);
      }
    }, 100);
  }
  async dispatch(method: string, args: unknown[]): Promise<unknown> {
    if (this.resetting && method !== 'stop' && method !== 'snapshot')
      throw new AgentError('busy', 'Site data is being cleared. Wait for the workspace to reopen.');
    const requestSignal = this.toolsAbort.signal;
    if (method !== 'stop') {
      await this.siteChanges;
      const target = await chrome.tabs.get(this.tabId);
      if (target.url) await this.syncTarget(target.url);
    }
    if (MUTATIONS.has(method)) requestSignal.throwIfAborted();
    if (
      this.clearing &&
      [
        'chat.start',
        'chat.resume',
        'chat.queue',
        'workspace.new',
        'session.new',
        'session.open',
        'workspace.open',
        'session.delete',
        'workspace.clear',
        'repl.run',
        'scripts.import',
        'scripts.apply',
        'scripts.setEnabled',
        'browser.connect',
      ].includes(method)
    )
      throw new AgentError('busy', 'Wait for the conversation context to finish clearing.');
    const task = this.dispatchCurrent(method, args);
    if (!MUTATIONS.has(method)) return task;
    this.mutations.add(task);
    try {
      return await task;
    } finally {
      this.mutations.delete(task);
    }
  }
  private async dispatchCurrent(method: string, args: unknown[]): Promise<unknown> {
    // Explicit surface, never index arbitrary properties on privileged services.
    switch (method) {
      case 'snapshot':
        return this.snapshot();
      case 'error.clear':
        this.error = undefined;
        this.publish();
        return;
      case 'settings.get':
        return loadSettings();
      case 'settings.save':
        return saveSettings(args[0] as ModelSettings);
      case 'settings.check':
        return checkConnection(args[0] as ModelSettings);
      case 'settings.contextWindow':
        return detectContextWindow(args[0] as ModelSettings);
      case 'mcp.list':
        return loadMcpSiteSettings(this.mcpSite(args[0]));
      case 'mcp.save':
        if (this.streamTask)
          throw new AgentError('busy', 'Stop the current task before changing MCP servers.');
        return saveMcpServers(this.mcpSite(args[1]), args[0] as McpServer[]);
      case 'mcp.import':
        if (this.streamTask)
          throw new AgentError('busy', 'Stop the current task before changing MCP servers.');
        return importLegacyMcp(this.mcpSite(args[0]));
      case 'mcp.disconnect':
        if (typeof args[0] !== 'string')
          throw new AgentError('invalid_mcp', 'Server name required.');
        return forgetMcpAuthorization(this.mcpSite(args[1]), args[0]);
      case 'mcp.test':
      case 'mcp.authorize': {
        const siteId = this.mcpSite(args[1]);
        const config = (await loadMcpServers(siteId)).find((server) => server.id === args[0]);
        if (!config) throw new AgentError('not_found', 'MCP server not found.');
        const { testMcpServer } = await import('../mcp/client');
        return testMcpServer(siteId, config, method === 'mcp.authorize');
      }
      case 'chat.start': {
        if (this.streamTask) throw new AgentError('busy', 'A task is already running.');
        const [streamId, messages, conversationId] = args as [string, UIMessage[], string];
        if (conversationId !== this.conversationId)
          throw new AgentError(
            'context_changed',
            'The conversation was reset. Send from the current conversation.',
          );
        this.activeStream = streamId;
        this.chunks = [];
        this.streamTask = this.start(messages).finally(() => {
          this.streamTask = undefined;
        });
        return { streamId };
      }
      case 'chat.resume': {
        if (args[2] !== this.conversationId || !this.streamTask || !this.activeStream) return null;
        const streamId = args[0] as string;
        this.activeStream = streamId;
        for (const chunk of this.chunks)
          this.emit({ type: 'event', event: 'chunk', streamId, data: chunk });
        return { streamId };
      }
      case 'chat.clear': {
        await (this.clearing ??= this.clearConversation().finally(() => {
          this.clearing = undefined;
        }));
        return this.snapshot();
      }
      case 'chat.queue': {
        if (!this.streamTask || !this.run || !this.abort || this.abort.signal.aborted)
          throw new AgentError('not_running', 'No running task to steer.');
        const text = String(args[0]).trim();
        if (!text || text.length > 100000)
          throw new AgentError('invalid_input', 'Message is empty or too long.');
        this.run.queued.push(text);
        await this.saveRun();
        return;
      }
      case 'stop':
        return this.stop();
      case 'browser.connect':
        return this.browser.connect();
      case 'browser.disconnect': {
        this.stop();
        return this.browser.disconnect();
      }
      case 'repl.run': {
        const [code, timeoutMs] = args as [string, number?];
        return this.execute('repl', { code, timeoutMs }, () =>
          this.repl.run(code, timeoutMs, this.operationSignal),
        );
      }
      case 'files.write':
        return this.workspace.write(...(args as [string, string, string?]));
      case 'files.rename':
        return this.workspace.rename(...(args as [string, string, string]));
      case 'files.remove':
        return this.workspace.remove(...(args as [string, string]));
      case 'files.read':
        return this.workspace.read(...(args as [string, { offset?: number; limit?: number }?]));
      case 'files.list': {
        const root = args[0];
        if (root !== '/workspace' && root !== '/docs' && root !== '/artifacts')
          throw new AgentError(
            'invalid_path',
            'Files panel roots are /workspace, /docs and /artifacts.',
          );
        return this.workspace.list(root);
      }
      case 'scripts.history':
        return this.scripts.history(args[0] as string);
      case 'scripts.version':
        return this.scripts.version(args[0] as string, args[1] as string);
      case 'scripts.restore':
        return this.scripts.restore(
          args[0] as string,
          args[1] as string,
          args[2] as string,
          args[3] as string,
        );
      case 'scripts.list':
        return this.scripts.list();
      case 'scripts.status':
        return this.scripts.status(args[0] as string);
      case 'scripts.import':
        return this.execute(method, args, () => this.scripts.import(...(args as [string, string])));
      case 'scripts.apply':
        return this.execute(method, args, () => this.scripts.apply(args[0] as string));
      case 'scripts.setEnabled':
        return this.execute(method, args, () =>
          this.scripts.setEnabled(...(args as [string, boolean])),
        );
      case 'session.new':
      case 'workspace.new':
        return this.switchSession();
      case 'session.open':
      case 'workspace.open':
        return this.switchSession(args[0] as string);
      case 'session.delete':
        if (typeof args[0] !== 'string')
          throw new AgentError('invalid_input', 'Session ID required.');
        return this.removeSession(args[0]);
      case 'workspace.clear':
        if (typeof args[0] !== 'string')
          throw new AgentError('invalid_input', 'The current workspace ID is required.');
        await this.resetWorkspace(args[0], true);
        return this.snapshot();
      case 'artifact.get': {
        const ref = await this.db.get('artifacts', args[0] as string);
        if (ref?.workspaceId !== this.workspace.id)
          throw new AgentError('not_found', 'Artifact not found.');
        return ref;
      }
      case 'artifacts.list':
        return (await this.db.getAllFromIndex('artifacts', 'workspaceId', this.workspace.id)).map(
          ({ blob: _, ...ref }) => ref,
        );
      case 'debug.export':
        return this.exportDebugPack();
      default:
        throw new AgentError('unknown_method', `Unknown controller method: ${method}`);
    }
  }
  private mcpSite(expected: unknown) {
    if (expected !== this.workspace.id)
      throw new AgentError(
        'site_scope',
        'The site changed. Reopen MCP settings for the current site.',
      );
    return this.workspace.id;
  }
  private async switchSession(id?: string) {
    const change = this.siteChanges.then(async () => {
      if (this.streamTask || this.queue.size)
        throw new AgentError(
          'busy',
          'Stop the current task and wait for tools to finish before switching sessions.',
        );
      if (id === this.session.id) return;
      const next = id
        ? new SessionService(this.db, id)
        : await SessionService.create(this.db, this.workspace.id, this.targetUrl, this.tabId);
      if ((await next.metadata()).workspaceId !== this.workspace.id)
        throw new AgentError('site_scope', 'Session belongs to a different site.');
      const release = await acquireSessionLease(next.id);
      try {
        await next.activate(this.targetUrl, this.tabId);
      } catch (error) {
        release();
        throw error;
      }
      this.repl.stop();
      this.session = next;
      this.releaseSession?.();
      this.releaseSession = release;
      await this.browser.dispose();
      this.browser = this.createBrowser();
      await this.loadSession();
      this.error = undefined;
      this.notifyWorkspace();
    });
    this.siteChanges = change.catch(() => {});
    await change;
    return this.snapshot();
  }
  private async clearConversation() {
    this.stop();
    // Let persistence and queued tools settle before deleting messages. A late stream must
    // never repopulate the cleared conversation or continue with the next user request.
    await this.streamTask;
    await this.queue.onIdle();
    const conversationId = crypto.randomUUID();
    const tx = this.db.transaction(['sessions', 'conversations', 'runs'], 'readwrite');
    const session = await tx.objectStore('sessions').get(this.session.id);
    if (!session) throw new AgentError('not_found', 'Session not found.');
    await tx.objectStore('sessions').put({
      ...session,
      conversationId,
      title: DEFAULT_SESSION_TITLE,
      context: undefined,
      updatedAt: Date.now(),
    });
    await tx.objectStore('conversations').put({ id: this.session.id, messages: [] });
    if (this.run) await tx.objectStore('runs').put({ ...this.run, queued: [] });
    await tx.done;
    this.conversationId = conversationId;
    this.messages = [];
    this.fileTools.reset();
    this.run = undefined;
    this.chunks = [];
    this.activeStream = undefined;
    this.error = undefined;
    this.notifyWorkspace();
  }
  private async removeSession(id: string) {
    const change = this.siteChanges.then(async () => {
      await this.clearing;
      const session = await new SessionService(this.db, id).metadata();
      if (session.workspaceId !== this.workspace.id)
        throw new AgentError('site_scope', 'Session belongs to a different site.');
      const current = id === this.session.id;
      const release = current ? undefined : await acquireSessionLease(id);
      try {
        if (current) {
          this.stop();
          await this.streamTask;
          await this.queue.onIdle();
          await Promise.allSettled([...this.mutations]);
        }
        await deleteSession(this.db, this.workspace.id, id);
        if (current) {
          this.releaseSession?.();
          this.session = await SessionService.create(
            this.db,
            this.workspace.id,
            this.targetUrl,
            this.tabId,
          );
          this.releaseSession = await acquireSessionLease(this.session.id);
          await this.session.activate(this.targetUrl, this.tabId);
          await this.browser.dispose();
          this.browser = this.createBrowser();
          await this.loadSession();
        }
        this.error = undefined;
        this.notifyWorkspace();
      } finally {
        release?.();
      }
    });
    this.siteChanges = change.catch(() => {});
    await change;
    return this.snapshot();
  }
  private async resetWorkspace(workspaceId: string, clear: boolean) {
    if (workspaceId !== this.workspace.id)
      throw new AgentError('site_scope', 'The site changed. Open the clear-data dialog again.');
    // Do not mark this window as resetting until it wins initiation. A losing request
    // must still handle the winner's broadcast and release its shared workspace lease.
    const releaseCleanup = clear ? await acquireCleanupLease(workspaceId) : undefined;
    if (this.resetting) {
      releaseCleanup?.();
      if (clear) throw new AgentError('busy', 'Site data is already being cleared.');
      return;
    }
    this.resetting = true;
    this.stop();
    const change = this.siteChanges
      .then(async () => {
        if (workspaceId !== this.workspace.id)
          throw new AgentError('site_scope', 'The site changed. Open the clear-data dialog again.');
        await this.clearing;
        const abort = new AbortController();
        const timeout = setTimeout(
          () =>
            abort.abort(
              new AgentError(
                'busy',
                'Another Agent window did not stop. Try again after closing it.',
              ),
            ),
          15000,
        );
        // Queue the exclusive lock BEFORE asking peers to release/reacquire their shared leases.
        // New and returning controllers then wait behind cleanup, rather than writing stale data.
        const exclusive = clear
          ? acquireWorkspaceLease(workspaceId, 'exclusive', abort.signal)
          : undefined;
        void exclusive?.catch(() => {});
        if (clear)
          this.updates?.postMessage({
            type: 'workspace-reset',
            workspaceId,
            generation: (await this.workspace.metadata()).generation,
          });
        let releaseExclusive: (() => void) | undefined;
        try {
          await this.streamTask;
          await this.queue.onIdle();
          await Promise.allSettled([...this.mutations]);
          this.workspace.changed = () => {};
          await this.browser.dispose();
          this.networks.dispose();
          this.releaseSession?.();
          this.releaseSession = undefined;
          this.releaseWorkspace?.();
          this.releaseWorkspace = undefined;
          if (exclusive) {
            releaseExclusive = await exclusive;
            await clearWorkspace(this.db, workspaceId);
            await clearMcpSite(workspaceId);
          }
        } finally {
          clearTimeout(timeout);
          abort.abort();
          releaseExclusive?.();
          if (!this.disposed) {
            this.releaseWorkspace = await acquireWorkspaceLease(workspaceId);
            this.workspace = await WorkspaceService.create(this.db, this.targetUrl);
            await this.restoreSession();
            this.browser = this.createBrowser();
            this.networks = new DevtoolsNetworks();
            await this.loadSession();
            this.error = undefined;
            this.notifyWorkspace();
          }
        }
      })
      .finally(() => {
        this.resetting = false;
        releaseCleanup?.();
      });
    this.siteChanges = change.catch(() => {});
    return change;
  }
  private async start(messages: UIMessage[]) {
    messages = normalizeMessageIds(messages);
    const abort = (this.abort = new AbortController());
    const workspaceId = this.workspace.id;
    this.messages = [...messages];
    this.error = undefined;
    this.run = {
      id: crypto.randomUUID(),
      workspaceId: this.workspace.id,
      sessionId: this.session.id,
      conversationId: this.conversationId,
      startedAt: Date.now(),
      status: 'generating',
      queued: [],
      injected: [],
      steps: [],
    };
    let failed = false;
    let mcp: Awaited<ReturnType<typeof import('../mcp/client').connectMcpTools>> | undefined;
    try {
      await this.persistMessages();
      await this.saveRun();
      const lastText =
        messages
          .at(-1)
          ?.parts.filter((p) => p.type === 'text')
          .map((p) => p.text)
          .join(' ') ?? '';
      if (messages.filter((m) => m.role === 'user').length === 1)
        await this.session.patch({ title: lastText.slice(0, 60) || DEFAULT_SESSION_TITLE });
      const settings = await loadSettings();
      const budget = contextBudget(settings);
      this.run.model = {
        provider: settings.provider,
        baseURL: settings.baseURL,
        model: settings.model,
        supportsImages: settings.supportsImages,
        ...budget,
      };
      const target = await chrome.tabs.get(this.tabId);
      const targetUrl = target.url ?? this.targetUrl;
      if (siteWorkspaceId(targetUrl) !== this.workspace.id)
        throw new AgentError(
          'site_changed',
          'The inspected tab changed site. Send from its current session.',
        );
      this.targetUrl = targetUrl;
      await this.session.patch({ targetUrl: this.targetUrl });
      this.notifyWorkspace();
      const servers = await loadMcpServers(workspaceId);
      if (servers.some((server) => server.enabled)) {
        const { connectMcpTools } = await import('../mcp/client');
        mcp = await connectMcpTools(workspaceId, servers, {
          signal: abort.signal,
          supportsImages: settings.supportsImages,
          execute: (name, input, fn, signal) => this.execute(name, input, fn, signal),
        });
      }
      const tools: ToolSet = {
        ...createTools({
          workspace: this.workspace,
          fileTools: this.fileTools,
          supportsImages: settings.supportsImages,
          execute: (name, input, fn, signal) => this.execute(name, input, fn, signal),
          repl: (code, timeout, signal) =>
            this.repl.run(code, timeout, this.operationSignal ?? signal),
        }),
        ...mcp?.tools,
      };
      // Keep the legacy alias available for saved conversations, but advertise only current tools.
      const activeTools = Object.keys(tools).filter((name) => name !== 'files');
      let steps = 0;
      const injected = this.run.injected!;
      let assistant: UIMessage | undefined;
      // Queued user messages are shown where the agent consumed them, splitting the reply.
      const compose = () => {
        this.messages = [...messages, ...interleave(assistant, injected)];
      };
      const modelMessages = await convertToModelMessages(messages, {
        tools,
        ignoreIncompleteToolCalls: true,
      });
      const model = createModel(settings);
      const instructions = await this.buildInstructions(settings.supportsImages);
      const toolDefinitions = await Promise.all(
        activeTools.map(async (name) => ({
          name,
          description:
            typeof tools[name].description === 'string' ? tools[name].description : undefined,
          schema: await asSchema<unknown>(tools[name].inputSchema!).jsonSchema,
        })),
      );
      this.run.tools = toolDefinitions;
      const session = this.session;
      const conversationId = this.conversationId;
      const context = new ContextCompactor({
        limit: budget.autoCompactTokenLimit,
        overhead: { instructions, tools: toolDefinitions },
        checkpoint: (await session.metadata()).context,
        summarize: async (transcript, maxOutputTokens, signal) => {
          const result = await generateText({
            model,
            system: COMPACTION_PROMPT,
            prompt: transcript,
            maxOutputTokens,
            maxRetries: 0,
            abortSignal: signal,
          });
          return result;
        },
        save: (checkpoint) => session.saveContext(checkpoint, conversationId),
        status: async (status) => {
          this.run!.compaction = status;
          await this.saveRun();
        },
      });
      const agent = new ToolLoopAgent({
        model,
        tools,
        activeTools,
        // No step cap: the loop ends when the model stops calling tools, or when the user stops it.
        // An explicit condition is required; omitting stopWhen falls back to the SDK default cap.
        stopWhen: () => false,
        toolCallConcurrency: 1,
        // The SDK backs off per model request (2, 4, 8, 16, 32 s by default).
        maxRetries: 5,
        instructions,
        prepareStep: async ({ initialMessages, responseMessages, stepNumber }) => {
          this.run!.status = 'generating';
          // SDK message overrides carry forward. Always derive checkpoint boundaries from
          // the original transcript, rather than summarizing an already shortened view.
          const stepMessages = [...initialMessages, ...responseMessages];
          const consumeQueued = () => {
            const queued = this.run!.queued.splice(0);
            for (const text of queued)
              injected.push({
                id: crypto.randomUUID(),
                text,
                step: stepNumber,
                at: stepMessages.length,
              });
            return queued;
          };
          consumeQueued();
          compose();
          await this.persistMessages();
          await this.saveRun();
          const toMessage = (content: string) => ({ role: 'user' as const, content });
          const input = applyInjections(stepMessages, injected, toMessage);
          const prepared = await context.prepare(input, abort.signal);
          const lateQueued = consumeQueued();
          if (lateQueued.length) {
            compose();
            await this.persistMessages();
            await this.saveRun();
          }
          return { messages: [...prepared, ...lateQueued.map(toMessage)] };
        },
        onStepEnd: async (step) => {
          context.observe(step.usage.inputTokens);
          steps++;
          this.run!.steps!.push({
            index: steps,
            endedAt: Date.now(),
            finishReason: step.finishReason,
            inputTokens: step.usage.inputTokens,
            outputTokens: step.usage.outputTokens,
            toolCalls: step.toolCalls.map(({ toolCallId, toolName }) => ({ toolCallId, toolName })),
          });
          await this.saveRun();
        },
      });
      const result = await agent.stream({
        messages: modelMessages,
        abortSignal: abort.signal,
      });
      const stream = result.toUIMessageStream({
        originalMessages: messages,
        generateMessageId: () => crypto.randomUUID(),
        sendReasoning: false,
        onError: (error) => {
          // SDK invokes this for recoverable tool validation errors as well as fatal errors.
          // Only a real `error` stream chunk (handled below) fails the run.
          if (InvalidToolInputError.isInstance(error)) return toolInputHint(error.toolName);
          if (NoSuchToolError.isInstance(error))
            return `Unknown tool. Available tools: ${Object.keys(tools).join(', ')}.`;
          return errorData(error).message;
        },
      });
      const [ui, persistence] = stream.tee();
      const consumeUI = (async () => {
        for await (const chunk of ui) {
          this.chunks.push(chunk);
          this.emit({ type: 'event', event: 'chunk', streamId: this.activeStream, data: chunk });
        }
      })();
      for await (const message of readUIMessageStream({
        stream: persistence,
        onError: (error) => {
          failed = true;
          this.error ??= errorData(error).message;
        },
      })) {
        assistant = message;
        compose();
        await this.persistMessages();
        this.publish();
      }
      await consumeUI;
      this.run.finishReason = failed ? 'error' : await result.finishReason;
      if (this.run.finishReason === 'error') failed = true;
      this.run.status = abort.signal.aborted ? 'interrupted' : failed ? 'failed' : 'completed';
      if (failed) this.run.error = this.error ?? 'Model stream ended with an error.';
    } catch (error) {
      this.error ??= errorData(error).message;
      this.run.status = abort.signal.aborted ? 'interrupted' : 'failed';
      this.run.error = this.error;
      this.emit({
        type: 'event',
        event: 'stream-error',
        streamId: this.activeStream,
        data: this.error,
      });
    } finally {
      await mcp?.close();
      // this.messages already includes consumed messages: compose() runs on every injection.
      this.run.endedAt = Date.now();
      try {
        await this.persistMessages();
        await this.saveRun();
      } catch (error) {
        this.error = errorData(error).message;
        this.emit({
          type: 'event',
          event: 'stream-error',
          streamId: this.activeStream,
          data: this.error,
        });
      } finally {
        this.emit({ type: 'event', event: 'stream-end', streamId: this.activeStream, data: null });
        this.abort = undefined;
        this.publish();
      }
    }
  }
  /** System prompt for a run started now; shared by runs and debug export. */
  private async buildInstructions(supportsImages: boolean) {
    const directory = await this.workspace.list();
    const interrupted = (await this.db.getAllFromIndex('operations', 'sessionId', this.session.id))
      .filter((op) => op.status === 'unknown')
      .map(({ id, name }) => ({ id, name }));
    return `${INSTRUCTIONS}\nImage input: ${supportsImages ? 'enabled' : 'disabled; screenshots can be saved but you cannot inspect pixels'}\nBound inspected tab: ${this.tabId}\nTarget URL: ${this.targetUrl}\nWorkspace directory: ${JSON.stringify(directory)}\nInterrupted operations: ${JSON.stringify(interrupted)}`;
  }
  private async exportDebugPack() {
    const settings = await loadSettings();
    const unavailable = async (): Promise<never> => {
      throw new AgentError('debug_export', 'Tools cannot run during debug export.');
    };
    const tools: ToolSet = createTools({
      workspace: this.workspace,
      fileTools: this.fileTools,
      supportsImages: settings.supportsImages,
      execute: unavailable,
      repl: unavailable,
    });
    for (const definition of this.run?.tools ?? [])
      if (definition.name.startsWith('mcp_'))
        tools[definition.name] = {
          description: definition.description,
          inputSchema: jsonSchema(definition.schema as Parameters<typeof jsonSchema>[0]),
          execute: unavailable,
        };
    const messages = normalizeMessageIds(this.messages);
    let modelMessages: unknown;
    try {
      modelMessages = await applyContextCheckpoint(
        await convertToModelMessages(messages, {
          tools,
          ignoreIncompleteToolCalls: true,
        }),
        (await this.session.metadata()).context,
      );
    } catch (error) {
      modelMessages = { error: errorData(error).message };
    }
    const manifest = chrome.runtime.getManifest();
    const pack = await buildDebugPack({
      db: this.db,
      workspaceId: this.workspace.id,
      sessionId: this.session.id,
      messages,
      modelMessages,
      instructions: await this.buildInstructions(settings.supportsImages),
      tools: tools as unknown as Record<string, DebugPackTool>,
      activeTools: Object.keys(tools).filter((name) => name !== 'files'),
      docs: API_DOCS,
      settings,
      browser: {
        tabId: this.tabId,
        targetUrl: this.targetUrl,
        connected: this.browser.connected,
        events: this.browser.allEvents(),
      },
      runtime: {
        extension: manifest.name,
        version: manifest.version,
        userAgent: navigator.userAgent,
      },
    });
    return {
      filename: pack.filename,
      blob: new Blob([pack.data as BlobPart], { type: 'application/zip' }),
      counts: pack.counts,
    };
  }
  stop() {
    this.abort?.abort();
    this.toolsAbort.abort();
    this.toolsAbort = new AbortController();
    this.repl?.stop();
    void this.browser?.releaseExecution();
    if (this.run && ACTIVE.has(this.run.status)) {
      this.run.status = 'stopping';
      void this.saveRun();
    }
  }
  private async execute(
    name: string,
    input: unknown,
    fn: () => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    signal = AbortSignal.any([this.toolsAbort.signal, ...(signal ? [signal] : [])]);
    return this.queue.execute(async () => {
      const start = performance.now();
      const operation: OperationRecord = {
        id: crypto.randomUUID(),
        workspaceId: this.workspace.id,
        sessionId: this.session.id,
        runId: this.abort ? this.run?.id : undefined,
        name,
        input,
        status: 'started',
        startedAt: Date.now(),
      };
      await this.db.put('operations', operation);
      if (this.abort && this.run) {
        this.run.status = 'executing';
        await this.saveRun();
      }
      this.publish();
      this.operationSignal = signal;
      this.replObservations = [];
      let result: ToolResult;
      try {
        const value = await fn();
        signal?.throwIfAborted();
        result = {
          success: true,
          ...(await prepareToolOutput(this.workspace, name, value)),
          durationMs: performance.now() - start,
        };
        if (name === 'repl' && this.repl.warnings.length)
          result.warnings = [...(result.warnings ?? []), ...this.repl.warnings];
        operation.status = 'completed';
      } catch (error) {
        result = { success: false, error: errorData(error), durationMs: performance.now() - start };
        operation.status =
          signal?.aborted || result.error?.code === 'timeout' ? 'unknown' : 'failed';
      }
      if (name === 'repl' && this.replObservations.length) {
        // Directly returned views already appear in value; helper-only calls still display them.
        const returned = JSON.stringify(result.value);
        const observations = this.replObservations.filter(
          (observation) => JSON.stringify(observation.value) !== returned,
        );
        if (observations.length) result.observations = observations;
        result.warnings = result.warnings?.filter((warning) => warning.code !== 'undefined_return');
        if (!result.warnings?.length) delete result.warnings;
      }
      operation.endedAt = Date.now();
      operation.output = result;
      this.operationSignal = undefined;
      await this.db.put('operations', operation);
      this.publish();
      return result;
    }, signal);
  }
  private async hostCall(
    method: string,
    args: unknown[],
    runSignal?: AbortSignal,
  ): Promise<unknown> {
    const signal = this.operationSignal;
    signal?.throwIfAborted();
    validateHostCall(method, args);
    switch (method) {
      case 'bu.state':
      case 'inspect_element':
      case 'bu.click':
      case 'bu.type':
      case 'wait_for_element': {
        const readSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          ...(runSignal ? [runSignal] : []),
        ]);
        let value: unknown;
        if (method === 'bu.state')
          value = await this.browser.pageState(args[0] as { max?: number } | undefined, readSignal);
        else if (method === 'inspect_element')
          value = await this.browser.inspectElement(args[0] as string, readSignal);
        else if (method === 'bu.click')
          value = await this.browser.click(args[0] as number, readSignal);
        else if (method === 'bu.type')
          value = await this.browser.type(
            args[0] as number,
            args[1] as string,
            args[2] as { enter?: boolean } | undefined,
            readSignal,
          );
        else
          value = await this.browser.waitForElement(
            args[0] as string,
            args[1] as Parameters<BrowserSession['waitForElement']>[1],
            readSignal,
          );
        readSignal.throwIfAborted();
        this.replObservations.push({ name: method, value });
        this.replObservations = this.replObservations.slice(-2);
        return value;
      }
      case 'runtime.sleep':
        return sleep(args[0] as number, signal);
      case 'http.request':
        return this.http.request(
          args[0] as string,
          args[1] as HttpOptions | undefined,
          AbortSignal.any([...(signal ? [signal] : []), ...(runSignal ? [runSignal] : [])]),
        );
      case 'networks.status':
      case 'networks.getHAR':
      case 'networks.list':
      case 'networks.get':
      case 'networks.requestBody':
      case 'networks.responseBody': {
        const readSignal = AbortSignal.any([
          ...(signal ? [signal] : []),
          ...(runSignal ? [runSignal] : []),
        ]);
        if (method === 'networks.status') return this.networks.status(readSignal);
        if (method === 'networks.getHAR') return this.networks.getHAR(readSignal);
        if (method === 'networks.list')
          return this.networks.list(args[0] as NetworkListOptions | undefined, readSignal);
        if (method === 'networks.get') return this.networks.get(args[0] as string, readSignal);
        if (method === 'networks.requestBody')
          return this.networks.requestBody(args[0] as string, readSignal);
        return this.networks.responseBody(
          args[0] as string,
          args[1] as NetworkBodyOptions | undefined,
          readSignal,
        );
      }
      case 'fs.list':
        return this.workspace.list(...(args as [string?]));
      case 'fs.read':
        return this.fileTools.readRecord(
          ...(args as [string, { offset?: number; limit?: number }?]),
        );
      case 'fs.read_range':
        return this.fileTools.readRecord(args[0] as string, {
          limit: 32000,
          ...(args[1] as object),
        });
      case 'fs.read_file':
        return this.fileTools.readFile(args[0] as string);
      case 'fs.write':
      case 'fs.edit':
      case 'fs.remove':
      case 'fs.rename': {
        let value: unknown;
        if (method === 'fs.write')
          value = await this.fileTools.write({
            file_path: args[0] as string,
            content: args[1] as string,
            expectedRevision: args[2] as string | undefined,
          });
        else if (method === 'fs.edit')
          value = await this.fileTools.edit({
            file_path: args[0] as string,
            old_string: args[1] as string,
            new_string: args[2] as string,
            expectedRevision: args[3] as string | undefined,
          });
        else if (method === 'fs.remove')
          value = await this.fileTools.remove(...(args as [string, string?]));
        else value = await this.fileTools.rename(...(args as [string, string, string?]));
        // Preserve completed mutations if later code in the same REPL call throws.
        this.replObservations.push({ name: method, value });
        this.replObservations = this.replObservations.slice(-2);
        return value;
      }
      case 'fs.search':
        return this.workspace.search(...(args as [string, string?]));
      case 'browser.connect':
        return this.browser.connect();
      case 'browser.disconnect':
        return this.browser.disconnect();
      case 'browser.evaluate':
        return this.browser.evaluate(
          ...(args as [string, { contextId?: number; sessionId?: string }?]),
        );
      case 'browser.send':
        return this.browser.send(...(args as [string, Record<string, unknown>?, string?]));
      case 'browser.contexts':
        return this.browser.contexts();
      case 'browser.events':
        return this.browser.events(...(args as [Parameters<BrowserSession['events']>[0]?]));
      case 'browser.waitForEvent':
        return this.browser.waitForEvent(args[0] as string, args[1] as object, signal);
      case 'browser.reload':
        return this.browser.reload(args[0] as object, signal);
      case 'browser.navigate':
        return this.browser.navigate(args[0] as string, args[1] as object, signal);
      case 'browser.screenshot':
        return this.browser.screenshot(...(args as [object?]));
      case 'browser.responseBody':
        return this.browser.responseBody(...(args as [string, string?]));
      case 'browser.verify':
      case 'scripts.verify': {
        const [path, expression] = args as [string, string];
        const passed = await this.browser.evaluate(expression);
        if (typeof passed !== 'boolean')
          throw new AgentError(
            'invalid_verification',
            'Verification expression must return a boolean.',
          );
        return this.scripts.verify(path, passed, expression);
      }
      case 'scripts.list':
        return this.scripts.list();
      case 'scripts.import':
        return fileSummary(await this.scripts.import(...(args as [string, string])));
      case 'scripts.apply': {
        return installedSummary(await this.scripts.apply(...(args as [string])));
      }
      case 'scripts.status':
        return this.scripts.status(...(args as [string]));
      case 'scripts.setEnabled':
        return this.scripts.setEnabled(...(args as [string, boolean]));
      default:
        throw new AgentError('unknown_host_method', method);
    }
  }
  private async persistMessages() {
    await this.db.put('conversations', { id: this.session.id, messages: this.messages });
  }
  private async saveRun() {
    if (this.run) await this.db.put('runs', this.run);
    this.publish();
  }
}
