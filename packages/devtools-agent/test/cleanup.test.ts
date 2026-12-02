import 'fake-indexeddb/auto';
import { afterEach, expect, it } from 'vitest';
import { openAgentDB, type AgentDB } from '../src/workspace/database';
import { WorkspaceService } from '../src/workspace/service';
import { SessionService } from '../src/workspace/session';
import { clearWorkspace, deleteSession } from '../src/workspace/cleanup';

const databases: AgentDB[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

async function seed() {
  const db = await openAgentDB(crypto.randomUUID());
  databases.push(db);
  const sites = await Promise.all(
    ['https://one.example.com/', 'https://example.org/'].map((url) =>
      WorkspaceService.create(db, url),
    ),
  );
  const sessions = [];
  for (const [index, workspace] of [sites[0], sites[0], sites[1]].entries()) {
    const session = await SessionService.create(
      db,
      workspace.id,
      `https://${(await workspace.metadata()).site}/`,
      index + 1,
    );
    await session.activate((await session.metadata()).targetUrl, index + 1);
    await db.put('conversations', {
      id: session.id,
      messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: session.id }] }],
    });
    await db.put('runs', {
      id: `run-${index}`,
      sessionId: session.id,
      workspaceId: workspace.id,
      status: 'completed',
      startedAt: 1,
      queued: [],
    });
    await db.put('operations', {
      id: `operation-${index}`,
      sessionId: session.id,
      workspaceId: workspace.id,
      name: 'repl',
      input: {},
      status: 'completed',
      startedAt: 1,
    });
    workspace.sessionId = session.id;
    await workspace.artifact(
      new Blob([session.id], { type: 'text/plain' }),
      `session-${index}.txt`,
    );
    sessions.push(session);
  }
  for (const site of sites) {
    const file = await site.write('/workspace/shared.js', site.id);
    await site.bind(file.path, {
      path: file.path,
      scriptId: 'installed',
      fileRevision: file.revision,
      scriptRevision: 'host-revision',
      enabled: true,
    });
  }
  return { db, sites, sessions };
}

it('deletes a session and its owned records, preserving shared files, bindings and other sessions', async () => {
  const {
    db,
    sites: [site],
    sessions: [a, b, other],
  } = await seed();
  const before = await site.metadata();
  const file = await site.read('/workspace/shared.js');
  site.sessionId = undefined;
  const sharedArtifact = await site.artifact(new Blob(['shared'], { type: 'text/plain' }));
  await deleteSession(db, site.id, a.id);
  for (const store of ['sessions', 'conversations'] as const)
    expect(await db.get(store, a.id)).toBeUndefined();
  for (const store of ['runs', 'operations'] as const)
    expect(await db.getAllFromIndex(store, 'sessionId', a.id)).toEqual([]);
  expect((await db.getAll('artifacts')).some((item) => item.sessionId === a.id)).toBe(false);
  expect(await db.get('artifacts', sharedArtifact.id)).toBeDefined();
  expect(await b.metadata()).toBeDefined();
  expect(await other.metadata()).toBeDefined();
  expect((await db.get('conversations', b.id))?.messages).toHaveLength(1);
  expect(await site.read(file.path)).toEqual(file);
  expect((await site.metadata()).bindings).toEqual(before.bindings);
  expect(Object.values((await site.metadata()).lastSessionByTab ?? {})).toEqual([b.id]);
});

it('rejects foreign and missing sessions without deleting their data', async () => {
  const {
    db,
    sites: [site],
    sessions: [, , other],
  } = await seed();
  await expect(deleteSession(db, site.id, other.id)).rejects.toMatchObject({ code: 'site_scope' });
  await expect(deleteSession(db, site.id, 'missing')).rejects.toMatchObject({ code: 'not_found' });
  expect(await other.metadata()).toBeDefined();
  expect(await db.count('conversations')).toBe(3);
});

it('clears every site-owned store, preserves the other site and starts a fresh generation', async () => {
  const {
    db,
    sites: [site, other],
    sessions,
  } = await seed();
  const generation = (await site.metadata()).generation;
  const otherMetadata = await other.metadata();
  const otherFiles = await other.allFiles();
  await clearWorkspace(db, site.id);
  expect(await db.get('workspaces', site.id)).toBeUndefined();
  for (const store of ['sessions', 'files', 'runs', 'operations', 'artifacts'] as const)
    expect(await db.getAllFromIndex(store, 'workspaceId', site.id)).toEqual([]);
  expect(await db.getAllKeys('conversations')).toEqual([sessions[2].id]);
  expect(await other.metadata()).toEqual(otherMetadata);
  expect(await other.allFiles()).toEqual(otherFiles);
  const fresh = await WorkspaceService.create(db, 'https://two.example.com/');
  expect((await fresh.metadata()).generation).not.toBe(generation);
  expect((await fresh.metadata()).bindings).toEqual({});
  expect((await fresh.metadata()).lastSessionByTab).toBeUndefined();
});
