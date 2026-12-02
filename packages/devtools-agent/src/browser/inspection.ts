/** Small model-facing views; raw AX trees and complete DOM documents stay in the host. */
export interface AXNode {
  nodeId: string;
  parentId?: string;
  childIds?: string[];
  ignored?: boolean;
  ignoredReasons?: { name: string }[];
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  backendDOMNodeId?: number;
  properties?: { name: string; value: { value?: unknown } }[];
}

const CONTROLS = new Set(
  'button link textbox searchbox combobox listbox option checkbox radio switch slider spinbutton tab menuitem menuitemcheckbox menuitemradio treeitem'.split(
    ' ',
  ),
);
const encoder = new TextEncoder();
const text = (value: unknown) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
const clip = (value: string, max: number) => {
  const chars = Array.from(value);
  return chars.length > max ? chars.slice(0, max).join('') + '…' : value;
};

export function formatPageState(
  nodes: AXNode[],
  info: { url: string; title: string },
  max = 3000,
): string {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const prop = (node: AXNode, name: string) =>
    node.properties?.find((property) => property.name === name)?.value.value;
  const hidden = (node: AXNode) =>
    prop(node, 'hidden') === true ||
    node.ignoredReasons?.some((reason) =>
      /^(ariaHiddenElement|ariaHiddenSubtree|inertElement|inertSubtree|notRendered|notVisible)$/.test(
        reason.name,
      ),
    );
  const candidates = nodes.filter((node) => !node.ignored && !hidden(node));
  const dialogs = candidates.filter((node) => node.role?.value === 'dialog');
  const scope =
    dialogs.find((node) => prop(node, 'modal') === true) ??
    dialogs[dialogs.length - 1] ??
    candidates.find((node) => node.role?.value === 'main');
  const roots = scope ? [scope] : nodes.filter((node) => !byId.has(node.parentId ?? ''));
  const lines: string[] = [];
  const visited = new Set<string>();
  let length = 0;
  let shortened = false;
  const add = (line: string) => {
    if (!line || lines[lines.length - 1] === line) return;
    lines.push(line);
    length += Array.from(line).length + 1;
  };
  const walk = (node: AXNode, inside = '') => {
    if (visited.has(node.nodeId) || hidden(node)) return;
    if (length > max || visited.size >= 10000) {
      shortened = true;
      return;
    }
    visited.add(node.nodeId);
    let childInside = inside;
    if (!node.ignored) {
      const role = text(node.role?.value);
      const name = text(node.name?.value);
      const value = text(node.value?.value);
      if (role === 'heading' && name) {
        add(`## ${clip(name, 300)}`);
        childInside = name;
      } else if (
        (CONTROLS.has(role) || (prop(node, 'focusable') === true && !!(name || value))) &&
        Number.isSafeInteger(node.backendDOMNodeId) &&
        node.backendDOMNodeId! > 0
      ) {
        const states: string[] = [];
        for (const key of [
          'checked',
          'selected',
          'expanded',
          'disabled',
          'required',
          'readonly',
          'focused',
        ]) {
          const state = prop(node, key);
          if (state === true) states.push(key);
          else if (key === 'checked' && state === false) states.push('unchecked');
          else if (key === 'expanded' && state === false) states.push('collapsed');
          else if (state === 'mixed') states.push(`${key}=mixed`);
        }
        add(
          `[${node.backendDOMNodeId}] ${role} ${JSON.stringify(clip(name, 300))}` +
            (value ? ` = ${JSON.stringify(clip(value, 300))}` : '') +
            (states.length ? ` ${states.join(' ')}` : ''),
        );
        childInside = `${name} ${value}`;
      } else if ((role === 'StaticText' || role === 'text' || role === 'columnheader') && name) {
        if (!inside.includes(name)) add(clip(name, 500));
        childInside = name;
      }
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) walk(child, childInside);
    }
  };
  roots.forEach((root) => walk(root));
  const header =
    `[page] ${clip(text(info.title), 160)} | ${clip(info.url, 800)}\n` +
    `[scope] ${scope ? `${text(scope.role?.value)} ${JSON.stringify(clip(text(scope.name?.value), 160))}; background content omitted` : 'document'}\n`;
  const chars = Array.from(
    lines.join('\n') ||
      '[empty] No meaningful AX content; use inspect_element(selector) or browser.evaluate().',
  );
  let count = Math.min(max, chars.length);
  shortened ||= count < chars.length;
  const notice =
    '\n[more] Preview shortened. Use inspect_element(selector) for focused DOM details.';
  const render = (n: number) =>
    header + chars.slice(0, n).join('') + (shortened || n < chars.length ? notice : '');
  // Leave room in the existing 8 KiB REPL budget, including JSON quoting of the text.
  if (encoder.encode(JSON.stringify(render(count))).length > 7000) {
    shortened = true;
    let low = 0,
      high = count;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (encoder.encode(JSON.stringify(render(mid))).length <= 7000) low = mid;
      else high = mid - 1;
    }
    count = low;
  }
  return render(count);
}

