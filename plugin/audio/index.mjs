import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { bindManifest, openManifest, saveManifest, sha256 } from './l0.mjs';
import { createAudioEntry, writeJson } from './r3/pipeline.mjs';
import { analysisRanges } from './r2/scope.mjs';
import { sourceIdentity } from './r3/audio.mjs';
import { digestFile, prepareSource } from './source.mjs';
import { videoPieceOwner } from './task-owner.mjs';
import { ffmpegPath, ffprobePath, ggufPath, nodePath, powershellPath, pythonPath } from './gateway/config.mjs';
import { gatewayClient } from './gateway/runtime-client.mjs';

export { openManifest };

// New Local work uses the same private Gateway store as single-body Local.
// Existing task bindings stay in their original store. Never relocate history.
export async function localGatewayRoot(dataRoot,taskId) {
  const name=sha256(taskId)+'.json';
  const original=join(dataRoot,'audio','gateway'), local=join(dataRoot,'local-gateway');
  const prior=await optional(join(original,'task-bindings',name));
  const current=await optional(join(local,'task-bindings',name));
  assert.ok(prior===undefined || current===undefined,'Conflicting Gateway evidence');
  const record=prior===undefined ? current : prior;
  if(record!==undefined)assert.ok(record?.binding?.owner?.taskId===taskId && record.binding.effective==='Local' &&
    !record.binding.cloudGrant,'Cloud task cannot move to Local');
  return prior!==undefined ? original : local;
}

async function optional(path) {
  return readFile(path, 'utf8').then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; });
}

function routeOf(route, cloud) {
  const effective = typeof route === 'string' ? route : route?.effective ?? route?.route ?? (cloud ? 'Cloud' : 'Local');
  if (!['Local', 'Cloud'].includes(effective)) throw Error('Audio backend selection is unresolved');
  if (effective === 'Cloud' && (route?.preferred === 'Local' || /(?:local|no[-_ ]?upload|forbid)/i.test(route?.privacy ?? ''))) {
    throw Error('A Local or no-upload instruction prevents Cloud ASR');
  }
  return effective;
}

