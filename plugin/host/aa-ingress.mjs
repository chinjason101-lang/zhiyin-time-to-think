import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, isAbsolute } from 'node:path';
import { sha256 } from './util.mjs';
import { isNativeSessionId } from './session-identity.mjs';

const packageName = '@agents-anywhere/dsh-bridge-next';
const entryName = 'agents-anywhere-bridge-next';
const packageVersion = '2.2.0-desktop.cb364f42d2f3f.r2afb7d8b';
const moduleSha256 = '01c573891cd9238c0e1a409917b55ee273ea08bb6ffc3be84f3c656cdf0225c8';
const applySha256 = '0a451e41bb568836eda4048844d6aff0df905666d44af8eebd7f7ae488de5488';
const runtimeSha256 = 'fff3f9673618ae92b416f8135c93b90f9d4e157892f6f7baa20d477dc3566ffd';
const original = Symbol.for('cordis.original');
const requestId = /^aa\.([a-f0-9]{16})\.([A-Za-z0-9_-]{2,236})$/u;

async function bytesAt(handle, position, length) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesRead) throw Error('Truncated application archive');
    offset += bytesRead;
  }
  return bytes;
}

export async function checkPinnedAgentsAnywhere(asarPath) {
  if (!isAbsolute(asarPath ?? '') || basename(asarPath) !== 'app.asar') return false;
  let handle;
  try {
    // Electron's normal fs exposes app.asar as a directory. Read archive
    // bytes through its built-in raw fs without changing process.noAsar.
    const rawOpen = process.versions.electron ? createRequire(import.meta.url)('original-fs').promises.open : open;
    handle = await rawOpen(asarPath, 'r');
    const { size } = await handle.stat();
    const prefix = await bytesAt(handle, 0, 16);
    const archiveHeader = prefix.readUInt32LE(4), jsonLength = prefix.readUInt32LE(12);
    if (prefix.readUInt32LE(0) !== 4 || archiveHeader < 8 || archiveHeader > 32 * 1024 ** 2 ||
        jsonLength > archiveHeader - 8 || 8 + archiveHeader > size) return false;
    const files = JSON.parse(await bytesAt(handle, 16, jsonLength));
    async function packagedFile(relative, limit) {
      let node = files;
      for (const item of ('node_modules/' + packageName + '/' + relative).split('/')) node = node.files[item];
      const offset = Number(node.offset);
      if (node.unpacked || !/^\d+$/u.test(node.offset) || !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(node.size) || node.size < 1 || node.size > limit ||
          8 + archiveHeader + offset + node.size > size) throw Error('Invalid bundled Agents Anywhere entry');
      return bytesAt(handle, 8 + archiveHeader + offset, node.size);
    }
    const pkg = JSON.parse(await packagedFile('package.json', 65536));
    return pkg.name === packageName && pkg.version === packageVersion && pkg.main === './lib/index.js' &&
      sha256(await packagedFile('lib/index.js', 1024 ** 2)) === moduleSha256;
  } catch { return false; }
  finally { await handle?.close(); }
}

function sourceMatches(fn, digest) {
  return typeof fn === 'function' && sha256(Function.prototype.toString.call(fn)) === digest;
}

function service(ctx, name) {
  try { return ctx.get(name, false); }
  catch { return undefined; }
}

function fiberOf(fiber) {
  return fiber?.ctx?.fiber ?? fiber;
}

function ownsFiber(fiber, owner) {
  const seen = new Set();
  for (let current = fiber; current && !seen.has(current); current = current.parent?.fiber) {
    if (current.uid == null || current.state !== 2) return false;
    if (current === owner) return true;
    seen.add(current);
  }
  return false;
}

export function isAgentsAnywhereRequestShape(request) {
  if (typeof request?.requestId !== 'string' || typeof request.sessionId !== 'string') return false;
  const parts = requestId.exec(request.requestId);
  if (!parts || request.mode !== 'queue' || !isNativeSessionId(request.sessionId) ||
      sha256(request.sessionId).slice(0, 16) !== parts[1] || !Array.isArray(request.content) || !request.content.length) return false;
  try {
    const bytes = Buffer.from(parts[2], 'base64url');
    const clientId = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return clientId.length > 0 && clientId.length <= 512 && Buffer.from(clientId).toString('base64url') === parts[2];
  } catch { return false; }
}

// AA invokes the original Session Controller directly from DshRuntimeService.
// Its ordinary startTurn comes from the paired Connector's existing authenticated
// MeshCall transport. Only that live package scope is a valid direct caller.
export async function createAgentsAnywhereIngress(ctx, { asarPath, observe = () => {} } = {}) {
  const disabled = reason => ({ active: false, reason, isOwnerPrompt: () => false, inspectInstalledSender:()=>false });
  if (!await checkPinnedAgentsAnywhere(asarPath)) return disabled('agents-anywhere-package-not-verified');
  const loader = service(ctx, 'loader');
  if (typeof loader?.entries !== 'function' || typeof loader.locate !== 'function') return disabled('native-loader-unavailable');
  const diagnostic = (stage, approved) => {
    try { observe(stage, approved === true); } catch { /* Diagnostics do not grant authority. */ }
  };
  function senderMatches(caller, report) {
    if(!caller)return false;
    try {
      if (caller.invocation !== undefined) return false;
      const fiber = fiberOf(caller.fiber);
      if (!fiber || fiber.uid == null || fiber.state !== 2) return false;
      const entries = [...loader.entries()].filter(entry => !entry.disabled && entry.options?.id === entryName &&
        entry.options.name === packageName && entry.moduleNamespace?.name === entryName && entry.fiber?.uid != null &&
        entry.fiber.state === 2 && sourceMatches(entry.moduleNamespace.apply, applySha256));
      const eligible = entries.length === 1 && loader.locate(fiber) === entries[0].id &&
        fiber !== fiberOf(entries[0].fiber) && ownsFiber(fiber, fiberOf(entries[0].fiber));
      report('pinned-scope', eligible);
      if (!eligible) return false;
      const runtime = service(caller, 'agentsAnywhereRuntime')?.[original];
      const valid = !!runtime && !runtime.disposed && sourceMatches(runtime.constructor, runtimeSha256) &&
        fiberOf(runtime.native?.ctx?.fiber) === fiber;
      report('native-sender', valid);
      return valid;
    } catch {
      report('pinned-scope', false);
      return false;
    }
  }
  function isOwnerPrompt(caller,request){
    if (typeof request?.requestId !== 'string' || !request.requestId.startsWith('aa.')) return false;
    const shape=isAgentsAnywhereRequestShape(request);
    diagnostic('native-shape',shape);
    return shape && senderMatches(caller,diagnostic);
  }
  function inspectInstalledSender(){
    // Read-only readiness. It neither creates an invocation nor accepts a task.
    const runtime=service(ctx,'agentsAnywhereRuntime')?.[original];
    return senderMatches(runtime?.native?.ctx,()=>{});
  }
  return { active: true, isOwnerPrompt,inspectInstalledSender };
}
