import type { AgentDB } from './database';
import { AgentError } from '../protocol/errors';

/** Caller owns the session lease, or an exclusive workspace lease for site cleanup. */
export async function deleteSession(db: AgentDB, workspaceId: string, sessionId: string) {
  const tx = db.transaction(
    ['workspaces', 'sessions', 'conversations', 'runs', 'operations', 'artifacts'],
    'readwrite',
  );
  const session = await tx.objectStore('sessions').get(sessionId);
  if (!session || session.workspaceId !== workspaceId) {
    await tx.done;
    throw new AgentError(session ? 'site_scope' : 'not_found', 'Session not found in this site.');
  }
  await tx.objectStore('conversations').delete(sessionId);
  for (const name of ['runs', 'operations'] as const) {
    const store = tx.objectStore(name);
    for (const key of await store.index('sessionId').getAllKeys(sessionId)) await store.delete(key);
  }
  const artifacts = tx.objectStore('artifacts');
  for (const artifact of await artifacts.index('workspaceId').getAll(workspaceId))
    if (artifact.sessionId === sessionId) await artifacts.delete(artifact.id);
  await tx.objectStore('sessions').delete(sessionId);
  const workspace = await tx.objectStore('workspaces').get(workspaceId);
  if (workspace)
    await tx.objectStore('workspaces').put({
      ...workspace,
      lastSessionByTab: Object.fromEntries(
        Object.entries(workspace.lastSessionByTab ?? {}).filter(([, id]) => id !== sessionId),
      ),
      artifactsRevision: crypto.randomUUID(),
      updatedAt: Date.now(),
    });
  await tx.done;
}

/** Agent's own database only. Never touches the host script store or website storage. */
export async function clearWorkspace(db: AgentDB, workspaceId: string) {
  const tx = db.transaction(
    ['workspaces', 'sessions', 'files', 'conversations', 'runs', 'operations', 'artifacts'],
    'readwrite',
  );
  for (const name of ['sessions', 'files', 'runs', 'operations', 'artifacts'] as const) {
    const store = tx.objectStore(name);
    for (const key of await store.index('workspaceId').getAllKeys(workspaceId)) {
      if (name === 'sessions') await tx.objectStore('conversations').delete(key);
      await store.delete(key);
    }
  }
  await tx.objectStore('workspaces').delete(workspaceId);
  await tx.done;
}
