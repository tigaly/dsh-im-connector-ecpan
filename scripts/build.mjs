import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outfile = resolve(root, 'lib/index.js');
await mkdir(dirname(outfile), { recursive: true });

await build({
  entryPoints: [resolve(root, 'src/official/index.mjs')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  sourcesContent: false,
  metafile: false,
  logLevel: 'info',
  external: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/cordis-plugin-im-core',
    '@deepseek-ai/dsh-im-connector',
    '@deepseek-ai/schemastery',
  ],
});

await build({
  entryPoints: [resolve(root, 'src/official/safe-connector.mjs')],
  outfile: resolve(root, 'lib/safe-connector.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: false,
  sourcesContent: false,
  metafile: false,
  logLevel: 'info',
  external: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/cordis-plugin-im-core',
    '@deepseek-ai/dsh-im-connector',
    '@deepseek-ai/schemastery',
  ],
});
