// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const pkg = 'dsh-video-v2';
const version = '1.0.0-beta.1';
const current = 'link:../../local-plugins/' + pkg + '/' + version;
const previous = current.replace('beta.1', 'beta.0');
const header = "lockfileVersion: '9.0'\nimporters:\n";
const record = (key = pkg, spec = current, value = current) =>
  '    dependencies:\n      ' + key + ':\n        specifier: ' + spec + '\n        version: ' + value + '\n';
const root = header + '  .:\n';
const cases = [
  ['offline-no-lock', null, 'absent'],
  ['valid', root + record(), 'verified'],
  ['quoted-single', root + record("'" + pkg + "'"), 'verified'],
  ['quoted-double', root + record('"' + pkg + '"') + '  tools:\n' + record(pkg, previous), 'verified'],
  ['other-importer', root + record('other') + '  tools:\n' + record(), 'unverified'],
  ['missing-specifier', root + record().replace(/ +specifier:.+\n/, ''), 'unverified'],
  ['stale-specifier', root + record(pkg, previous), 'unverified'],
  ['stale-version', root + record(pkg, current, previous), 'unverified'],
  ['mixed', root + record() + 'dependencies:\n  ' + pkg + ': ' + current + '\n', 'unverified'],
  ['profile-mismatch', root + record(), 'unverified', previous],
  ['junction-mismatch', root + record(pkg, previous, previous), 'unverified', previous],
];

// Run the real Doctor entry point for each profile in one shell. No host or CLI is started.
const command = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
foreach ($fixture in Get-ChildItem -LiteralPath $env:DSH_HOME -Directory) {
    $result = & ./scripts/doctor.ps1 -DshHome $fixture.FullName -Json | ConvertFrom-Json
    [pscustomobject]@{
        name = $fixture.Name
        status = $result.persistence.lockfileStatus
        registered = $result.persistence.registeredInLockfile
        active = $result.persistence.activationReady
    } | ConvertTo-Json -Compress
}
`;

for (const shell of new Set(['powershell.exe', process.env.ZHIYIN_PWSH_PATH].filter(Boolean))) {
  const label = shell === 'powershell.exe' ? 'Windows PowerShell' : 'PowerShell Core';
  test('Doctor verifies root lock targets independently of offline activation in ' + label,
    { skip: process.platform !== 'win32' }, t => {
      const home = mkdtempSync(join(tmpdir(), 'doctor-lock-'));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      for (const [name, lock, , spec = current] of cases) {
        const profile = join(home, name, 'profiles', 'desktop');
        const target = join(home, name, 'local-plugins', pkg, version);
        mkdirSync(join(profile, 'node_modules'), { recursive: true });
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, 'index.mjs'), 'export default {}');
        writeFileSync(join(target, 'package.json'), JSON.stringify({ name: pkg, version }));
        symlinkSync(target, join(profile, 'node_modules', pkg), 'junction');
        writeFileSync(join(profile, 'package.json'), JSON.stringify({
          dependencies: { [pkg]: spec }, dsh: { profile: { bundles: [pkg] } },
        }));
        if (lock !== null) writeFileSync(join(profile, 'pnpm-lock.yaml'), lock);
      }

      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
        cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8', windowsHide: true,
        env: { ...process.env, DSH_HOME: home },
      });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      const rows = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      if (process.env.ZHIYIN_LOCK_TEST_TRACE) console.log(JSON.stringify(rows));
      assert.equal(rows.length, cases.length);
      for (const [name, , status] of cases) {
        assert.deepEqual(rows.find(row => row.name === name),
          { name, status, registered: status === 'verified', active: true });
      }
    });
}
