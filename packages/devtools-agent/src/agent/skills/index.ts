const sources = import.meta.glob<string>('./*/SKILL.md', {
  eager: true,
  query: '?raw',
  import: 'default',
});

// Bundled skills use single-line frontmatter metadata; bodies are only read on demand.
export const SKILLS = Object.entries(sources)
  .map(([source, content]) => {
    const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
    const name = header.match(/^name:\s*([a-z0-9-]+)\s*$/m)?.[1];
    const description = header.match(/^description: (.+)$/m)?.[1].trim();
    if (!name || !description || /^[>|]/.test(description) || source !== `./${name}/SKILL.md`)
      throw new Error(
        `Invalid bundled skill metadata: ${source}. Use matching name and a one-line description.`,
      );
    return { name, description, path: `/skills/${name}/SKILL.md`, content };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

export const SKILL_FILES = Object.fromEntries(SKILLS.map(({ path, content }) => [path, content]));
export const SKILL_INDEX = SKILLS.map(
  ({ name, description, path }) => `- ${name}: ${description} Read ${path}`,
).join('\n');
