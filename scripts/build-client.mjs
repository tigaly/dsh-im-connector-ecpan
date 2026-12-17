import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const outfile = resolve(root, 'lib/client.js');
await mkdir(dirname(outfile), { recursive: true });

const result = await build({
  entryPoints: [resolve(root, 'src/client/index.mjs')],
  outfile,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2020',
  sourcemap: false,
  sourcesContent: false,
  minify: true,
  legalComments: 'none',
  logLevel: 'info',
  write: false,
  external: ['react', 'react/jsx-runtime'],
});

if (result.outputFiles?.length !== 1) throw new Error('Client build did not produce exactly one artifact.');
const bundled = result.outputFiles[0].text;
const artifact = `window.__ModuleLoader__.load({id:${JSON.stringify(manifest.name)},factory:function(require){var module={exports:{}};var exports=module.exports;\n${bundled}\nreturn module.exports;}});\n`;
await writeFile(outfile, artifact, 'utf8');
