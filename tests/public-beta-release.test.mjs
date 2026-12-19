// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { apply } from '../plugin/index.mjs';
import { workerInterpreter } from '../plugin/audio/gateway/config.mjs';

test('Windows venv redirects are resolved before enforcing the worker PID handshake',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'local-asr-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const base=join(dir,'解释器 home'),launcher=join(dir,'venv','Scripts','python.exe');
  await mkdir(base);
  await mkdir(join(dir,'venv','Scripts'),{recursive:true});
  await writeFile(launcher,'fixture');
  assert.equal(workerInterpreter(launcher),launcher);
  await writeFile(join(dir,'venv','pyvenv.cfg'),'home = '+base+'\r\n');
  assert.throws(()=>workerInterpreter(launcher),/moved/);
  const python=join(base,'python.exe');
  await writeFile(python,'fixture');
  assert.equal(workerInterpreter(launcher),python);
  assert.equal(workerInterpreter(python),python);
});

test('derived audio hashes describe the public sources and pinned runtime assets', async()=>{
  const dir=resolve(import.meta.dirname,'../plugin/audio');
  const frozen=JSON.parse(await readFile(join(dir,'frozen-sources.json')));
  const {nativeFiles}=JSON.parse(await readFile(join(dir,'gateway/model-verification.json')));
  for(const [file,stamp] of Object.entries(frozen)){
    if(file.startsWith('gateway/native/')){
      assert.equal(stamp.derivedSha256,nativeFiles[file.slice('gateway/native/'.length)],file);
      continue;
    }
    const bytes=await readFile(join(dir,file));
    const canonical=file.startsWith('licenses/CrispASR-')?
      bytes.toString('utf8').replace(/\r?\n/g,'\r\n'):bytes.toString('utf8').replaceAll('\r\n','\n');
    assert.equal(createHash('sha256').update(canonical).digest('hex'),stamp.derivedSha256,file);
  }
});
import { approvedSpaces, createAuthority } from '../plugin/host/authority.mjs';
import { probeLocalAsr, resolveRuntimeConfig } from '../plugin/host/runtime-config.mjs';
import { videoQuestion } from '../plugin/host/visual-request.mjs';
import { createVideoSettings } from '../plugin/settings/index.mjs';
import { isPublicAddress, isPublicIPv4, isPublicIPv6, resolvePublicDirect } from '../plugin/sources/network.mjs';
import { requestVideos, resolveVideoRoute } from '../plugin/sources/video-request.mjs';

const execFileAsync = promisify(execFile);

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pluginRoot = join(repoRoot, 'plugin');

function createMockHostCtx(workspaceDir, sessionId, workspaceId) {
  const tools = new Map();
  const listeners = new Map();
  const tables = new Map();
  const sessions = new Map();
  const agentsMap = new Map();
  const session = {
    id: sessionId,
    header: { id: sessionId, cwd: workspaceDir, delegationDepth: 0, agentPreset: 'standard' },
    seq: 0,
    inheritedEventCount: 0,
    snapshotEvents: () => [],
  };
  sessions.set(sessionId, session);
  const agent = { id: sessionId, session, model: { current: () => ({ provider: 'mock', model: 'mock-vision' }) } };
  agentsMap.set(sessionId, agent);
  const controller = {
    ctx: { invocation: { peer: { principal: { kind: 'owner' } } } },
    async prompt() { return { accepted: true }; },
    async attachment() { return null; },
  };
  const disposers = [];
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    },
    onDispose(fn) { disposers.push(fn); },
    get(name) {
      if (name === 'sessionController') return controller;
      if (name === 'agentPresets') return ctx.agentPresets;
      return undefined;
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
      definitions() { return [...tools.values()]; },
      guard() { return () => {}; },
      async resolve() { return { view: () => new Map(), dispose() {} }; },
    },
    agents: {
      get: id => agentsMap.get(id),
      list: () => [...agentsMap.values()],
      turnBoundaryOf: () => ({ lastTurn: 1 }),
    },
    sessions: {
      get: id => sessions.get(id),
      flush: async () => true,
    },
    sessionPersistence: {},
    sessionController: controller,
    agentPresets: { presetForSession: s => s.header.agentPreset },
    workspaceRegistry: {
      archivedSessionIds: [],
      list: () => [{ id: workspaceId, path: workspaceDir, createdAt: new Date().toISOString(), sessionIds: [sessionId] }],
    },
    jobs: {
      async wait() { return { status: 'completed' }; },
      async submit() { return { id: randomUUID() }; },
    },
    storageDomain: {
      async open() {
        return {
          table(name) {
            if (!tables.has(name)) {
              const rows = new Map();
              tables.set(name, {
                get: id => rows.get(id),
                put: async (id, v) => rows.set(id, v),
                update: async (id, fn) => rows.set(id, fn(rows.get(id))),
                entries: () => rows.entries(),
              });
            }
            return tables.get(name);
          },
          async close() {},
        };
      },
    },
    llm: {
      async resolveModelInfo() { return { inputModalities: ['text'] }; },
      async *streamWithRegistration() {},
    },
    attachments: {
      async readImage() { return null; },
      async readImageRequest() { return null; },
      imageHostPath() { return undefined; },
      async saveImage() { return { attachmentId: 'sha256:' + '0'.repeat(64) }; },
    },
    fs: {
      resolve: p => ({ targetKey: p }),
      readText: () => '',
      editText: () => '',
    },
    shell: { async execute() { return ''; } },
    sessionQuery: {
      async searchSessions() { return { items: [], cursor: undefined }; },
      async readEvent() { return {}; },
    },
    workingDirectory: { get: () => workspaceDir },
    subagents: {},
    systemPrompt: { register: () => () => {}, context: () => () => {} },
    async disposeAll() {
      for (const fn of disposers.reverse()) await fn();
    },
  };
  return { ctx, tools };
}