export function createAudioRuntime({ dataRoot, ffmpeg = ffmpegPath, ffprobe = ffprobePath, node = nodePath,
  powershell = powershellPath, gguf = ggufPath, python = pythonPath, localAsr, cloud, gatewayDataRoot } = {}) {
  if (![dataRoot, ffmpeg, ffprobe, node, powershell, ...(gatewayDataRoot === undefined ? [] : [gatewayDataRoot])]
    .every(p => typeof p === 'string' && isAbsolute(p))) {
    throw TypeError('Audio runtime requires absolute dependency and data paths');
  }
  if (gguf !== undefined && gguf !== null && (typeof gguf !== 'string' || !isAbsolute(gguf))) {
    throw TypeError('Audio runtime requires an absolute gguf path when provided');
  }
  const root = resolve(dataRoot);
  const gateway = gatewayClient({ data: gatewayDataRoot ?? join(root, 'gateway'), node, powershell, gguf, python, localAsr, cloud });
  const analyze = createAudioEntry(gateway);
  const lifetime = new AbortController();
  const active = new Map();
  let disposing;
  function recognize(input) {
    lifetime.signal.throwIfAborted();
    assert.equal(typeof input.authorize, 'function', 'Audio recognition requires current task authorization');
    const owner = videoPieceOwner({ ...input.owner, taskId: input.taskId ?? input.owner?.taskId });
    if (input.owner.taskId !== undefined) assert.equal(input.owner.taskId, owner.taskId);
    const signal = input.signal ? AbortSignal.any([lifetime.signal, input.signal]) : lifetime.signal;
    const signature = sha256(JSON.stringify([owner, input.source?.path, input.source?.sha256,
      input.source?.identity, input.source?.samples, input.source?.kind, input.source?.transport?.etag, Boolean(input.source?.singleBody),
      input.requested, input.route, input.redo, input.authorizationVersion, input.cloudGrant, input.managedMixed, input.language]));
    const authorize = async () => { signal.throwIfAborted(); await input.authorize(); signal.throwIfAborted(); };
    return Promise.resolve(authorize()).then(() => {
      const current = active.get(owner.taskId);
      if (current) {
        assert.equal(current.signature, signature, 'Active task identity or source changed');
        return current.promise;
      }
      const promise = run(input, owner, signal, authorize).finally(() => active.delete(owner.taskId));
      active.set(owner.taskId, { signature, promise });
      return promise;
    });
  }
  async function run(input, owner, signal, authorize) {
    const { source, requested, language } = input;
    const requestedBackend = routeOf(input.route, cloud);
    const effective = requestedBackend === 'Cloud' && !cloud && input.route?.allowLocalFallback === true ? 'Local' : requestedBackend;
    const directory = join(root, 'tasks', sha256(owner.taskId));
    await mkdir(directory, { recursive: true });
    const sourceOptions = { home: directory, ffmpeg, ffprobe, signal, authorize, assetId: owner.assetId };
    if (!source?.path) {
      assert.ok((typeof source?.transport?.request === 'function' ||
        effective === 'Local' && typeof source?.singleBody?.feed === 'function' && typeof input.beforeCommit === 'function') &&
        (!source.completeTransport || typeof source.completeTransport.request === 'function'), 'A trusted transport adapter is required');
      if (/(?:local|no[-_ ]?upload|forbid)/i.test(input.route?.privacy ?? '')) throw Error('Network media is outside this task scope');
    }
    const selected = source?.path ? await prepareSource(source, sourceOptions)
      : { identity: source.identity, samples: source.samples, transport: source.transport, completeTransport: source.completeTransport,
        singleBody: source.singleBody };
    const sourceKey = sourceIdentity(selected.identity);
    const authorizationVersion = String(input.authorizationVersion ?? '1');
    assert.match(authorizationVersion, /^[^\u0000-\u001f]{1,256}$/u);
    if (effective === 'Cloud' && input.cloudGrant) assert.ok(input.authorizationVersion, 'Cloud requires a current authorization version');
    const media = { platform: selected.identity.platform, id: selected.identity.objectId, version: selected.identity.edition,
      samples: selected.samples, ...(selected.cached && { sha256: selected.cached.verified.sha256, sha256Kind: 'encoded-track' }) };
    const ranges = analysisRanges(media.samples, requested);
    const requestedGrant = effective === 'Cloud' ? input.cloudGrant : undefined;
    let cloudGrant;
    if (requestedGrant) {
      const { mode, sample, fullSource, windowId } = requestedGrant;
      if (fullSource === true) {
        assert.ok(mode === 'daily' && requestedGrant.ranges === undefined,
          'Only an explicitly authorized daily source may derive its Cloud range');
      }
      cloudGrant = {mode,...(sample!==undefined&&{sample}),ranges:fullSource===true?ranges:requestedGrant.ranges,
        ...(mode === 'daily' && { windowId, ...(input.redo===true&&{redo:true}) }), authorizationVersion, sourceKey, ownerSha256: sha256(JSON.stringify(owner)) };
    }
    const effectivePolicy = { owner, sourceKey, media, ranges, origin: selected.origin, effective,
      authorizationVersion, redo: input.redo === true,
      ...(cloudGrant && { cloudGrant }), ...(input.managedMixed && { managedMixed: input.managedMixed }) };
    const policyPath = join(directory, 'task-policy.json');
    try { await writeJson(policyPath, effectivePolicy); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      assert.deepEqual(await optional(policyPath), JSON.parse(JSON.stringify(effectivePolicy)), 'Audio task policy or authorized source changed');
    }
    const path = join(directory, 'closed-l0.json');
    const event = input.onEvent ?? (() => {});
    if (effective !== requestedBackend) event({ event: 'audio-route-downgraded', preferred: requestedBackend, effective });
    const result = await analyze({
      owner, media, source: selected.identity, cached: selected.cached, transport: selected.transport,
      completeTransport: selected.completeTransport, singleBody: selected.singleBody, requested: ranges, signal, authorize, language, ffmpeg,
      effective, cloudGrant, origin: selected.origin, managedMixed: effective === 'Cloud' ? input.managedMixed : undefined,
      cloudWindowSeconds: cloud?.windowSeconds,
      authorizationVersion: effectivePolicy.authorizationVersion,
      allowLocalFallback: input.route?.allowLocalFallback !== false,
      stream: Boolean(!selected.cached && selected.transport),
      taskDirectory: directory, directory: join(directory, randomUUID()), onEvent: event, beforeCommit: input.beforeCommit,
      async existing() {
        await authorize();
        const manifest = await optional(path);
        if (!manifest) return;
        return { closed: true, manifest, path };
      },
      captions: input.redo ? undefined : input.captions && (async () => {
        await authorize();
        return input.captions({ media, identity: selected.identity, signal });
      }),
      async saveCaption({ original, provenance, repair }) {
        await authorize();
        assert.equal(sha256(original), provenance.sha256);
        const target = join(directory, 'caption-' + provenance.sha256 + '.vtt');
        try { await writeFile(target, original, { flag: 'wx', flush: true }); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          assert.equal((await digestFile(target, signal)).sha256, provenance.sha256);
        }
        const proof = { provenance, repair: repair ?? null };
        try { await writeJson(join(directory, 'caption-source.json'), proof); }
        catch (error) {
          if (error.code !== 'EEXIST') throw error;
          assert.deepEqual(await optional(join(directory, 'caption-source.json')), proof);
        }
        return target;
      },
    });
    await authorize();
    bindManifest(result.manifest, owner);
    if (input.beforeCommit && result.route !== 'asr') {
      await input.beforeCommit(result);
      await authorize();
    }
    if (result.route !== 'verified-l0') await saveManifest(path, result.manifest);
    const backends = [...new Set(result.manifest.source.models?.map(row => row.backend) ?? [])];
    return { ...result, path, backend: backends.length === 1 ? backends[0] : backends.length ? backends.join('+') : undefined,
      backends, effective, requestedBackend, origin: selected.origin };
  }
  return {
    recognize,
    dispose() {
      disposing ??= (async () => {
        lifetime.abort(Error('Audio runtime is closing'));
        await Promise.allSettled([...active.values()].map(row => row.promise));
        await gateway.dispose();
      })();
      return disposing;
    },
  };
}
