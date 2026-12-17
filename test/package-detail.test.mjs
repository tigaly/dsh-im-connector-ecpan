/**
 * 独立验收：locale meta.detail 声明的详细介绍必须真的进入 npm 包。
 *
 * 缺陷复现（图 1）：locale/*.json 声明 "docs/DETAIL.md"，但 package.json 的
 * files 白名单漏掉了它，发布的 tgz 里没有该文件。DSH 0.3.0-rc.2 的
 * document.js 在 readPackageDocument 里按 meta.detail 读文件，读不到就抛
 * DetailFailure("invalid")，插件详情页于是显示“插件声明的详细介绍文件无效”。
 *
 * 本测试只依赖 Node 内建模块；不需要安装依赖、不发起任何网络请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

/** 与 DSH document.js 的 detailPath() 等价：包内相对的 Markdown 路径，不得越界。 */
function assertValidDetailPath(detail, label) {
  assert.equal(typeof detail, 'string', `${label}: meta.detail 必须是字符串`);
  assert.ok(detail.trim() !== '', `${label}: meta.detail 不能为空`);
  assert.ok(!detail.includes('\\'), `${label}: meta.detail 不能包含反斜杠`);
  assert.ok(!/^[A-Za-z][A-Za-z\d+.-]*:/u.test(detail), `${label}: meta.detail 不能是绝对路径/URL`);
  assert.ok(!detail.split('/').some((segment) => segment === '' || segment === '.' || segment === '..'),
    `${label}: meta.detail 不能包含空段或 . / ..`);
  assert.ok(/\.(?:md|markdown)$/iu.test(detail), `${label}: meta.detail 必须指向 Markdown`);
}

/** 极简 tar 读取：返回条目路径列表（支持 ustar 前缀字段）。 */
function tarEntries(tgzPath) {
  const tar = gunzipSync(readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, end) => header.subarray(start, end).toString('utf8').replace(/\0.*$/su, '');
    const name = field(0, 100);
    const prefix = field(345, 500);
    const sizeRaw = field(124, 136).trim();
    const size = sizeRaw === '' ? 0 : Number.parseInt(sizeRaw, 8);
    entries.push(prefix === '' ? name : `${prefix}/${name}`);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

function declaredDetails() {
  const localeDir = resolve(root, 'locale');
  const found = [];
  for (const name of readdirSync(localeDir).filter((entry) => entry.endsWith('.json'))) {
    const locale = JSON.parse(readFileSync(resolve(localeDir, name), 'utf8'));
    if (locale.meta?.detail !== undefined) found.push({ locale: `locale/${name}`, detail: locale.meta.detail });
  }
  return found;
}

test('locale meta.detail 是合法相对 Markdown 路径且文件非空', () => {
  const details = declaredDetails();
  assert.ok(details.length > 0, '至少一个 locale 必须声明详细介绍');
  for (const { locale, detail } of details) {
    assertValidDetailPath(detail, locale);
    const file = resolve(root, detail);
    assert.ok(existsSync(file), `${locale}: 声明的文件不存在：${detail}`);
    assert.ok(readFileSync(file, 'utf8').trim() !== '', `${locale}: ${detail} 内容为空`);
  }
});

test('npm pack 实际文件列表包含每个 locale 声明的详细介绍', () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packJson = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'ignore'],
  });
  const packed = new Set(JSON.parse(packJson)[0].files.map((file) => file.path));
  for (const { locale, detail } of declaredDetails()) {
    assert.ok(packed.has(detail), `${locale} 声明的 ${detail} 未进入 npm 包（files 白名单遗漏）`);
  }
  assert.ok(packed.has('package.json'));
});

test('dist 中当前版本的 tgz 也包含每个 locale 声明的详细介绍（发布产物不与源码脱节）', (t) => {
  const name = manifest.name.replace(/^@[^/]+\//u, '');
  // 交付物可能落在隔离卷（打包脚本的输出目录），用 CONNECTOR_TGZ_DIR 指向它即可复验真实产物。
  const tgzDir = process.env.CONNECTOR_TGZ_DIR || resolve(root, 'dist');
  if (!existsSync(tgzDir)) {
    t.diagnostic(`产物目录不存在：${tgzDir}`);
    return;
  }
  const candidates = readdirSync(tgzDir)
    .filter((entry) => entry.endsWith('.tgz'))
    .filter((entry) => entry.startsWith(`${name}-${manifest.version}.tgz`)
      || entry === `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`);
  if (candidates.length === 0) {
    t.diagnostic(`dist 里没有 ${manifest.name}@${manifest.version} 的 tgz；打包后需重跑本用例`);
    return;
  }
  for (const candidate of candidates) {
    const entries = new Set(tarEntries(resolve(tgzDir, candidate)));
    for (const { locale, detail } of declaredDetails()) {
      assert.ok(entries.has(`package/${detail}`), `${candidate} 缺少 ${detail}（${locale} 声明）`);
    }
  }
});