test('isolated host load succeeds in a clean DSH_HOME without private plugins, a proxy, or GGUF, and degrades safely without pwsh', async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'zhiyin-isolated-host-'));
  const dshHome = join(sandbox, 'dsh-root', 'dsh-home');
  const workspaceDir = join(sandbox, 'user-workspace');
  await mkdir(dshHome, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  const prevHome = process.env.DSH_HOME;
  const prevProxy = process.env.ZHIYIN_PROXY_PORT;
  const prevMode = process.env.ZHIYIN_NETWORK_MODE;
  process.env.DSH_HOME = dshHome;
  delete process.env.ZHIYIN_PROXY_PORT;
  delete process.env.ZHIYIN_NETWORK_MODE;
  const { ctx, tools } = createMockHostCtx(workspaceDir, 'session-' + randomUUID(), randomUUID());
  let dispose;
  t.after(async () => {
    await dispose?.().catch(() => {});
    await ctx.disposeAll().catch(() => {});
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    if (prevProxy === undefined) delete process.env.ZHIYIN_PROXY_PORT; else process.env.ZHIYIN_PROXY_PORT = prevProxy;
    if (prevMode === undefined) delete process.env.ZHIYIN_NETWORK_MODE; else process.env.ZHIYIN_NETWORK_MODE = prevMode;
    await rm(sandbox, { recursive: true, force: true });
  });

  // Pass pwshPath: '' to simulate an environment without PowerShell 7 installed.
  dispose = await apply(ctx, { pwshPath: '', cloudReleased: true });

  const expectedTools = [
    'video_help',
    'video_locate',
    'video_prefetch',
    'video_probe',
    'video_report',
    'video_status',
    'video_storyboard',
    'video_subtitles',
    'video_zoom',
  ];
  assert.deepEqual([...tools.keys()].sort(), expectedTools);

  const runtime = JSON.parse(await readFile(join(dshHome, 'video-v2', 'runtime.json'), 'utf8'));
  assert.equal(runtime.version, '1.0.0-beta.1');
  assert.equal(runtime.networkMode, 'direct');
  assert.equal(runtime.pwshAvailable, false);
  assert.equal(runtime.localAsrReady, false);
  assert.deepEqual(runtime.registered, expectedTools);

  // Calling video_help(topic: 'asr') with the authorized agent should succeed without provider calls and report pwsh-required.
  const helpAsr = (await tools.get('video_help').execute({ topic: 'asr' }, { agent: ctx.agents.list()[0] })).text;
  const cap = JSON.parse(helpAsr.split('\n').at(-1));
  assert.equal(cap.pwshAvailable, false);
  assert.equal(cap.cloudDaily, 'pwsh-required');
  assert.equal(cap.localSupported, false);
  assert.equal(cap.explicitLocalAutomaticCloud, false);
});

