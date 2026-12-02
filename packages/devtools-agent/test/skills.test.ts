// @vitest-environment node
import 'fake-indexeddb/auto';
import { expect, it, vi } from 'vitest';
import { SKILLS } from '../src/agent/skills';
import { INSTRUCTIONS } from '../src/agent/prompt';
import { WorkspaceService } from '../src/workspace/service';
import { openAgentDB } from '../src/workspace/database';
import { FileTools } from '../src/agent/file-tools';

it('advertises skill metadata without inlining the bodies and loads them through ordinary read-only file tools', async () => {
  const db = await openAgentDB(crypto.randomUUID());
  try {
    const workspace = await WorkspaceService.create(db, 'https://example.com');
    const sources = vi.fn(async () => {
      throw new Error('Source discovery should stay lazy');
    });
    workspace.sources = { list: sources, read: vi.fn() };
    const tools = new FileTools(workspace);
    const listed = await tools.glob({ path: '/skills', pattern: '**/SKILL.md' });
    expect(listed.files.sort()).toEqual(SKILLS.map((s) => s.path).sort());
    for (const skill of SKILLS) {
      expect(INSTRUCTIONS).toContain(skill.path);
      expect(INSTRUCTIONS).toContain(skill.description);
      expect(INSTRUCTIONS).not.toContain(skill.content);
      const loaded = await tools.read({ file_path: skill.path });
      expect(loaded.truncated).toBe(false);
      expect(await tools.readRecord(skill.path, { offset: 2, limit: 20 })).toMatchObject({
        content: skill.content.slice(2, 22),
        offset: 2,
        totalLength: skill.content.length,
        truncated: true,
      });
      expect(await tools.readFile(skill.path)).toBe(skill.content);
      await expect(
        tools.write({ file_path: skill.path, content: 'changed' }),
      ).rejects.toMatchObject({ code: 'read_only' });
    }
    expect(sources).not.toHaveBeenCalled();
    db.close();
    // Bundled skills are resources, not files that depend on an IndexedDB transaction.
    expect((await workspace.list('/skills')).length).toBe(SKILLS.length);
  } finally {
    db.close();
  }
});
