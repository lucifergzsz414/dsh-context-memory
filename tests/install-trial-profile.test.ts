import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const project = resolve(import.meta.dirname, '..');
const scratch = join(project, '.test-runs');
mkdirSync(scratch, {recursive: true});

function fixture() {
  const root = mkdtempSync(join(scratch, 'trial-installer-'));
  const home = join(root, 'trial home'), tool = join(root, 'tools/install-trial-profile.mjs');
  mkdirSync(join(root, 'tools'));
  copyFileSync(join(project, 'tools/install-trial-profile.mjs'), tool);
  for (const name of ['package.json', 'cordis.patch.yml', 'LICENSE']) copyFileSync(join(project, name), join(root, name));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/index.js'), 'export const name = "fixture";\n');
  const install = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], {
    cwd: root, env: {...process.env, DSH_HOME: home}, encoding: 'utf8',
  });
  return {root, home, install};
}

test('trial profile previews paths and launch command by default without creating DSH_HOME', () => {
  const {home, install} = fixture();
  for (const args of [[], ['--dry-run']]) {
    const run = install(...args);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Dry run/);
    assert.ok(run.stdout.includes(home));
    assert.match(run.stdout, /cordis\.patch\.yml/);
    assert.match(run.stdout, /context-memory-archive\.jsonl/);
    assert.match(run.stdout, /dsh --profile context-memory-trial/);
    assert.equal(existsSync(home), false);
  }
});

test('trial apply installs a local bundle with an isolated archive, and refuses a second installation', () => {
  const {root, home, install} = fixture();
  const target = join(root, 'explicit home');
  const args = ['--apply', '--dsh-home', target, '--profile', 'trial-7'];
  const run = install(...args);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(existsSync(home), false);
  const profile = join(target, 'profiles/trial-7');
  const read = (path: string) => readFileSync(join(profile, path), 'utf8');
  assert.deepEqual(JSON.parse(read('package.json')).dsh.profile.bundles, [
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@lucifergzsz/dsh-context-memory',
  ]);
  type Patch = {id: string; config: Record<string, string>};
  const config = new Map((JSON.parse(read('cordis.patch.yml')) as Patch[]).map(p => [p.id, p.config]));
  assert.deepEqual(config.get('tools'), {});
  assert.equal(config.get('context-memory')?.archivePath, join(profile, 'context-memory-archive.jsonl'));
  assert.equal(config.get('session-persistence-jsonl')?.root, join(profile, 'sessions'));
  const bundle = 'node_modules/@lucifergzsz/dsh-context-memory/';
  assert.deepEqual(readFileSync(join(profile, bundle, 'LICENSE')), readFileSync(join(project, 'LICENSE')));
  const packageInfo = JSON.parse(read(bundle + 'package.json'));
  assert.match(read(bundle + packageInfo.dsh.bundle.patch), /name: '@lucifergzsz\/dsh-context-memory'/);
  assert.equal(read(bundle + packageInfo.exports['.'].default), readFileSync(join(root, 'dist/index.js'), 'utf8'));
  assert.equal(read('context-memory-archive.jsonl'), '');
  writeFileSync(join(profile, 'context-memory-archive.jsonl'), 'preserve contents');
  assert.notEqual(install(...args).status, 0);
  assert.equal(read('context-memory-archive.jsonl'), 'preserve contents');
});

test('trial --no-archive keeps the normal toolset and creates no archive', () => {
  const {install, home} = fixture();
  assert.equal(install('--apply', '--no-archive').status, 0);
  const profile = join(home, 'profiles/context-memory-trial');
  assert.doesNotMatch(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), /archivePath/);
  assert.equal(existsSync(join(profile, 'context-memory-archive.jsonl')), false);
});

test('trial installer rejects unsafe names, missing builds, and linked destinations without writing', () => {
  const {root, home, install} = fixture();
  for (const name of ['default', 'DEFAULT', '../escape', 'node_modules', 'default.'])
    assert.notEqual(install('--apply', '--profile', name).status, 0);
  assert.equal(existsSync(home), false);
  const outside = join(root, 'outside'); mkdirSync(outside);
  symlinkSync(outside, home, 'junction');
  assert.notEqual(install('--apply').status, 0);
  assert.deepEqual(readdirSync(outside), []);
  const other = join(root, 'real home');
  mkdirSync(join(other, 'profiles'), {recursive: true});
  symlinkSync(outside, join(other, 'profiles/context-memory-trial'), 'junction');
  assert.notEqual(install('--apply', '--dsh-home', other).status, 0);
  assert.deepEqual(readdirSync(outside), []);
  const bare = join(root, 'bare/tools');
  mkdirSync(bare, {recursive: true});
  copyFileSync(join(root, 'tools/install-trial-profile.mjs'), join(bare, 'install.mjs'));
  const unbuilt = spawnSync(process.execPath, [join(bare, 'install.mjs'), '--apply', '--dsh-home', join(root,'unbuilt')], {encoding:'utf8'});
  assert.notEqual(unbuilt.status, 0);
  assert.match(unbuilt.stderr, /dist\/index\.js/);
  assert.equal(existsSync(join(root, 'unbuilt')), false);
});
