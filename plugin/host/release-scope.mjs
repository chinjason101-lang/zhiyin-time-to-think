// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

// Admission and preparation both check this local operator policy. It contains no credentials.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const defaultPublicSites = Object.freeze(['local', 'bilibili', 'youtube']);

export async function limitToReleasedSources(plan, scope, config = {}, root) {
  let release;
  try {
    release = JSON.parse(await readFile(join(root, 'released-scopes.json'), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    release = null;
  }

  const enabled = releasedSites(release,scope,config);
  const items = plan.items.map(item => {
    if (!['ready', 'pending'].includes(item.status) || enabled.has(item.site)) return item;
    return { index: item.index, site: item.site, status: 'failed', code: 'source-not-released' };
  });
  return { ...plan, items, links: items.filter(x => x.status === 'ready').map(x => x.url) };
}

export function releasedSites(release, scope, config = {}) {
  let sites;
  const workspaces = release?.workspaces;
  if (workspaces && typeof workspaces === 'object' && Object.hasOwn(workspaces, scope.workspaceId)) {
    sites = workspaces[scope.workspaceId];
  } else if (Array.isArray(release?.defaultSites)) {
    sites = release.defaultSites;
  } else if (workspaces && typeof workspaces === 'object' && Object.keys(workspaces).length > 0 && !Array.isArray(config.enabledSites)) {
    // Preserve explicit operator workspace scoping when a release map is provided without defaultSites.
    sites = [];
  } else if (Array.isArray(config.enabledSites)) {
    sites = config.enabledSites;
  } else {
    sites = defaultPublicSites;
  }

  return new Set(Array.isArray(sites) ? sites : []);
}