/** Serialized into the page; keep this function self-contained and read-only. */
function inspectDOM(selector: string) {
  const encoder = new TextEncoder();
  let truncated = false;
  const cut = (value: string, max: number) => {
    const chars = Array.from(value);
    if (chars.length <= max) return value;
    truncated = true;
    return chars.slice(0, max).join('') + '…';
  };
  const plain = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim();
  let found: NodeListOf<Element>;
  try {
    found = document.querySelectorAll(selector);
  } catch {
    return { error: 'invalid_selector', message: 'inspect_element expects a valid CSS selector.' };
  }
  const node = found[0];
  if (found.length > 1) truncated = true;
  const brief = (element: Element | null) =>
    element
      ? {
          tag: element.tagName.toLowerCase(),
          text: cut(plain(element.textContent), 200),
          html: cut(element.outerHTML, 600),
        }
      : null;
  const parent = node?.parentElement;
  const anchors = parent ? [...parent.querySelectorAll('a[href]')] : [];
  if (node?.matches('a[href]') && !anchors.includes(node as HTMLAnchorElement))
    anchors.unshift(node as HTMLAnchorElement);
  if (anchors.length > 6) truncated = true;
  const links = anchors.slice(0, 6).map((anchor) => {
    const href = (anchor as HTMLAnchorElement).href;
    const clipped = cut(href, 1400);
    return {
      text: cut(plain(anchor.textContent), 160),
      href: clipped,
      href_truncated: clipped !== href,
    };
  });
  const attributes: Record<string, string> = {};
  if (node) {
    if (node.attributes.length > 16) truncated = true;
    for (const attribute of [...node.attributes].slice(0, 16))
      attributes[cut(attribute.name, 80)] = cut(attribute.value, 300);
  }
  const rect = node?.getBoundingClientRect();
  const style = node ? getComputedStyle(node) : undefined;
  const result = {
    url: cut(location.href, 1000),
    title: cut(document.title, 160),
    selector,
    matched_count: found.length,
    element: node
      ? {
          tag: node.tagName.toLowerCase(),
          attributes,
          text: cut(plain(node.textContent), 500),
          html: cut(node.outerHTML, 1600),
          visible: node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
          layout: {
            x: rect!.x,
            y: rect!.y,
            width: rect!.width,
            height: rect!.height,
            display: style!.display,
            align_items: style!.alignItems,
            justify_content: style!.justifyContent,
            gap: style!.gap,
            margin_left: style!.marginLeft,
          },
        }
      : null,
    parent: parent
      ? { tag: parent.tagName.toLowerCase(), html: cut(parent.outerHTML, 2000) }
      : null,
    previous_sibling: brief(node?.previousElementSibling ?? null),
    next_sibling: brief(node?.nextElementSibling ?? null),
    links,
    link_count: anchors.length,
    truncated,
    notice: '',
  };
  // Keep structured output useful rather than letting the generic REPL preview hide its middle.
  const fields: { object: Record<string, unknown>; key: string }[] = [];
  const collect = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && !['url', 'selector', 'href', 'tag'].includes(key))
        fields.push({ object: value as Record<string, unknown>, key });
      else if (typeof item === 'object') collect(item);
    }
  };
  collect(result);
  while (encoder.encode(JSON.stringify(result)).length > 6500) {
    const largest = fields
      .filter(({ object, key }) => String(object[key]).length > 32)
      .sort((a, b) => String(b.object[b.key]).length - String(a.object[a.key]).length)[0];
    if (largest) {
      const value = String(largest.object[largest.key]);
      largest.object[largest.key] = cut(value, Math.floor(Array.from(value).length / 2));
    } else if (links.length) {
      links.pop();
      truncated = true;
    } else if (Object.keys(attributes).length) {
      delete attributes[Object.keys(attributes).at(-1)!];
      truncated = true;
    } else if (result.url.length > 100) {
      result.url = cut(result.url, Math.floor(Array.from(result.url).length / 2));
    } else if (result.selector.length > 100) {
      result.selector = cut(result.selector, Math.floor(Array.from(result.selector).length / 2));
    } else break;
  }
  result.truncated = truncated;
  result.notice = truncated
    ? 'Showing the first match; long fields or nearby links may be omitted. Refine the selector or use browser.evaluate() for exact fields.'
    : '';
  return result;
}

export function inspectionExpression(selector: string) {
  return `(${inspectDOM.toString()})(${JSON.stringify(selector)})`;
}

export type ElementInspection = ReturnType<typeof inspectDOM>;
