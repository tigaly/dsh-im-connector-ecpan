import { defineMode, ElementRegistry } from '@deepseek-ai/cordis-plugin-im-core';

function resourceMeta(element) {
  return {
    ...typeof element.attrs.name === 'string' && element.attrs.name.trim()
      ? { name: element.attrs.name.trim() } : {},
    ...element.type === 'img' && typeof element.attrs.alt === 'string' && element.attrs.alt.trim()
      && !element.attrs.name ? { name: element.attrs.alt.trim() } : {},
    ...typeof element.attrs.mime === 'string' && element.attrs.mime.trim()
      ? { mime: element.attrs.mime.trim() } : {},
  };
}

function assemble(nodes) {
  let text = '';
  let previousBlock = false;
  const resources = [];
  const paragraphBoundary = () => {
    if (text && !text.endsWith('\n\n')) text += text.endsWith('\n') ? '\n' : '\n\n';
  };
  const append = items => {
    for (const node of items) {
      if (node.resource) {
        resources.push(node.resource);
        continue;
      }
      if (node.children) {
        if (text) paragraphBoundary();
        append(node.children);
        previousBlock = true;
        continue;
      }
      if (text && previousBlock) paragraphBoundary();
      text += node.text;
      previousBlock = false;
    }
  };
  append(nodes);
  return [{ text, resources }];
}

/** Native text + image/file mode. Resource I/O belongs exclusively to core prepare/upload. */
export function createEcpanTextMode() {
  const elements = new ElementRegistry()
    .register('text', element => ({ text: element.attrs.content }))
    .register('p', (element, ctx) => ({ children: ctx.render(element.children) }))
    .register('br', () => ({ text: '\n' }))
    .register('img', (element, ctx) => ({
      resource: ctx.resource('image', element.attrs.src, resourceMeta(element)),
    }))
    .register('file', (element, ctx) => ({
      resource: ctx.resource('file', element.attrs.src, resourceMeta(element)),
    }));
  return defineMode()({
    id: 'text',
    elements,
    limits: { 'limit.text.chars': 64_000, 'limit.message.parts': 1 },
    assemble,
    check(draft) {
      const violations = [];
      if (draft.text.length > 64_000) {
        violations.push({
          kind: 'size', key: 'limit.text.chars', limit: 64_000, actual: draft.text.length,
          message: 'Ecpan text exceeds 64000 characters',
        });
      }
      if (draft.resources.length > 8) {
        violations.push({
          kind: 'size', key: 'limit.elements', limit: 8, actual: draft.resources.length,
          message: 'Ecpan accepts at most 8 attachments per send',
        });
      }
      return violations;
    },
    serialize(message, ctx) {
      return {
        text: message.draft.text,
        attachments: message.draft.resources.map(ref => {
          const resolved = message.resolved.get(ref);
          const extra = resolved?.extra;
          if (!extra || typeof extra.contentBase64 !== 'string'
            || typeof extra.fileName !== 'string' || typeof extra.mediaType !== 'string') {
            throw new TypeError(`Ecpan ${ref.kind} resource was not prepared by the adapter upload hook.`);
          }
          return {
            kind: ref.kind,
            fileName: extra.fileName,
            mediaType: extra.mediaType,
            contentBase64: extra.contentBase64,
          };
        }),
        ...ctx.quote === undefined ? {} : { quote: ctx.quote },
      };
    },
  });
}
