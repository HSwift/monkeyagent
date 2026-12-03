import {
  auth,
  type OAuthClientProvider,
  type OAuthClientInformation,
  type OAuthClientMetadata,
  type OAuthTokens,
  type OAuthAuthorizationServerInformation,
} from '@ai-sdk/mcp';
import { AgentError } from '../protocol/errors';
import {
  authKey,
  readStored,
  writeStored,
  assertMcpScope,
  withMcpSettingsLock,
  type McpServer,
  type McpScope,
} from './settings';

interface Credentials {
  client?: OAuthClientInformation;
  tokens?: OAuthTokens;
  expiresAt?: number;
  server?: OAuthAuthorizationServerInformation;
  verifier?: string;
  state?: string;
}

export async function withMcpAuthLock<T>(
  siteId: string,
  id: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
) {
  if (!navigator.locks) return run();
  return navigator.locks.request(authKey(siteId, id), { signal }, run);
}

export class BrowserOAuth implements OAuthClientProvider {
  callback?: URL;
  constructor(
    private scope: McpScope,
    private config: McpServer,
    private interactive: boolean,
    private fetcher: typeof fetch,
  ) {}
  get redirectUrl() {
    if (!globalThis.chrome?.identity)
      throw new AgentError('mcp_oauth', 'OAuth requires the installed extension.');
    return chrome.identity.getRedirectURL('mcp');
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Monkey Agent',
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }
  private async read() {
    await assertMcpScope(this.scope, this.config);
    return (await readStored<Credentials>(authKey(this.scope.siteId, this.config.id))) ?? {};
  }
  private async patch(value: Partial<Credentials>) {
    await withMcpSettingsLock(this.scope.siteId, async () => {
      await writeStored(authKey(this.scope.siteId, this.config.id), {
        ...(await this.read()),
        ...value,
      });
    });
  }
  async tokens() {
    return (await this.read()).tokens;
  }
  async saveTokens(tokens: OAuthTokens) {
    await this.patch({
      tokens,
      expiresAt:
        tokens.expires_in === undefined ? undefined : Date.now() + tokens.expires_in * 1000,
    });
  }
  async clientInformation() {
    return (await this.read()).client;
  }
  async saveClientInformation(client: OAuthClientInformation) {
    await this.patch({ client });
  }
  isClientInformationDynamicallyRegistered() {
    return true;
  }
  async authorizationServerInformation() {
    return (await this.read()).server;
  }
  async saveAuthorizationServerInformation(server: OAuthAuthorizationServerInformation) {
    await this.patch({ server });
  }
  state() {
    return crypto.randomUUID();
  }
  async saveState(state: string) {
    await this.patch({ state });
  }
  async storedState() {
    return (await this.read()).state;
  }
  async saveCodeVerifier(verifier: string) {
    await this.patch({ verifier });
  }
  async codeVerifier() {
    const verifier = (await this.read()).verifier;
    if (!verifier)
      throw new AgentError('mcp_oauth', 'OAuth verification expired. Authorize again.');
    return verifier;
  }
  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier',
    context?: { tokens: OAuthTokens },
  ) {
    const current = await this.read();
    if (
      scope === 'tokens' &&
      context &&
      current.tokens?.access_token !== context.tokens.access_token
    )
      return;
    if (scope === 'all')
      await withMcpSettingsLock(this.scope.siteId, async () => {
        await assertMcpScope(this.scope, this.config);
        await writeStored(authKey(this.scope.siteId, this.config.id), undefined);
      });
    else if (scope === 'client') await this.patch({ client: undefined, server: undefined });
    else if (scope === 'tokens') await this.patch({ tokens: undefined, expiresAt: undefined });
    else await this.patch({ verifier: undefined, state: undefined });
  }
  async redirectToAuthorization(url: URL) {
    if (!this.interactive)
      throw new AgentError(
        'mcp_auth_required',
        `Authorize MCP server “${this.config.id}” from MCP servers before starting a task.`,
      );
    const redirect = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
    if (!redirect) throw new AgentError('mcp_oauth', 'Authorization was cancelled.');
    const callback = new URL(redirect);
    const expected = new URL(this.redirectUrl);
    if (
      callback.origin !== expected.origin ||
      callback.pathname !== expected.pathname ||
      !callback.searchParams.get('state') ||
      callback.searchParams.get('state') !== (await this.storedState())
    )
      throw new AgentError('mcp_oauth', 'OAuth callback did not match the authorization request.');
    if (callback.searchParams.has('error') || !callback.searchParams.get('code'))
      throw new AgentError('mcp_oauth', 'The service did not authorize this connection.');
    this.callback = callback;
  }
  async finish() {
    const callback = this.callback;
    if (!callback) return false;
    this.callback = undefined;
    await auth(this, {
      serverUrl: this.config.url,
      authorizationCode: callback.searchParams.get('code')!,
      callbackState: callback.searchParams.get('state')!,
      callbackIssuer: callback.searchParams.get('iss') ?? undefined,
      fetchFn: this.fetcher,
    });
    await this.patch({ verifier: undefined, state: undefined });
    return true;
  }
  async refreshIfNeeded() {
    const stored = await this.read();
    if (
      stored.tokens?.refresh_token &&
      stored.expiresAt !== undefined &&
      stored.expiresAt < Date.now() + 30000
    )
      await auth(this, { serverUrl: this.config.url, fetchFn: this.fetcher });
  }
}