test('missing PowerShell 7 degrades settings safely while invalid explicit pwshPath is still rejected', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'zhiyin-pwsh-degrade-'));
  t.after(() => rm(folder, { recursive: true, force: true }));

  const degraded = createVideoSettings({ dataRoot: folder, pwshPath: '' });
  assert.equal(degraded.pwshAvailable, false);
  const st = await degraded.status();
  assert.equal(st.pwshAvailable, false);
  assert.equal(st.bailian, 'pwsh-required');
  assert.equal(st.sites.bilibili, 'pwsh-required');
  await degraded.publishSessions([]); // safe no-op
  await assert.rejects(
    degraded.withCookieFile('bilibili', async () => {}),
    error => error.code === 'pwsh-required' && /Microsoft\.PowerShell/.test(error.message),
  );

  // Explicit invalid non-pwsh.exe path must still fail closed.
  assert.throws(() => createVideoSettings({ dataRoot: folder, pwshPath: 'C:\\Windows\\System32\\cmd.exe' }), /Invalid trusted video settings/);
});

test('direct-mode SSRF protection blocks IPv4/IPv6 non-public addresses, zone IDs, and mixed DNS answers', async () => {
  const blockedV4 = [
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '192.168.1.1', '198.18.0.1', '198.19.255.254', '203.0.113.1', '224.0.0.1',
  ];
  for (const ip of blockedV4) {
    assert.equal(isPublicIPv4(ip), false, `IPv4 should be blocked: ${ip}`);
    assert.equal(isPublicAddress(ip), false, `Address should be blocked: ${ip}`);
  }
  assert.equal(isPublicIPv4('1.1.1.1'), true);
  assert.equal(isPublicIPv4('93.184.216.34'), true);

  const blockedV6 = [
    '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::127.0.0.1', '64:ff9b::8.8.8.8',
    '64:ff9b:1::1', '100::1', '2001::1', '2001:db8::1', '2002::1',
  ];
  for (const ip of blockedV6) {
    assert.equal(isPublicIPv6(ip), false, `IPv6 should be blocked: ${ip}`);
    assert.equal(isPublicAddress(ip), false, `Address should be blocked: ${ip}`);
  }
  assert.equal(isPublicIPv6('2606:4700:4700::1111'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);

  const signal = new AbortController().signal;
  // Mixed public + private DNS record must fail closed.
  await assert.rejects(
    resolvePublicDirect('api.example.com', signal, async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]),
    { code: 'network-private-address' },
  );
  await assert.rejects(
    resolvePublicDirect('api.example.com', signal, async () => [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: 'fe80::1', family: 6 },
    ]),
    { code: 'network-private-address' },
  );
  // All-public dual-stack prefers public IPv4.
  assert.equal(
    await resolvePublicDirect('api.example.com', signal, async () => [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ]),
    '93.184.216.34',
  );
  // Public IPv6-only passes.
  assert.equal(
    await resolvePublicDirect('v6.example.com', signal, async () => [
      { address: '2606:4700:4700::1111', family: 6 },
    ]),
    '2606:4700:4700::1111',
  );
  // Private IP literal rejected.
  await assert.rejects(resolvePublicDirect('127.0.0.1', signal), { code: 'network-private-address' });
  await assert.rejects(resolvePublicDirect('::1', signal), { code: 'network-private-address' });
});

test('runtime config defaults to direct mode, switches to optional proxy when configured, and probes Local ASR accurately', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zhiyin-runtime-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const directCfg = resolveRuntimeConfig({ dataRoot: dir, pluginRoot });
  assert.equal(directCfg.network.mode, 'direct');
  assert.equal(directCfg.network.proxyPort, undefined);
  assert.deepEqual([...directCfg.enabledSites], ['local', 'bilibili', 'youtube']);
  assert.equal(directCfg.localAsr.ready, false);
  assert.ok(directCfg.localAsr.missing.includes('firered-aed-fp32.gguf'));
  assert.ok(directCfg.localAsr.missing.includes('native-runtime-binaries'));

  await writeFile(join(dir, 'config.json'), JSON.stringify({
    network: { mode: 'proxy', proxyPort: 10809 },
    localAsr: { enabled: false },
  }));
  const proxyCfg = resolveRuntimeConfig({ dataRoot: dir, pluginRoot });
  assert.equal(proxyCfg.network.mode, 'proxy');
  assert.equal(proxyCfg.network.proxyPort, 10809);
  assert.equal(proxyCfg.localAsr.mode, 'disabled');
  assert.equal(proxyCfg.localAsr.ready, false);

  await writeFile(join(dir, 'config.json'), JSON.stringify({network:{mode:'proxy',proxyPort:'bad'}}));
  assert.equal(resolveRuntimeConfig({dataRoot:dir,pluginRoot}).network.mode, 'invalid');

  const disabledProbe = probeLocalAsr({ enabled: false });
  assert.deepEqual(disabledProbe.missing, ['disabled-by-config']);
});

