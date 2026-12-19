import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { mkdir, stat, writeFile, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { defaults, windowsEnvironment, workerInterpreter } from './config.mjs';
import { launchChild } from './child-worker.mjs';
import { createGuard } from './guard.mjs';
import { createGateway } from './server.mjs';
import { ServiceError } from './lifecycle.mjs';

const stage = import.meta.dirname;
const lines = createInterface({ input: process.stdin });
const ended = Promise.withResolvers();
lines.once('close', ended.resolve);
const [raw] = await once(lines, 'line');
const { data, powershell, token, gguf, python, localAsr, cloud } = JSON.parse(raw);
if (![data, powershell].every(p => typeof p === 'string' && isAbsolute(p)) ||
    (gguf !== undefined && gguf !== null && (typeof gguf !== 'string' || !isAbsolute(gguf))) ||
    !/^[a-zA-Z0-9_-]{43}$/.test(token)) {
  throw new Error('Invalid private Gateway startup parameters');
}
const temp = join(data, 'temp');
await mkdir(temp, { recursive: true });
const pythonExe = python ?? defaults.python;
const config = { ...defaults, python: pythonExe, backend: cloud && !gguf ? 'DashScope' : 'C' };
const localAsrEnv = {
  ...(localAsr?.venvSitePackages && { ZHIYIN_LOCAL_ASR_VENV: localAsr.venvSitePackages }),
  ...(localAsr?.fireredSourceDir && { ZHIYIN_FIRERED_SOURCE_DIR: localAsr.fireredSourceDir }),
  ...(localAsr?.fireredAedDir && { ZHIYIN_FIRERED_AED_DIR: localAsr.fireredAedDir }),
  ...(localAsr?.fireredVadDir && { ZHIYIN_FIRERED_VAD_DIR: localAsr.fireredVadDir }),
  ...(localAsr?.nativeDir && { ZHIYIN_NATIVE_DIR: localAsr.nativeDir }),
};
const env = { ...windowsEnvironment(), ...localAsrEnv, OMP_NUM_THREADS: '8', PYTHONUTF8: '1', HF_HUB_OFFLINE: '1',
  TRANSFORMERS_OFFLINE: '1', TEMP: temp, TMP: temp, HF_HOME: join(temp, 'hf') };
let cloudRuntime;
let guard = createGuard({ config, data, powershell, journal: (event, row) => gateway.journal(event, row) });
let prepare;

async function prepareConfig() {
  const settings = { ...config };
  if (config.backend === 'C') {
    if (!gguf) throw new ServiceError(409, 'Local CrispASR GGUF model is not configured');
    const expected = JSON.parse(await readFile(join(stage, 'model-verification.json'), 'utf8')).gguf;
    const st = await stat(gguf, { bigint: true });
    assert.equal(Number(st.size), expected.size);
    const receipt = join(data, 'gguf-verification.json');
    const identity = { path: gguf, size: Number(st.size), mtimeNs: String(st.mtimeNs), sha256: expected.sha256 };
    const prior = await readFile(receipt, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (JSON.stringify(prior) !== JSON.stringify(identity)) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(gguf)) hash.update(chunk);
      assert.equal(hash.digest('hex'), expected.sha256, 'CrispASR GGUF verification failed');
      assert.equal((await stat(gguf, { bigint: true })).mtimeNs, st.mtimeNs, 'CrispASR GGUF changed during verification');
      await writeFile(receipt, JSON.stringify(identity) + '\n', { flush: true });
    }
    settings.ggufReceipt = receipt;
  }
  const file = join(data, 'runtime-' + config.backend + '.json');
  await writeFile(file, JSON.stringify(settings) + '\n', { flush: true });
  return file;
}
function verifyLease(owner, backend) {
  const key = createHash('sha256').update(owner.taskId).digest('hex');
  const row = JSON.parse(readFileSync(join(data, 'task-bindings', key + '.json'), 'utf8'));
  if (JSON.stringify(row.binding.owner) !== JSON.stringify(owner)) throw new ServiceError(403, 'Unbound audio task');
  if (backend === 'DashScope') cloudRuntime.verify(row.binding);
  return row.binding;
}
const gateway = createGateway({
  config, data, controlToken: token, verifyLease,
  async admit() {
    if (config.backend === 'DashScope') return Boolean(cloudRuntime?.ready());
    if (!await guard.admit()) return false;
    if (prepare) { await prepare; return true; }
    prepare = prepareConfig();
    try { await prepare; }
    catch (error) { gateway.journal('model-preflight-failed', { backend: config.backend, error: error.message }); throw error; }
    return guard.admit();
  },
  async selectBackend(backend, lifecycle) {
    const localConfigured = Boolean(pythonExe && (backend === 'A' || gguf));
    if (!((['C', 'A'].includes(backend) && localConfigured) || (backend === 'DashScope' && cloudRuntime?.ready()))) {
      throw new ServiceError(409, 'Audio backend is unavailable');
    }
    if (backend === config.backend) {
      config.model = backend === 'DashScope' ? cloudRuntime.model : defaults.model;
      return;
    }
    await lifecycle.drain('trusted-backend-selection');
    if (lifecycle.worker) throw new ServiceError(503, 'Previous worker has not exited');
    config.backend = backend;
    config.model = backend === 'DashScope' ? cloudRuntime.model : defaults.model;
    Object.assign(config, { requiredPhysicalGiB: backend === 'A' ? 8 : defaults.requiredPhysicalGiB });
    guard = createGuard({ config, data, powershell, journal: gateway.journal });
    prepare = undefined;
    gateway.journal('gateway-backend-selected', { backend });
  },
  launch(generation, journal) {
    if (config.backend === 'DashScope') return cloudRuntime.launch(generation, journal);
    if (!pythonExe) throw new ServiceError(409, 'Local ASR Python runtime is not configured');
    const worker = launchChild({
      executable: workerInterpreter(pythonExe), generation, config, journal, env, cwd: stage,
      args: ['-I', '-S', '-X', 'utf8', '-B', '-u', join(stage, config.backend === 'C' ? 'crisp_worker.py' : 'worker.py'),
        data, join(data, 'runtime-' + config.backend + '.json')],
    });
    guard.watch(worker, () => gateway.lifecycle.active ? 'active' : gateway.lifecycle.state);
    return worker;
  },
  onShutdown: ended.resolve,
});
process.once('SIGINT', ended.resolve);
process.once('SIGTERM', ended.resolve);
try {
  const url = await gateway.listen();
  if (cloud) {
    try {
      cloudRuntime = await (await import('../cloud/runtime.mjs')).createCloudWorkerRuntime({ cloud, data });
      if (config.backend === 'DashScope') config.model = cloudRuntime.model;
    }
    catch { gateway.journal('cloud-config-unavailable'); }
  }
  console.log(JSON.stringify({ url, pid: process.pid }));
  await ended.promise;
} finally {
  lines.close();
  if (gateway.server.listening) await gateway.close();
  cloudRuntime?.close();
}

