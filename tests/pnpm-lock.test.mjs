import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const header = "lockfileVersion: '9.0'\n";
const importer = 'importers:\n  .:\n';
const deps = '    dependencies:\n';
const spec = 'link:D:/local-plugins/dsh-video-v2/beta';
const version = 'link:../../local-plugins/dsh-video-v2/beta';
const entry = `      dsh-video-v2:\n        specifier: ${spec}\n        version: ${version}\n`;
const root = importer + deps + entry;
const other = '      other:\n        specifier: ^1\n        version: 1.0.0\n';
const tail = 'packages:\n  other@1.0.0: {}\nsnapshots: {}\n';
const sub = '  apps/sub:\n' + deps + entry.replace(spec, 'link:../sub');
const legacy = 'dependencies:\n  dsh-video-v2: ' + version + '\n';
const cases = [];
function accept(name, text, scope = 'importers', expected = spec) {
  cases.push({ name, text, ok: true, scope, specifier: expected, version });
}
function reject(name, text) {
  cases.push({ name, text, ok: false, scope: null, specifier: null, version: null });
}

accept('adjacent', header + importer + deps + other + entry + other.replace('other', 'last') + tail);
for (const section of ['devDependencies', 'optionalDependencies']) {
  const block = '    ' + section + ':\n' + other;
  accept(section, header + root + block + tail);
  accept(section + '-to-sub', header + root + block + sub + tail);
}
accept('sub-to-top', header + root + sub + tail);
accept('sub-before-root', header + 'importers:\n' + sub + root.slice('importers:\n'.length));
accept('quoted-and-comments', (header + root.replace('  .:', "  '.': # root")
  .replace('dsh-video-v2:', '"dsh-video-v2":').replace(version, "'" + version + "' # ok")).replaceAll('\n', '\r\n'));
accept('apostrophe', header + root.replace(spec, "link:D:/O'Brien/beta"), 'importers', "link:D:/O'Brien/beta");
accept('legacy-object', "lockfileVersion: '6.0'\ndependencies:\n" + entry.replace(/^    /gm, ''), 'root-dependencies');
accept('legacy-scalar', legacy, 'root-dependencies', version);
accept('legacy-split', 'lockfileVersion: 5.4\nspecifiers:\n  dsh-video-v2: ' + spec + '\n' + legacy, 'root-dependencies');

reject('missing-root-mixed', header + importer + deps + other + legacy);
reject('reverse-mixed', legacy + header + importer + deps + other);
reject('mixed-unrelated', header + root + 'dependencies:\n  other: 1.0.0\n');
reject('modern-only-legacy', header + legacy);
reject('mixed-unversioned', importer + deps + other + legacy);
reject('duplicate-importers', header + root + 'importers:\n  apps/sub: {}\n');
reject('duplicate-root', header + root + "  '.': {}\n");
reject('duplicate-section', header + root + deps + other);
reject('duplicate-version-header', header + root + "lockfileVersion: '6.0'\n");
reject('duplicate-package', header + root + entry);
reject('duplicate-field', header + root + '        "version": link:stale\n');
reject('missing-field', header + root.replace(/ +version: .*\n/, '') + other);
reject('sub-only', header + importer + deps + other + sub + tail);
reject('misaligned', header + root + '     other: {}\n');
reject('malformed-importer', header + 'importers:\n  - invalid\n' + root.slice('importers:\n'.length));
reject('legacy-nested-scalar', legacy + '    version: link:stale\n');
reject('missing-split-target', 'lockfileVersion: 5.4\nspecifiers:\n  other: 1\n' + legacy);
reject('root-with-split-specifiers', header + root + '    specifiers:\n      dsh-video-v2: link:stale\n');
reject('mixed-optional', header + root + 'optionalDependencies:\n  dsh-video-v2: link:stale\n');
reject('version6-missing-field', "lockfileVersion: '6.0'\n" + legacy);
reject('conflicting-optional', header + root + '    optionalDependencies:\n' + entry.replace(spec, 'link:stale'));
reject('duplicate-specifier', header + root + '        specifier: link:stale\n');
reject('multiple-documents', header + root + '---\nother: true\n');

const script = `
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. ./scripts/lib/dsh-discovery.ps1
$items = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
foreach ($item in $items) {
    $record = Get-ZhiyinPnpmLockDependencyRecord -LockText $item.text -PkgName 'dsh-video-v2'
    $record | ConvertTo-Json -Compress
}
`;
function runPowerShell(shell, command, options) {
  const run = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', windowsHide: true, ...options,
  });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  return run.stdout.trim();
}

for (const shell of new Set(['powershell.exe', process.env.ZHIYIN_PWSH_PATH].filter(Boolean))) {
  const label = shell === 'powershell.exe' ? 'Windows PowerShell' : 'PowerShell Core';
  test('pnpm root dependency isolation in ' + label, { skip: process.platform !== 'win32' }, () => {
    const output = runPowerShell(shell, script, { input: JSON.stringify(cases) });
    const rows = output.split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(rows.length, cases.length);
    const failures = [];
    cases.forEach(({ name, text, ...expected }, i) => {
      if (process.env.ZHIYIN_LOCK_TEST_TRACE) console.log(name, JSON.stringify(rows[i]));
      if (Object.keys(expected).some(key => rows[i][key] !== expected[key])) failures.push({ name, expected, actual: rows[i] });
    });
    assert.deepEqual(failures, []);
  });

  test('lockfile withdrawal preserves collisions and empty originals in ' + label, { skip: process.platform !== 'win32' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'lock-'));
    const lock = join(dir, 'pnpm-lock.yaml');
    const saved = lock + '.withdrawn';
    t.after(() => {
      for (const path of [lock, saved]) {
        try { unlinkSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      rmdirSync(dir);
    });
    const setup = `
      $ErrorActionPreference = 'Stop'
      if ($PSVersionTable.PSVersion.Major -eq 5) {
        Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility')
      }
      . ./scripts/lib/dsh-discovery.ps1
      $dir = $env:LOCK_TEST_DIR
      $path = Join-Path $dir 'pnpm-lock.yaml'
    `;
    const options = { env: { ...process.env, LOCK_TEST_DIR: dir } };
    writeFileSync(lock, 'new');
    writeFileSync(saved, 'foreign');
    runPowerShell(shell, setup + `
      try { Restore-ZhiyinLockfile $path $dir $false $null $null }
      catch [IO.IOException] { exit 0 }
      throw 'Expected withdrawal collision'
    `, options);
    assert.equal(readFileSync(lock, 'utf8'), 'new');
    assert.equal(readFileSync(saved, 'utf8'), 'foreign');
    unlinkSync(saved);
    runPowerShell(shell, setup + `
      Restore-ZhiyinLockfile $path $dir $true ([byte[]]@()) 'different'
    `, options);
    assert.equal(readFileSync(lock).length, 0);
    assert.equal(readFileSync(saved, 'utf8'), 'new');
  });
}