test('Cloud-only gateway without GGUF reports DashScope model identity (qwen-audio-3.1-asr-flash) rather than local default', async t => {
  const { gatewayClient } = await import('../plugin/audio/gateway/runtime-client.mjs');
  const { dailyBeijingWindow } = await import('../plugin/host/daily-policy.mjs');
  const { model: cloudModel } = await import('../plugin/audio/cloud/dashscope.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'zhiyin-cloud-only-gw-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const releasePolicyPath = join(dir, 'released-scopes.json');
  const ceiling = 5_000_000_000;
  await writeFile(releasePolicyPath, JSON.stringify({ cloudDaily: { enabled: true, estimateCeilingNanoCny: ceiling } }));
  const client = gatewayClient({
    data: join(dir, 'gateway'),
    node: process.execPath,
    powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    gguf: undefined,
    python: undefined,
    cloud: {
      enabled: true,
      mode: 'daily',
      workspace: 'demo-ws',
      credentialDirectory: join(dir, 'bailian'),
      credentialPowerShell: process.execPath,
      releasePolicyPath,
      window: dailyBeijingWindow(ceiling),
    },
  });
  t.after(() => client.dispose().catch(() => {}));
  // Spawn real service.mjs in Cloud-only mode (no gguf) and assert live /control identity reports DashScope + qwen-audio-3.1-asr-flash
  const { spawn } = await import('node:child_process');
  const { randomBytes } = await import('node:crypto');
  const { createInterface } = await import('node:readline');
  const { once } = await import('node:events');
  const { control } = await import('../plugin/audio/gateway/client.mjs');
  const gwData = join(dir, 'gateway-live');
  await mkdir(gwData, { recursive: true });
  const token = randomBytes(32).toString('base64url');
  const child = spawn(process.execPath, [join(pluginRoot, 'audio', 'gateway', 'service.mjs')], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exitPromise = once(child, 'exit');
  t.after(async () => {
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(); } catch {}
    }
    await exitPromise.catch(() => {});
  });
  child.stdin.write(JSON.stringify({
    data: gwData, token,
    powershell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    gguf: undefined, python: undefined,
    cloud: {
      enabled: true, mode: 'daily', workspace: 'demo-ws',
      credentialDirectory: join(dir, 'bailian'),
      credentialPowerShell: process.execPath,
      releasePolicyPath,
      window: dailyBeijingWindow(ceiling),
    },
  }) + '\n');
  const rl = createInterface({ input: child.stdout });
  const [line] = await once(rl, 'line');
  rl.close();
  const { url } = JSON.parse(line);
  const ident = await control(url, token, 'identity');
  assert.equal(ident.backend, 'DashScope');
  assert.equal(ident.model, cloudModel);
  const sel = await control(url, token, 'backend', { backend: 'DashScope' });
  assert.equal(sel.backend, 'DashScope');
  const ident2 = await control(url, token, 'identity');
  assert.equal(ident2.model, cloudModel);
  child.stdin.end();
  await exitPromise;
});

