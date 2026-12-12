import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const project = resolve(import.meta.dirname, '..');
const plugin = '@lucifergzsz/dsh-context-memory';

function checkDirectoryPath(path) {
  const parent = dirname(path);
  if (parent !== path) checkDirectoryPath(parent);
  const stat = lstatSync(path, {throwIfNoEntry: false});
  if (stat && !stat.isDirectory()) throw Error('Directory or unlinked path required: ' + path);
}

function main() {
  const {values} = parseArgs({options: {
    apply: {type: 'boolean'}, 'dry-run': {type: 'boolean'}, 'no-archive': {type: 'boolean'},
    'dsh-home': {type: 'string'}, profile: {type: 'string', default: 'context-memory-trial'},
  }});
  if (values.apply && values['dry-run']) throw Error('Choose either --apply or --dry-run.');
  const name = values.profile;
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(name) || name.endsWith('.') ||
      /^(default|node_modules)$/i.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    throw Error('Invalid or reserved trial profile name: ' + name);
  if (!statSync(join(project, 'dist', 'index.js'), {throwIfNoEntry: false})?.isFile())
    throw Error('Build dist/index.js with npm run build first.');
  const selected = values['dsh-home'] ?? (process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'));
  if (!selected.trim()) throw Error('--dsh-home requires a directory.');
  const home = resolve(selected.replace(/^~(?=[\\/]|$)/, () => homedir()));
  const profiles = join(home, 'profiles');
  const profile = join(profiles, name);
  checkDirectoryPath(profiles);
  if (lstatSync(profile, {throwIfNoEntry: false})) throw Error('Profile already exists: ' + profile);

  const modules = join('node_modules', plugin);
  const archive = 'context-memory-archive.jsonl';
  const manifest = {name: 'dsh-context-memory-trial-profile', private: true, dsh: {profile: {
    bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', plugin],
  }}};
  const patch = [
    // Replacing this config restores the 0.1 native default even if DSH_TOOLS_MODE is set.
    // In 0.2 the base bundle mounts the native executor and tools.mode was removed.
    {id: 'tools', config: {}},
    {id: 'session-persistence-jsonl', config: {root: join(profile, 'sessions')}},
    {id: 'storage-json', config: {root: join(profile, 'storages')}},
  ];
  if (!values['no-archive']) patch.push({id: 'context-memory', config: {archivePath: join(profile, archive)}});
  const generated = new Map([
    ['package.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['cordis.patch.yml', JSON.stringify(patch, null, 2) + '\n'],
  ]);
  if (!values['no-archive']) generated.set(archive, '');
  const copies = ['package.json', 'cordis.patch.yml', 'LICENSE'];
  function listBuild(dir) {
    for (const entry of readdirSync(join(project, dir), {withFileTypes: true})) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) listBuild(path);
      else if (entry.isFile()) copies.push(path);
      else throw Error('Unexpected build artifact: ' + path);
    }
  }
  listBuild('dist');
  const files = [...generated.keys(), ...copies.map(path => join(modules, path))];
  const dirs = new Set();
  for (const file of files) {
    for (let dir = dirname(file); dir !== '.'; dir = dirname(dir)) dirs.add(dir);
  }
  const directories = [...dirs].sort((a, b) => a.length - b.length);
  console.log(values.apply ? 'Installing trial profile' : 'Dry run (use --apply to install)');
  console.log('Profile: ' + profile);
  console.log('Directories: ' + [profile, ...directories].join('\n  '));
  console.log('Files:\n  ' + files.join('\n  '));
  if (values.apply) {
    mkdirSync(profiles, {recursive: true});
    mkdirSync(profile);
    const createdDirs = [profile], createdFiles = [];
    try {
      for (const dir of directories) {
        const dest = join(profile, dir);
        mkdirSync(dest);
        createdDirs.push(dest);
      }
      for (const path of copies) {
        const dest = join(profile, modules, path);
        copyFileSync(join(project, path), dest, constants.COPYFILE_EXCL);
        createdFiles.push(dest);
      }
      for (const [file, content] of generated) {
        const dest = join(profile, file);
        writeFileSync(dest, content, {flag: 'wx'});
        createdFiles.push(dest);
      }
    } catch (error) {
      for (const file of createdFiles.reverse()) unlinkSync(file);
      for (const dir of createdDirs.reverse()) rmdirSync(dir);
      throw error;
    }
  }
  if (values['dsh-home'] !== undefined) {
    const quotedHome = home.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''");
    console.log(process.platform === 'win32' ? "$env:DSH_HOME = '" + quotedHome + "'" : "export DSH_HOME='" + quotedHome + "'");
  }
  console.log('dsh --profile ' + name);
}

try { main(); }
catch (error) { console.error(error.message); process.exitCode = 1; }
