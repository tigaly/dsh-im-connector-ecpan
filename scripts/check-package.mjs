import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
assert.equal(manifest.type, 'module');
assert.equal(manifest.private, false);
assert.equal(manifest.main, './lib/index.js');
assert.equal(manifest.exports?.['.'], './lib/index.js');
assert.equal(manifest.exports?.['./client'], './lib/client.js');
assert.equal(manifest.exports?.['./safe-connector'], './lib/safe-connector.js');
assert.equal(manifest.dsh?.client?.platform, 'web');
assert.ok(manifest.dsh?.client?.inject?.includes('@deepseek-ai/dsh-client-ui-im-connector'));
assert.ok(manifest.files.includes('lib'));
assert.ok(manifest.files.includes('cordis.patch.yml'));
assert.ok(manifest.files.includes('docs/DETAIL.md'));
assert.ok(manifest.files.includes('docs/CONTRACT.md'));
assert.ok(manifest.files.includes('docs/ROLLBACK.md'));
assert.ok(!manifest.files.includes('docs'), 'docs must be an explicit public-file whitelist');
assert.ok(!manifest.files.includes('docs/MIGRATION.md'), 'internal migration notes must not be published');
assert.ok(!manifest.files.includes('docs/PUBLISH.md'), 'internal publish planning must not be shipped');
for (const language of ['en', 'zh']) {
  const locale = JSON.parse(await readFile(resolve(root, `locale/${language}.json`), 'utf8'));
  const detail = locale.meta?.detail;
  assert.ok(detail, `${language} must declare its detail document`);
  assert.ok(manifest.files.includes(detail), `${language} detail document is excluded from npm: ${detail}`);
  assert.ok((await readFile(resolve(root, detail), 'utf8')).trim(), `${language} detail document is empty`);
}
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
// `dsh` is the compatibility gate DSH applies at load time. It must name the
// oldest release line the connector was built and tested against; `^0.3.0-rc.3`
// accepts every later 0.3.0-rc.* (rc.4, rc.5, ...) while rejecting 0.4.x, so the
// row keeps loading as DSH moves forward. Declaring an older line than tested
// makes DSH reject the row as incompatible and the whole IM stack goes pending.
//
// The `@deepseek-ai/dsh-*` peers use the same caret range on purpose. Pinning
// them exactly (as 0.1.19 and earlier did with `0.3.0-rc.3`) makes pnpm report a
// peer conflict on every install once DSH ships rc.4 or newer, even though the
// connector runs fine — the range keeps installs quiet without widening what is
// actually loaded, because DSH supplies these packages itself.
for (const [field, expected] of Object.entries({ node: '>=22.19', dsh: '^0.3.0-rc.3 || ^0.4.0-rc.1' })) {
  assert.equal(manifest.engines?.[field], expected);
}
const peers = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-im-core',
  '@deepseek-ai/dsh-im-connector',
  '@deepseek-ai/schemastery',
];
for (const peer of peers) assert.ok(manifest.peerDependencies?.[peer], `missing peer dependency ${peer}`);

// Hard guard: a `@deepseek-ai/dsh-*` peer must stay a range. An exact pin makes
// pnpm report a peer conflict on every install as soon as DSH ships a newer
// release candidate, which buries real install errors in noise.
for (const peer of ['@deepseek-ai/dsh-client-ui-im-connector', '@deepseek-ai/dsh-im-bundle', '@deepseek-ai/dsh-im-connector']) {
  const range = manifest.peerDependencies?.[peer];
  assert.ok(range, `missing peer dependency ${peer}`);
  assert.ok(/^[\^~>]/.test(range),
    `${peer} must be a range, not the exact version ${range}: an exact pin reports a peer conflict on every install against a newer DSH release`);
}
const buildScript = await readFile(resolve(root, 'scripts/build.mjs'), 'utf8');
for (const peer of peers) {
  assert.ok(buildScript.includes(`'${peer}'`), `peer is not external in build.mjs: ${peer}`);
}