test('workspace authority has no personal pre-approved UUIDs, rejects protected/symlink roots, and privacy tiers stay separated', async t => {
  assert.deepEqual(approvedSpaces, []);
  const sandbox = await mkdtemp(join(tmpdir(), 'zhiyin-auth-'));
  const cleanDir = join(sandbox, 'project-a');
  const sshDir = join(sandbox, '.ssh');
  const linkDir = join(sandbox, 'link-dir');
  await mkdir(cleanDir, { recursive: true });
  await mkdir(sshDir, { recursive: true });
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const makeCtx = path => {
    const sid = 'session-' + randomUUID();
    const wid = randomUUID();
    const sess = { id: sid, header: { id: sid, cwd: path, delegationDepth: 0, agentPreset: 'standard' } };
    const ctx = {
      workspaceRegistry: { archivedSessionIds: [], list: () => [{ id: wid, path, createdAt: new Date().toISOString(), sessionIds: [sid] }] },
      sessions: new Map([[sid, sess]]),
      get: () => ({ presetForSession: s => s.header.agentPreset }),
    };
    return { ctx, sess };
  };

  // Ordinary clean project directory is accepted (outside DSH home parent).
  const okCase = makeCtx(cleanDir);
  const authOk = createAuthority(okCase.ctx, undefined, { home: join(sandbox, 'dsh-root', 'dsh'), pluginRoot });
  assert.equal(authOk.identify(okCase.sess)?.kind, 'ordinary');

  // Protected directory (.ssh) and user profile root are rejected.
  const sshCase = makeCtx(sshDir);
  assert.equal(createAuthority(sshCase.ctx).identify(sshCase.sess), undefined);
  if (process.env.USERPROFILE) {
    const homeCase = makeCtx(process.env.USERPROFILE);
    assert.equal(createAuthority(homeCase.ctx).identify(homeCase.sess), undefined);
  }
  if (process.env.SystemRoot) {
    const sysCase = makeCtx(process.env.SystemRoot);
    assert.equal(createAuthority(sysCase.ctx).identify(sysCase.sess), undefined);
  }

  // Junction / symlink workspace directory is rejected.
  try {
    await symlink(cleanDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const linkCase = makeCtx(linkDir);
    assert.equal(createAuthority(linkCase.ctx).identify(linkCase.sess), undefined);
  } catch {
    // Ignore symlink privilege error on restricted environments.
  }

  // Four-tier privacy separation check.
  const url = 'https://www.bilibili.com/video/BV1GE411M72B/';
  const noEgress = videoQuestion([{ type: 'text', text: '请总结，禁止图像外发 ' + url }], { inlineReport: true });
  assert.equal(noEgress.forbidImageEgress, true);
  assert.equal(noEgress.visualMode, 'auto'); // local frame extraction still allowed
  const audioOnly = videoQuestion([{ type: 'text', text: '请总结，仅根据口播分析 ' + url }], { inlineReport: true });
  assert.equal(audioOnly.visualMode, 'off');
  const fullLocal = requestVideos([{ type: 'text', text: '全程本地处理 ' + url }]);
  assert.equal(fullLocal.privacy, 'local_only');
  assert.equal(resolveVideoRoute(fullLocal, { cloudEnabled: true, cloudPermitted: true, localReady: false }).route, 'Blocked');
});

test('repository licensing, Apache-2.0 §4(b) headers, CLA templates, logo integrity, and zero binaries in Git tree', async () => {
  const license = await readFile(join(repoRoot, 'LICENSE'), 'utf8');
  assert.match(license, /Sustainable Use License/);
  assert.match(license, /SUL-1\.0/);
  assert.match(license, /opt0c_native\.exe/);

  const pkg = JSON.parse(await readFile(join(pluginRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-video-v2');
  assert.equal(pkg.version, '1.0.0-beta.1');
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.deepEqual(pkg.dsh?.bundle?.platforms, ['win32']);
  assert.equal(existsSync(join(pluginRoot, 'cordis.patch.yml')), true);
  assert.equal(existsSync(join(repoRoot, 'AGENTS.md')), true);
  assert.equal(existsSync(join(repoRoot, 'scripts', 'lib', 'dsh-discovery.ps1')), true);

  const modifiedApacheFiles = [
    'upstream/frames.js',
    'upstream/http-input.js',
    'upstream/probe.js',
    'upstream/scan.js',
    'upstream/shadow.js',
    'upstream/pick-video-format.js',
    'audio/transcript-file.mjs',
  ];
  for (const rel of modifiedApacheFiles) {
    const header = (await readFile(join(pluginRoot, rel), 'utf8')).slice(0, 600);
    assert.match(header, /Apache-2\.0/, `Missing Apache-2.0 header in ${rel}`);
    assert.match(header, /Modified|Extracted|Derived/i, `Missing §4(b) modification notice in ${rel}`);
  }

  for (const lf of ['Apache-2.0.txt', 'CrispASR-LICENSE.txt', 'CrispASR-THIRD-PARTY-NOTICES.txt', 'LLVM-MinGW-LICENSE.txt']) {
    assert.equal(existsSync(join(repoRoot, 'licenses', lf)), true, `Missing licenses/${lf}`);
    assert.deepEqual(
      await readFile(join(pluginRoot, 'licenses', lf)),
      await readFile(join(repoRoot, 'licenses', lf)),
      `Standalone plugin/licenses/${lf} must stay byte-identical to root licenses/${lf} for DSH native install_bundle`,
    );
  }
  for (const doc of ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'MODIFICATIONS.md', 'LICENSING_FAQ.md']) {
    assert.deepEqual(
      await readFile(join(pluginRoot, doc)),
      await readFile(join(repoRoot, doc)),
      `Standalone plugin/${doc} must stay byte-identical to root ${doc} for DSH native install_bundle`,
    );
  }
  const claI = await readFile(join(repoRoot, 'legal', 'CLA-Individual-v1.0.md'), 'utf8');
  const claE = await readFile(join(repoRoot, 'legal', 'CLA-Entity-v1.0.md'), 'utf8');
  assert.match(claI, /Option Five|2\.3/);
  assert.match(claE, /Option Five|2\.3/);

  const logoBytes = await readFile(join(repoRoot, 'assets', '5c3bbc32e8ce45a7f67779c35912da63.png'));
  assert.equal(
    createHash('sha256').update(logoBytes).digest('hex'),
    '8cdc0812eb40bf432b0b6d6398421d108313e7ac668e369295e421b8bd586e22',
  );

  // Recursively verify zero forbidden binary/secret artifacts inside the public repository tree.
  const forbiddenExt = new Set(['.exe', '.dll', '.gguf', '.dpapi', '.sqlite', '.sqlite-wal', '.sqlite-shm']);
  const hits = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.test-runtime' || entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const lower = entry.name.toLowerCase();
        for (const ext of forbiddenExt) {
          if (lower.endsWith(ext)) hits.push(full);
        }
      }
    }
  }
  await walk(repoRoot);
  assert.deepEqual(hits, [], 'Public Git candidate must not contain prebuilt binaries or secret stores');
});

