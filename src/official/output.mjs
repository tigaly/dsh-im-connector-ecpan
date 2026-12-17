import { h } from '@deepseek-ai/cordis-plugin-im-core';

export const ECPAN_FINAL_TEXT_OUTPUT = 'ecpan-final-text';

/** Assistant-authored text only; reasoning and tool previews are not chat replies. */
export function finalTextOf(activity) {
  return activity.segments
    .filter(segment => segment.kind === 'text' && typeof segment.text === 'string')
    .map(segment => segment.text)
    .join('\n');
}

/**
 * Publish one markdown message when a turn completes successfully. The official
 * output registry supplies session attribution, trigger quote and thread through io.
 */
export function createEcpanFinalTextRenderer() {
  return {
    id: ECPAN_FINAL_TEXT_OUTPUT,
    begin(_activity, io) {
      let ended = false;
      return {
        update() {},
        async end(activity) {
          // The registry already guarantees one end per turn. Keep the renderer
          // idempotent as well so a host shutdown cannot repeat a publication.
          if (ended) return;
          ended = true;
          if (activity.status !== 'done') return;
          const text = finalTextOf(activity);
          if (!text.trim()) return;
          await io.send(h.markdown(text));
        },
      };
    },
  };
}

export function registerEcpanFinalTextOutput(ctx) {
  return ctx.effect(() => ctx.im.outputs.register(createEcpanFinalTextRenderer()));
}