const patch = await readFile(resolve(root, 'cordis.patch.yml'), 'utf8');
assert.match(patch, /\bid:\s*im-connector-ecpan\s*$/m);
assert.match(patch, /\bname:\s*['"]?@tigaly\/dsh-im-connector-ecpan['"]?\s*$/m);
assert.match(patch, /\bhttp:\s*im\s*$/m);
assert.match(patch, /id:\s*im-connector\s*\n\s*disabled:\s*true\s*$/m);
assert.match(patch, /id:\s*im-connector-safe\s*\n\s*name:\s*['"]?@tigaly\/dsh-im-connector-ecpan\/safe-connector['"]?\s*$/m);

const require = createRequire(import.meta.url);
const officialPatch = await readFile(require.resolve('@deepseek-ai/dsh-im-bundle/cordis.patch.yml'), 'utf8');
assert.match(officialPatch, /id:\s*im-connector\s*$/m);
assert.match(officialPatch, /id:\s*im-connector-ui\s*$/m);

const lib = resolve(root, 'lib/index.js');
const bundle = await readFile(lib, 'utf8');
assert.ok(bundle.length > 0, 'empty bundle');
assert.ok(!isAbsolute(relative(root, lib)) && !relative(root, lib).startsWith('..'));
const roots = new Set([root, await realpath(root)]);
for (const sourceRoot of roots) {
  for (const separator of ['\\', '/']) {
    const absolute = sourceRoot.split(/[\\/]/).join(separator);
    assert.ok(!bundle.includes(absolute), `bundle contains source absolute path: ${absolute}`);
  }
}
assert.ok(!bundle.includes('file:///'), 'bundle contains a file URL');
assert.ok(!/(?:\/\/|\/\*+|\*)\s*(?:TODO\b|PLACEHOLDER\b|Not implemented\b)/i.test(bundle),
  'bundle contains an unfinished implementation comment');
for (const match of bundle.matchAll(/(?:from\s*|import\s*)["'](@deepseek-ai\/[^"']+)["']/g)) {
  const specifier = match[1];
  assert.ok(peers.some(peer => specifier === peer || specifier.startsWith(`${peer}/`)),
    `bundle has a non-peer DeepSeek import: ${specifier}`);
}
assert.ok(!bundle.includes('../provider/index.mjs'), 'provider must be bundled rather than resolved from source at runtime');

const exported = await import(pathToFileURL(lib).href);
assert.equal(exported.name, 'im-connector-ecpan');
assert.deepEqual(exported.inject, ['imConnector', 'http']);
assert.equal(typeof exported.apply, 'function');
assert.equal(exported.platform?.id, 'ecpan');
assert.equal(typeof exported.platform?.adapterConfig, 'function');
// Policy admission gate surface (added in 0.2.0).
assert.equal(exported.ECPAN_POLICY_ADMISSION_VERSION, 1);
assert.equal(typeof exported.policySourcesForBot, 'function');
assert.equal(typeof exported.policySourceId, 'function');
assert.equal(typeof exported.isConnectorSourceId, 'function');
assert.equal(typeof exported.registerEcpanPolicyAdmission, 'function');
const safeConnectorBundle = await readFile(resolve(root, 'lib/safe-connector.js'), 'utf8');
for (const member of ['holdEcpanAdmissionPending', 'installEcpanPolicyGate', 'clearEcpanPolicyGate',
  'enableEcpanLegacyFallback', 'refreshEcpanAdmission', 'provideSource']) {
  assert.ok(safeConnectorBundle.includes(member), `safe-connector bundle is missing ${member}`);
}

const client = await readFile(resolve(root, 'lib/client.js'), 'utf8');
assert.ok(client.includes('window.__ModuleLoader__.load'));
assert.ok(client.includes(manifest.name));
assert.ok(client.includes('plugins.bundle.config'));
assert.ok(!client.includes('node:fs') && !client.includes('node:path') && !client.includes('node:crypto'));
for (const sourceRoot of roots) {
  for (const separator of ['\\', '/']) {
    const absolute = sourceRoot.split(/[\\/]/).join(separator);
    assert.ok(!client.includes(absolute), `client bundle contains source absolute path: ${absolute}`);
  }
}
console.log('Package manifest, exports, patch, external peers and source-path hygiene are valid.');