test('doctor.ps1 rejects stale runtime.json, Windows PID reuse, and version mismatch', { skip: process.platform !== 'win32' }, async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'zhiyin-doctor-stale-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const profileDir = join(sandbox, 'profiles', 'desktop');
  const modDir = join(profileDir, 'node_modules', 'dsh-video-v2');
  const dataRoot = join(sandbox, 'video-v2');
  await mkdir(modDir, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-desktop',
    dependencies: { 'dsh-video-v2': 'file:../../local-plugins/dsh-video-v2/1.0.0-beta.1' },
    dsh: { profile: { bundles: ['dsh-video-v2'] } },
  }));
  await writeFile(join(modDir, 'package.json'), JSON.stringify({ name: 'dsh-video-v2', version: '1.0.0-beta.1' }));
  await writeFile(join(modDir, 'index.mjs'), '// fixture entry\n');

  const doctorScript = join(repoRoot, 'scripts', 'doctor.ps1');
  const runDoctor = async () => {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', doctorScript, '-DshHome', sandbox, '-Json',
    ], { windowsHide: true });
    return JSON.parse(stdout);
  };
  const all9 = ['video_help', 'video_locate', 'video_prefetch', 'video_probe', 'video_report', 'video_status', 'video_storyboard', 'video_subtitles', 'video_zoom'];

  // Case 1: Dead PID (stale runtime.json)
  await writeFile(join(dataRoot, 'runtime.json'), JSON.stringify({
    version: '1.0.0-beta.1', pid: 999999, hostExe: 'C:\\Fake\\DSH NEXT.exe',
    entry: join(modDir, 'index.mjs'), registered: all9, startedAt: new Date().toISOString(),
  }));
  const dead = await runDoctor();
  assert.equal(dead.runtimeLoaded, false);
  assert.equal(dead.runtimeStaleReason, 'pid-not-running');

  // Case 2: Live PID reused by unrelated process (current node.exe test runner vs recorded DSH NEXT.exe)
  await writeFile(join(dataRoot, 'runtime.json'), JSON.stringify({
    version: '1.0.0-beta.1', pid: process.pid, hostExe: 'C:\\NonExistent\\DSH NEXT.exe',
    entry: join(modDir, 'index.mjs'), registered: all9, startedAt: new Date(Date.now() - 3600_000).toISOString(),
  }));
  const reused = await runDoctor();
  assert.equal(reused.runtimeLoaded, false);
  assert.equal(reused.runtimeStaleReason, 'pid-reused');
  assert.equal(reused.runtime.pidAlive, true);
  assert.equal(reused.runtime.pidIdentityValid, false);

  // Case 3: Matching live PID & hostExe, but loaded version != installed version
  await writeFile(join(dataRoot, 'runtime.json'), JSON.stringify({
    version: '1.0.0-rc.13.7', pid: process.pid, hostExe: process.execPath,
    entry: join(modDir, 'index.mjs'), registered: all9, startedAt: new Date().toISOString(),
  }));
  const mismatch = await runDoctor();
  assert.equal(mismatch.runtimeLoaded, false);
  assert.equal(mismatch.runtimeStaleReason, 'version-mismatch');
  assert.equal(mismatch.runtime.versionMatchesInstalled, false);

  // Case 4: Matching live PID, hostExe, version, entry, and all 9 tools -> verified
  await writeFile(join(dataRoot, 'runtime.json'), JSON.stringify({
    version: '1.0.0-beta.1', pid: process.pid, hostExe: process.execPath,
    entry: join(modDir, 'index.mjs'), registered: all9, startedAt: new Date().toISOString(),
  }));
  const ok = await runDoctor();
  assert.equal(ok.runtimeLoaded, true);
  assert.equal(ok.runtimeStaleReason, null);
  assert.equal(ok.runtime.versionMatchesInstalled, true);
  assert.equal(ok.runtime.entryMatchesInstalled, true);
  const live = { version:'1.0.0-beta.1', pid:process.pid, hostExe:process.execPath, entry:join(modDir,'index.mjs'),
    registered:all9, startedAt:new Date().toISOString() };
  for(const change of [{entry:undefined},{registered:all9.map(()=>all9[0])}]){
    await writeFile(join(dataRoot,'runtime.json'),JSON.stringify({...live,...change}));
    assert.equal((await runDoctor()).runtimeLoaded,false);
  }
  await writeFile(join(dataRoot,'runtime.json'),JSON.stringify(live));
  await writeFile(join(modDir,'package.json'),'{}');
  assert.equal((await runDoctor()).runtimeLoaded,false);
});

