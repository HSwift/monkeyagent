import { AgentError } from '../protocol/errors';

/** Only one window may initiate site cleanup; peers join its reset instead. */
export function acquireCleanupLease(id: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request(`monkeyagent:cleanup:${id}`, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          reject(
            new AgentError('busy', 'Site data is already being cleared in another Agent window.'),
          );
          return;
        }
        await new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

/** Controllers share this lease; site cleanup waits until every writer has stopped. */
export function acquireWorkspaceLease(
  id: string,
  mode: LockMode = 'shared',
  signal?: AbortSignal,
): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request(`monkeyagent:workspace:${id}`, { mode, signal }, async () => {
        await new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });
}

/** Locks are automatically released if the DevTools renderer exits. */
export function acquireSessionLease(id: string, wait = false): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks
      .request(
        `monkeyagent:session:${id}`,
        { mode: 'exclusive', ifAvailable: !wait },
        async (lock) => {
          if (!lock) {
            reject(
              new AgentError(
                'session_busy',
                'This conversation is open in another DevTools window. Open a new session or close the other window first.',
              ),
            );
            return;
          }
          await new Promise<void>((release) => resolve(release));
        },
      )
      .catch(reject);
  });
}
