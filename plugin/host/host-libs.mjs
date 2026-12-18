// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { createRequire } from 'node:module';
import { join, dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

function candidateProfileDirs() {
  const candidates = [];
  if (process.env.ZHIYIN_DSH_PROFILE_DIR && isAbsolute(process.env.ZHIYIN_DSH_PROFILE_DIR)) {
    candidates.push(process.env.ZHIYIN_DSH_PROFILE_DIR);
  }
  if (process.env.DSH_HOME && isAbsolute(process.env.DSH_HOME)) {
    candidates.push(join(process.env.DSH_HOME, 'profiles', 'desktop'));
  }
  if (process.argv[3] && isAbsolute(process.argv[3])) {
    candidates.push(process.argv[3]);
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData && isAbsolute(localAppData)) {
    candidates.push(join(localAppData, 'DSH-Next', 'profiles', 'desktop'));
  }
  return candidates;
}

function resolveZod() {
  const hostModules = join(dirname(process.execPath), 'resources', 'app.asar', 'node_modules');
  const explicitModules = process.env.ZHIYIN_HOST_MODULES_DIR && isAbsolute(process.env.ZHIYIN_HOST_MODULES_DIR)
    ? [process.env.ZHIYIN_HOST_MODULES_DIR] : [];
  const anchors = [
    ...explicitModules.map(dir => join(dir, 'package.json')),
    ...candidateProfileDirs().map(dir => join(dir, 'package.json')),
    join(hostModules, 'package.json'),
    import.meta.url,
  ];
  for (const anchor of anchors) {
    try {
      if (anchor !== import.meta.url && !existsSync(anchor)) continue;
      const req = createRequire(anchor);
      const zPath = req.resolve('zod');
      const mod = req(zPath);
      if (mod?.z) return mod.z;
    } catch {
      // Try next host or profile resolution anchor.
    }
  }
  // Fallback: check node_modules directly inside explicit dirs, candidate profile dirs, or host app.asar.
  for (const dir of [...explicitModules, ...candidateProfileDirs().map(p => join(p, 'node_modules')), hostModules]) {
    try {
      const candidate = join(dir, 'zod', 'package.json');
      if (!existsSync(candidate)) continue;
      const req = createRequire(candidate);
      const mod = req(join(dir, 'zod'));
      if (mod?.z) return mod.z;
    } catch {
      // Continue scanning.
    }
  }
  throw new Error('Unable to resolve host zod library; ensure DSH NEXT Desktop profile is initialized.');
}

export async function loadDomainLibraries() {
  const z = resolveZod();
  const hostModules = join(dirname(process.execPath), 'resources', 'app.asar', 'node_modules');
  const entry = join(hostModules, '@deepseek-ai', 'dsh-storage-domain', 'lib', 'index.js');
  if (existsSync(entry)) {
    const { defineDomain, domainTable } = await import(pathToFileURL(entry).href);
    return { z, defineDomain, domainTable };
  }
  // Native StorageDomain.open accepts the public declarative domain/table spec.
  return { z, defineDomain: spec => spec, domainTable: valueSchema => ({ valueSchema }) };
}