test('inventory allows Backend A uniform_estimate only with recorded alignment failure trace and rejects Backend C or forged receipts', async t => {
  const { createHash } = await import('node:crypto');
  const { inventory } = await import('../plugin/audio/r3/inventory.mjs');
  const { wave } = await import('../plugin/audio/audio-replay.mjs');
  const { defaults } = await import('../plugin/audio/gateway/config.mjs');
  const receipt = JSON.parse(await readFile(join(pluginRoot, 'audio', 'gateway', 'model-verification.json'), 'utf8'));
  const sha = buf => createHash('sha256').update(buf).digest('hex');

  const dir = await mkdtemp(join(tmpdir(), 'zhiyin-inv-uniform-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const owner = {
    taskId: 'a'.repeat(64),
    assetId: 'b'.repeat(64),
    kind: 'ordinary',
    workspaceId: '11111111-1111-4111-8111-111111111111',
    sessionId: 'session-22222222-2222-4222-8222-222222222222',
    messageId: '33333333-3333-4333-8333-333333333333',
    requestId: '55555555-5555-4555-8555-555555555555',
    linkIndex: 0,
  };
  const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const leaseId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const genId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const instId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const samples = 16000;
  const pcm = Buffer.alloc(samples * 2, 1);
  const wav = wave(pcm);
  const sourceKey = JSON.stringify(['local', 'demo', '1', 'v1', '0', 'm4a']);
  const binding = {
    owner,
    media: { platform: 'local', id: 'demo', version: 'v1', samples },
    ranges: [{ from: 0, to: samples }],
    sourceKey,
    processingVersion: 'opt-1c-r3/pcm16-outer45-fireredvad-18-22-native-ctc/1',
    representation: { bytes: 100, digest: 'e'.repeat(64) },
  };
  const jobDir = join(dir, 'jobs', jobId);
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'upload.wav'), wav);
  await writeFile(join(jobDir, 'input.wav'), wav);
  await writeFile(join(jobDir, 'request.json'), JSON.stringify({
    jobId, leaseId, owner, audioSha256: sha(wav), startSample: 0, originExplicit: true,
  }));
  await writeFile(join(jobDir, 'plan.json'), JSON.stringify({
    startSample: 0, endSample: samples, sampleRate: 16000, windows: [[0, samples]], skipped: [],
  }));
  await writeFile(join(jobDir, 'vad.json'), JSON.stringify({
    originSample: 0, enabled: true, probabilities: [0.9],
    model: { revision: receipt.vad.revision, verified: receipt.vad.files, protection: defaults.vad },
    skippedSamples: [], retainedSamples: [[0, samples]],
  }));
  await writeFile(join(jobDir, 'result.json'), JSON.stringify({
    status: 'completed', failedWindows: 0,
    response: { text: '哈哈', segments: [{ id: 0, start: 0, end: 1, text: '哈哈' }], duration: 1, model: defaults.model },
  }));
  const events = [
    { event: 'reserved', lease: leaseId, owner, instanceId: instId },
    { event: 'queued', lease: leaseId, jobId, instanceId: instId },
    { event: 'dispatched', jobId, generation: genId, instanceId: instId },
    { event: 'backend-settled', jobId, ok: true, instanceId: instId },
  ];
  await writeFile(join(dir, 'events.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');

  const modelA = {
    revision: defaults.expectedRevision,
    verified: receipt.aed.files,
    torch: '2.10.0+cpu',
    assignedLoad: true,
    inferenceMode: true,
    intraOp: 8, interOp: 1, windowTargetSeconds: 18, windowMaxSeconds: 22,
    decoderConfig: { use_gpu: false, use_half: false, beam_size: 3, return_timestamp: true },
  };
  const modelC = {
    backend: 'CrispASR',
    revision: defaults.expectedRevision,
    candidate: 'OPT-0C-R1',
    nativeFilesSha256: receipt.nativeFiles,
    ggufSha256: receipt.gguf.sha256,
    sourceWeightSha256: receipt.aed.files['model.pth.tar'].sha256,
    precision: 'FP32', beam: 3, nbest: 1, threads: 8, batch: 1,
  };
  const baseWin = {
    id: 'window-001', startSample: 0, endSample: samples, status: 'recognized',
    text: '哈哈', error: null, pcmSha256: sha(pcm),
    timestampSource: 'uniform_estimate',
    absoluteTimestamps: [{ token: '哈', startSeconds: 0, endSeconds: 0.5 }, { token: '哈', startSeconds: 0.5, endSeconds: 1 }],
    trace: { alignment: [{ frames: 2, targets: [[1, 1]], error: 'RuntimeError: targets length is too long for CTC' }] },
  };
  const g = { data: dir, request: async () => ({ jobs: [{ jobId, owner, status: 'completed' }] }) };

  // 1. Backend A with recorded alignment error + absoluteTimestamps -> PASS
  await writeFile(join(jobDir, 'model.json'), JSON.stringify(modelA));
  await writeFile(join(jobDir, 'windows.jsonl'), JSON.stringify(baseWin) + '\n');
  const inv = await inventory(g, binding);
  assert.equal(inv.completed.length, 1);
  assert.equal(inv.attempts[0].backend, 'A');

  // 2. Backend A uniform_estimate without recorded alignment failure error -> REJECT
  await writeFile(join(jobDir, 'windows.jsonl'), JSON.stringify({ ...baseWin, trace: { alignment: [{ frames: 2 }] } }) + '\n');
  await assert.rejects(() => inventory(g, binding), /alignment failure trace/);

  // 3. Backend C uniform_estimate -> REJECT (must remain strictly native_ctc)
  await writeFile(join(jobDir, 'model.json'), JSON.stringify(modelC));
  await writeFile(join(jobDir, 'windows.jsonl'), JSON.stringify(baseWin) + '\n');
  await assert.rejects(() => inventory(g, binding), /native_ctc/);
});
