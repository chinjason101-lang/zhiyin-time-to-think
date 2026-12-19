// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

for (const shell of new Set(['powershell.exe', process.env.ZHIYIN_PWSH_PATH].filter(Boolean))) {
  test('staging, non-clobbering recovery and component status in ' + (shell === 'powershell.exe' ? 'PS5' : 'PS7'),
    { skip: process.platform !== 'win32' }, t => {
      const dir = mkdtempSync(join(tmpdir(), 'tx-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', fileURLToPath(new URL('./deployment-fixtures.ps1', import.meta.url)), '-Root', join(dir, 'd')], {
        encoding: 'utf8', windowsHide: true, env: { ...process.env, DSH_HOME: dir },
      });
      assert.equal(result.status, 0, result.error?.message || result.stderr);
      const cases = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      assert.equal(new Set(cases.map(row => row.action + '/' + row.fault)).size, 22);
    });
}
