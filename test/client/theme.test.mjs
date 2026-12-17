import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('panel states use DSH alias tokens without currentColor or color-mix fallbacks', async () => {
  const source = await readFile(new URL('../../src/client/panel.mjs', import.meta.url), 'utf8');
  const styles = source.match(/const styles = `([\s\S]*?)`;/)?.[1];
  assert.ok(styles, 'panel styles must be statically inspectable');
  assert.doesNotMatch(styles, /currentColor|color-mix/i);
  const expectedTokens = [
    '--dsw-alias-label-primary',
    '--dsw-alias-label-secondary',
    '--dsw-alias-label-tertiary',
    '--dsw-alias-border-l2',
    '--dsw-alias-border-l3',
    '--dsw-alias-border-l4',
    '--dsw-alias-state-business-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-interactive-bg-hover',
    '--dsw-alias-bg-layer-1',
    '--dsw-focus-ring-width',
    '--dsw-focus-ring-color',
  ].sort();
  const actualTokens = [...new Set(
    [...styles.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]),
  )].sort();
  assert.deepEqual(actualTokens, expectedTokens, 'every CSS variable must be a known DSH token');
  assert.match(styles, /\.ecpan-connect__message--error\{[^}]*state-error-primary/);
  assert.match(styles, /\.ecpan-connect__message--success\{[^}]*state-business-primary/);
  for (const selector of ['.ecpan-connect__input:focus', '.ecpan-connect__button:focus-visible']) {
    const escaped = selector.replace(/[.*:]/g, character => `\\${character}`);
    const rule = styles.match(new RegExp(`${escaped}\\{[^}]*\\}`))?.[0];
    assert.ok(rule?.includes('var(--dsw-focus-ring-width)'), `${selector} must use the DSH focus width`);
    assert.ok(
      rule?.includes('var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))'),
      `${selector} must use the DSH focus color with the business-primary fallback`,
    );
  }
});
