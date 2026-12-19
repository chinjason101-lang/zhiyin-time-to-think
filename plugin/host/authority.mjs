// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { sha256 } from './util.mjs';
import { isNativeSessionId, isAgentsAnywhereSessionId } from './session-identity.mjs';

// Public Beta ships with no pre-approved personal workspace UUIDs or persona bindings.
export const approvedSpaces = Object.freeze([]);
export const canonical = path => resolve(path).toLowerCase();
export const defaultVideoWorkspace = undefined;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fixedPath = /^[a-z]:[\\/][^:*?"<>|\x00-\x1f]+$/i;
const protectedName = /^(?:windows|program files(?: \(x86\))?|programdata|appdata|\.git|\.codex|\.ssh|\.aws|\.azure|\.gnupg|\.config|credentials|secrets|system volume information|\$recycle\.bin)$/i;

function covers(root, path) {
  const suffix = relative(root, path);
  return !suffix || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

function directory(path) {
  try {
    if (!fixedPath.test(path ?? '')) return;
    const info = lstatSync(path, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    const actual = realpathSync.native(path);
    if (canonical(actual) === canonical(path)) return { actual, info };
  } catch {
    // The registry may still contain a missing or replaced directory.
  }
}

export function createAuthority(ctx, bindings = approvedSpaces, { home, pluginRoot } = {}) {
  const protectedRoots = [
    home && dirname(home), pluginRoot, process.env.CODEX_HOME, process.env.SystemRoot,
    process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
    process.env.APPDATA, process.env.LOCALAPPDATA,
    ...bindings.map(binding => binding.path),
  ].filter(path => typeof path === 'string' && isAbsolute(path)).flatMap(path => {
    try { return [canonical(path), canonical(realpathSync.native(path))]; }
    catch { return [canonical(path)]; }
  });
  const userHome = process.env.USERPROFILE;

  function membership(id, historical=false) {
    if (!isNativeSessionId(id) || (!historical && ctx.workspaceRegistry.archivedSessionIds.includes(id))) return;
    const entries = ctx.workspaceRegistry.list();
    const found = entries.filter(row => row.sessionIds.includes(id));
    if (found.length !== 1) return;
    const space = found[0];
    const located = directory(space.path);
    if (!located || !uuid.test(space.id)) return;
    const path = canonical(located.actual);
    if (entries.some(row => row !== space && (row.id === space.id || canonical(row.path) === path))) return;
    const approved = bindings.find(row => row.workspaceId === space.id);
    if (approved) {
      if (canonical(approved.path) !== path) return;
      const approvalId = sha256(JSON.stringify([space.id, path, approved.kind, approved.preset ?? '', 1]));
      return { space, policy: approved, canonicalPath: located.actual, approvalId };
    }
    const { info } = located;
    if (!Number.isFinite(Date.parse(space.createdAt)) || info.ino <= 0n || info.birthtimeNs <= 0n ||
        path.slice(3).split(sep).some(part => protectedName.test(part)) ||
        (userHome && covers(path, canonical(userHome))) ||
        protectedRoots.some(root => covers(root, path) || covers(path, root))) return;
    const approvalId = sha256(JSON.stringify([space.id, path, 'ordinary', 'standard', 2,
      space.createdAt, String(info.dev), String(info.ino), String(info.birthtimeNs)]));
    return { space, policy: { kind: 'ordinary', preset: 'standard' }, canonicalPath: located.actual, approvalId, nativeOrdinary: true };
  }
  function identify(session,historical=false) {
    const header = session?.header;
    if (!header || (header.delegationDepth ?? 0) !== 0 || header.origin === 'subagent' || header.parentSession) return;
    // AA identifiers have a wider native grammar; require the actual live registry object and matching header.
    if (isAgentsAnywhereSessionId(session.id) && (ctx.sessions.get(session.id) !== session || header.id !== session.id || header.origin != null)) return;
    const current = membership(session.id,historical);
    if (!current) return;
    const { space, policy } = current;
    const preset = ctx.get('agentPresets').presetForSession(session);
    if (current.nativeOrdinary) {
      if (ctx.sessions.get(session.id) !== session || header.origin != null || preset !== 'standard' ||
          !fixedPath.test(header.cwd ?? '') || canonical(header.cwd) !== canonical(current.canonicalPath)) return;
    } else if (!preset || (policy.kind === 'role' && policy.preset !== preset)) return;
    return {
      kind: policy.kind, ...(policy.role && { role: policy.role }), workspaceId: space.id, sessionId: session.id,
      canonicalPath: current.canonicalPath, approvalId: current.approvalId,
      ...(current.nativeOrdinary && { nativeOrdinary: true }),
    };
  }
  return {membership:id=>membership(id), identify:s=>identify(s), priorMembership:id=>membership(id,true), priorIdentity:s=>identify(s,true)};
}
