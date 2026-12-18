import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { link, lstat, open, readFile, realpath, unlink } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isNativeVideoRequestId } from '../native-request-id.mjs';

const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const uuid = new RegExp('^' + uuidPattern + '$');
import { isNativeSessionId } from '../host/session-identity.mjs';
const grantToken = new RegExp('(?<![A-Za-z0-9_:/.-])dsh-video-local:(' + uuidPattern + ')(?![A-Za-z0-9_:/.-])', 'g');
const sites = ['bilibili', 'youtube', 'douyin'];
const mediaExtensions = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.mp3', '.m4a', '.wav', '.flac', '.ogg', '.opus', '.aac']);
const mediaLimit = 1024 ** 3;
const oneWeek = 7 * 24 * 60 * 60 * 1000;
const haveSha = /^[0-9a-f]{64}$/;
const identifier = /^[A-Za-z0-9_.:-]{1,128}$/;
const bridgeScript = fileURLToPath(new URL('./bridge.ps1', import.meta.url));

function isLocalPath(value) {
  return typeof value === 'string' && /^[a-z]:\\[^:*?"<>|\x00-\x1f]+$/i.test(value) &&
    win32.normalize(value) === value && !value.endsWith('\\');
}

function mediaOwner(owner) {
  if (!isNativeSessionId(owner?.sessionId) || !uuid.test(owner.workspaceId ?? '') ||
      !isLocalPath(owner.canonicalPath)) return;
  const scope = {
    kind: owner.kind,
    workspaceId: owner.workspaceId,
    sessionId: owner.sessionId,
    canonicalPath: owner.canonicalPath.toLowerCase(),
  };
  if (owner.kind === 'ordinary' && owner.role == null) {
    if (owner.approvalId == null) return scope;
    if (identifier.test(owner.approvalId)) return { ...scope, approvalId: owner.approvalId };
  }
  if (owner.kind === 'role' && identifier.test(owner.role ?? '') && identifier.test(owner.approvalId ?? '')) {
    return { ...scope, role: owner.role, approvalId: owner.approvalId };
  }
}

function sameOwner(left, right) {
  return left && right && left.kind === right.kind && left.workspaceId === right.workspaceId &&
    left.sessionId === right.sessionId && left.canonicalPath === right.canonicalPath &&
    left.role === right.role && left.approvalId === right.approvalId;
}

async function ignoreMissing(path) {
  try { await unlink(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function checkLocalFile(path, bound) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > bound ||
      (await realpath(path)).toLowerCase() !== path.toLowerCase()) throw Error('Invalid local media record');
  return stat;
}

async function readRecord(path) {
  await checkLocalFile(path, 4096);
  return JSON.parse(await readFile(path, 'utf8'));
}

async function mediaHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function loadOrClaim(path, proposed, mayClaim) {
  try { return await readRecord(path); }
  catch (error) { if (error.code !== 'ENOENT' || !mayClaim) throw error; }
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
  try {
    try { await file.writeFile(JSON.stringify(proposed)); await file.sync(); }
    finally { await file.close(); }
    try { await link(temporary, path); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    return await readRecord(path);
  } finally { await ignoreMissing(temporary); }
}

export function findLocalVideoGrants(content) {
  if (!Array.isArray(content)) return [];
  const text = content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  if (text.length > 12000 || /^\s*(?:>|~~~|\x60{3})/mu.test(text)) return [];
  const tokens = [...new Set([...text.matchAll(grantToken)].map(match => match[1]))];
  return tokens.length <= 8 ? tokens : [];
}

import { existsSync } from 'node:fs';
import { discoverPwsh } from '../host/runtime-config.mjs';

export function createVideoSettings({ dataRoot, pwshPath }) {
  if (!isLocalPath(dataRoot)) {
    throw Error('Invalid trusted video settings configuration');
  }
  let resolvedPwsh = pwshPath;
  if (resolvedPwsh === '' || resolvedPwsh === null) {
    resolvedPwsh = undefined;
  } else if (resolvedPwsh !== undefined) {
    if (!isLocalPath(resolvedPwsh) || win32.basename(resolvedPwsh).toLowerCase() !== 'pwsh.exe') {
      throw Error('Invalid trusted video settings configuration');
    }
  } else {
    resolvedPwsh = discoverPwsh();
  }
  const pwshAvailable = Boolean(resolvedPwsh && isLocalPath(resolvedPwsh) &&
    win32.basename(resolvedPwsh).toLowerCase() === 'pwsh.exe' && existsSync(resolvedPwsh));
  const stores = Object.freeze({
    bailianDirectory: join(dataRoot, 'bailian'),
    bailianModule: fileURLToPath(new URL('./bailian-store.psm1', import.meta.url)),
    cookieDirectory: join(dataRoot, 'site-cookies'),
  });
  const mediaRoot = join(dataRoot, 'media');

  async function bridge(action, args = [], input = '') {
    if (!pwshAvailable) {
      throw Object.assign(Error('PowerShell 7 (pwsh.exe) is required for DPAPI credentials and site cookies. Install via: winget install Microsoft.PowerShell'), { code: 'pwsh-required' });
    }
    return new Promise((resolve, reject) => {
      const child = spawn(resolvedPwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', bridgeScript,
        '-Action', action, '-DataRoot', dataRoot, ...args],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      const result = [];
      let bytes = 0;
      const timer = setTimeout(() => child.kill(), 15000);
      timer.unref();
      child.stdout.on('data', chunk => {
        bytes += chunk.length;
        if (bytes <= 4096) result.push(chunk);
        else child.kill();
      });
      child.stdin.on('error', () => {});
      child.on('error', () => reject(Error('Video settings are unavailable')));
      child.once('close', code => {
        clearTimeout(timer);
        if (code !== 0 || bytes > 4096) reject(Error('Video settings operation failed'));
        else resolve(Buffer.concat(result).toString('utf8'));
      });
      child.stdin.end(input);
    });
  }

  async function status() {
    if (!pwshAvailable) {
      return {
        pwshAvailable: false,
        bailian: 'pwsh-required',
        sites: Object.fromEntries(sites.map(site => [site, 'pwsh-required'])),
      };
    }
    const states = {};
    try { Object.assign(states, JSON.parse(await bridge('status'))); }
    catch { /* The status response still has the same nonsecret fields. */ }
    const bailian = ['configured', 'unconfigured'].includes(states.bailian) ? states.bailian : 'unavailable';
    const siteStates = ['configured-unverified', 'unconfigured', 'expired'];
    return {
      pwshAvailable: true,
      bailian,
      sites: Object.fromEntries(sites.map(site => {
        const state = states.sites?.[site];
        return [site, siteStates.includes(state) ? state : 'unavailable'];
      })),
    };
  }

  async function publishSessions(owners) {
    if (!pwshAvailable) return;
    if (!Array.isArray(owners)) throw Error('The trusted video chat list is required');
    const sessions = [];
    const seen = new Set();
    for (const owner of owners) {
      const scope = mediaOwner(owner);
      if (!scope || seen.has(scope.sessionId)) throw Error('Invalid or duplicate trusted video chat');
      seen.add(scope.sessionId);
      const label = typeof owner.label === 'string' ? owner.label.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120) : '';
      sessions.push({ ...scope, label: label || scope.sessionId });
    }
    const catalog = JSON.stringify({ version: 1, sessions });
    if (catalog.length > 524288) throw Error('The trusted video chat list is too large');
    await bridge('publish-sessions', [], catalog);
  }

  async function withCookieFile(site, callback) {
    if (!sites.includes(site) || typeof callback !== 'function') throw Error('Invalid site cookie consumer');
    const leaseId = process.pid + '-' + randomUUID();
    const lease = join(dataRoot, 'cookie-leases', leaseId + '.cookies.txt');
    try {
      await bridge('cookie-lease', ['-Site', site, '-LeaseId', leaseId]);
      return await callback(lease);
    } finally { await ignoreMissing(lease); }
  }

  async function resolveLocalSource(grantId, acceptedOwner) {
    const owner = mediaOwner(acceptedOwner);
    const messageId = acceptedOwner?.messageId;
    const requestId = acceptedOwner?.requestId;
    if (!uuid.test(grantId ?? '') || !owner || !uuid.test(messageId ?? '') || !isNativeVideoRequestId(requestId)) {
      throw Error('The local media grant is unavailable for this chat');
    }
    try {
      const receipt = await readRecord(join(mediaRoot, grantId + '.json'));
      if (receipt.version !== 1 || receipt.grantId !== grantId || !sameOwner(owner, receipt.owner) ||
          !mediaExtensions.has(receipt.extension) || !haveSha.test(receipt.sha256) ||
          !Number.isSafeInteger(receipt.bytes) || !Number.isSafeInteger(receipt.expiresAt)) {
        throw Error('Invalid local media receipt');
      }
      const path = join(mediaRoot, grantId + receipt.extension);
      const stat = await checkLocalFile(path, mediaLimit);
      if (stat.size !== receipt.bytes || await mediaHash(path) !== receipt.sha256) throw Error('Local media snapshot changed');
      const now = Date.now();
      const allowCloudASR = receipt.allowCloudASR === true;
      const proposed = { version: 1, grantId, owner, messageId, requestId, sha256: receipt.sha256, claimedAt: now, allowCloudASR };
      const claim = await loadOrClaim(join(mediaRoot, grantId + '.claim.json'), proposed, now <= receipt.expiresAt);
      if (claim.version !== 1 || claim.grantId !== grantId || claim.messageId !== messageId || claim.requestId !== requestId ||
          claim.sha256 !== receipt.sha256 || (claim.allowCloudASR === true) !== allowCloudASR ||
          !sameOwner(owner, claim.owner) || !Number.isSafeInteger(claim.claimedAt) ||
          claim.claimedAt > receipt.expiresAt || now - claim.claimedAt > oneWeek) throw Error('Local media grant cannot be reused');
      return { path, sha256: receipt.sha256, bytes: receipt.bytes, extension: receipt.extension, grantId, allowCloudASR };
    } catch {
      throw Error('The local media grant is unavailable for this chat');
    }
  }

  return Object.freeze({ pwshAvailable, pwshPath: resolvedPwsh, status, stores, publishSessions, resolveLocalSource, withCookieFile });
}
