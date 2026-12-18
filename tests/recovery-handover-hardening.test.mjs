// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createGateway } from '../plugin/audio/gateway/server.mjs';
import { defaults } from '../plugin/audio/gateway/config.mjs';
import { inspectRecoveryState, reconcileUnsettledJob } from '../plugin/host/recovery.mjs';
import { dailyBeijingWindow, dailyCloudUsage } from '../plugin/host/daily-policy.mjs';
import { maxReportTemplateBytes, resolveReportTemplate, softWarnReportTemplateBytes } from '../plugin/host/report-template.mjs';
import { reportInstructions } from '../plugin/host/report.mjs';
import { missingRecoveryReferenceNotice } from '../plugin/host/failure-notice.mjs';
import { prepareReportEvidence } from '../plugin/host/visual-request.mjs';
import { discoverPwsh } from '../plugin/host/runtime-config.mjs';
import { createAuthority } from '../plugin/host/authority.mjs';
import { videoBatchOwner } from '../plugin/host/task-owner.mjs';
import { sha256 } from '../plugin/host/util.mjs';

const runExec = promisify(execFile);
const repoRoot = join(import.meta.dirname, '..');
const recoveryModuleUrl = pathToFileURL(join(repoRoot, 'plugin', 'host', 'recovery.mjs')).href;

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function setupUnsettledFixture(dir, { settledOnDisk = false, backendSettledFailure = true } = {}) {
  const gwDir = join(dir, 'audio', 'gateway');
  const jobsDir = join(gwDir, 'jobs');
  mkdirSync(jobsDir, { recursive: true });
  const now = Date.now();
  const ceiling = 200_000_000;
  const window = dailyBeijingWindow(ceiling, now);
  writeFileSync(join(dir, 'released-scopes.json'), JSON.stringify({ cloudDaily: { enabled: true, estimateCeilingNanoCny: ceiling } }));

  const jobId = randomUUID();
  const taskId = 'a'.repeat(64);
  const owner = { workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(), messageId: randomUUID(), kind: 'ordinary', requestId: randomUUID(), taskId, assetId: 'b'.repeat(64), linkIndex: 0 };
  const jobDir = join(jobsDir, jobId);
  mkdirSync(jobDir, { recursive: true });
  writeFileSync(join(jobDir, 'request.json'), JSON.stringify({ jobId, owner, startSample: 0 }));
  if (settledOnDisk) {
    writeFileSync(join(jobDir, 'cloud-receipt.json'), JSON.stringify({ jobId, state: 'completed', requestId: 'req-1' }));
  } else {
    writeFileSync(join(jobDir, 'cloud-unsettled.json'), JSON.stringify({
      jobId, from: 0, to: 16000, state: 'settlement-unknown', phase: 'response-body', code: 'ECONNRESET',
      reservedNanoCny: 50_000_000, connected: true, transport: { status: 200, responseBytesObserved: 524288 },
    }));
  }
  const db = new DatabaseSync(join(gwDir, 'bailian-daily.sqlite'));
  db.exec('CREATE TABLE quota(id TEXT PRIMARY KEY, config TEXT NOT NULL);');
  db.exec('CREATE TABLE attempts(scope TEXT PRIMARY KEY, quota TEXT NOT NULL, state TEXT NOT NULL, row TEXT NOT NULL);');
  db.prepare('INSERT INTO attempts VALUES(?,?,?,?)').run(
    sha256(jobId), window.id, settledOnDisk ? 'completed' : 'pending',
    JSON.stringify({ jobId, owner, from: 0, to: 16000, reservedNanoCny: 50_000_000, ...(settledOnDisk && { estimateNanoCny: 2_500_000 }) })
  );
  db.close();

  const ev = [{ at: new Date().toISOString(), instanceId: 'g-1', event: 'dispatched', jobId, generation: 'gen-1' }];
  if (backendSettledFailure) {
    ev.push({ at: new Date().toISOString(), instanceId: 'g-1', event: 'backend-settled', jobId, ok: false });
  }
  writeFileSync(join(gwDir, 'events.jsonl'), ev.map(x => JSON.stringify(x)).join('\n') + '\n');
  writeFileSync(join(gwDir, 'admission-blocked.json'), JSON.stringify({ at: new Date().toISOString(), reason: 'unconfirmed Gateway settlement' }) + '\n');
  return { gwDir, jobsDir, jobDir, jobId, taskId, owner, window, now };
}

function runCrashChild(dataRoot, jobId, disposition, crashStage) {
  const script = `
    const { reconcileUnsettledJob } = await import(${JSON.stringify(recoveryModuleUrl)});
    reconcileUnsettledJob(${JSON.stringify(dataRoot)}, {
      jobId: ${JSON.stringify(jobId)},
      disposition: ${JSON.stringify(disposition)},
      note: 'crash-injection-${crashStage}',
      confirm: true,
      _onCheckpoint(stage) {
        if (stage === ${JSON.stringify(crashStage)}) process.exit(99);
      },
    });
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
}

// ============================================================================
// 1. Recovery Concurrency (owner.sqlite bidirectional mutex) & Crash Consistency
// ============================================================================

test('recovery holds owner.sqlite exclusively across the critical section (bidirectional exclusion with Gateway + concurrent reconcile + abrupt kill cleanup)', async () => {
  const dir = makeTempDir('zhiyin-hf1-lock-');
  try {
    const { gwDir, jobId } = setupUnsettledFixture(dir);

    // Direction A: Child 1 acquires owner.sqlite inside reconcileUnsettledJob and holds it
    const holderScript = `
      const { reconcileUnsettledJob } = await import(${JSON.stringify(recoveryModuleUrl)});
      reconcileUnsettledJob(${JSON.stringify(dir)}, {
        jobId: ${JSON.stringify(jobId)},
        disposition: 'billed-external',
        note: 'hold-lock',
        confirm: true,
        _onCheckpoint(stage) {
          if (stage === 'lock-acquired') {
            console.log('LOCK_HELD');
            const end = Date.now() + 30000;
            while (Date.now() < end) {}
          }
        },
      });
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Timed out waiting for holder lock')), 10000);
        holder.stdout.on('data', chunk => {
          if (String(chunk).includes('LOCK_HELD')) { clearTimeout(timer); resolve(); }
        });
        holder.once('exit', code => { clearTimeout(timer); reject(Error(`Holder exited early: ${code}`)); });
      });

      // Concurrent reconciliation MUST fail immediately with gateway-active
      assert.throws(
        () => reconcileUnsettledJob(dir, { jobId, disposition: 'billed-external', confirm: true }),
        err => err.code === 'gateway-active'
      );

      // Concurrent Audio Gateway startup MUST ALSO fail to acquire owner.sqlite (zero TOCTOU window!)
      const gw = createGateway({
        config: { ...defaults, bind: '127.0.0.1' },
        data: gwDir,
        controlToken: 'a'.repeat(43),
        launch() { throw Error('not used'); },
        admit: async () => true,
        selectBackend: async () => {},
        verifyLease: () => ({}),
      });
      await assert.rejects(() => gw.listen(0), /locked|busy/i);
    } finally {
      // Abruptly kill Child 1 -> OS kernel releases owner.sqlite immediately (no stale PID lock!)
      holder.kill('SIGKILL');
      await new Promise(r => holder.once('exit', r));
    }

    // Immediately after abrupt kill, reconciliation succeeds cleanly without any stale-lock error
    const done = reconcileUnsettledJob(dir, { jobId, disposition: 'billed-external', note: 'post-kill-ok', confirm: true });
    assert.equal(done.ok, true);
    assert.equal(done.fenceCleared, true);

    // Verify Gateway can cleanly start and recover with operator-reconciled in events.jsonl
    const gwAfter = createGateway({
      config: { ...defaults, bind: '127.0.0.1' },
      data: gwDir,
      controlToken: 'b'.repeat(43),
      launch() { throw Error('not used'); },
      admit: async () => true,
      selectBackend: async () => {},
      verifyLease: () => ({}),
    });
    const url = await gwAfter.listen(0);
    try {
      assert.match(url, /^http:\/\/127\.0\.0\.1:/);
      // Direction B: While real Audio Gateway is running, reconciliation MUST be rejected with gateway-active
      assert.throws(
        () => reconcileUnsettledJob(dir, { jobId, disposition: 'billed-external', confirm: true }),
        err => err.code === 'gateway-active'
      );
    } finally {
      await gwAfter.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real child-process crash injection at all 4 commit stages preserves invariants, blocks conflicting disposition replay, and completes idempotently', () => {
  for (const stage of ['after-ledger-commit', 'after-tmp-write', 'after-result-write', 'after-journal-append']) {
    const dir = makeTempDir(`zhiyin-hf1-crash-${stage}-`);
    try {
      const { gwDir, jobDir, jobId, now } = setupUnsettledFixture(dir, { backendSettledFailure: true });
      const crashed = runCrashChild(dir, jobId, 'billed-external', stage);
      assert.equal(crashed.status, 99, `Expected abrupt exit 99 at ${stage}, stderr=${crashed.stderr}`);

      // Fence MUST STILL BE ACTIVE after every crash stage before unlink!
      assert.equal(existsSync(join(gwDir, 'admission-blocked.json')), true, `Fence must stay active after crash at ${stage}`);
      const inspected = inspectRecoveryState(dir);
      assert.equal(inspected.fenceActive, true);
      assert.equal(inspected.needsReconciliation, true);

      if (stage === 'after-tmp-write') {
        assert.equal(existsSync(join(jobDir, 'result.json')), false, 'result.json must not exist before linkSync');
        assert.ok(readdirSync(jobDir).some(n => n.endsWith('.reconcile.tmp')), 'orphan tmp exists before replay');
      }
      if (stage === 'after-result-write') {
        // Even with backend-settled ok:false, reconciled result.json pending journal MUST stay visible!
        assert.equal(inspected.unconfirmedJobs.some(u => u.jobId === jobId && u.reconciledResultPendingJournal), true);
        assert.equal(inspected.incompleteReconciliations.some(i => i.jobId === jobId && i.missingJournal), true);
      }

      // Replay with CONFLICTING disposition ('unbilled' vs committed 'billed-external') MUST BE REJECTED!
      assert.throws(
        () => reconcileUnsettledJob(dir, { jobId, disposition: 'unbilled', note: 'conflicting', confirm: true }),
        err => err.code === 'reconciliation-disposition-conflict' && err.priorDisposition === 'billed-external'
      );
      assert.equal(existsSync(join(gwDir, 'admission-blocked.json')), true, 'Conflicting replay must never clear fence');

      // Replay with SAME disposition ('billed-external') completes idempotently, cleans orphan tmp, and clears fence!
      const replay = reconcileUnsettledJob(dir, { jobId, disposition: 'billed-external', note: 'idempotent-replay', confirm: true });
      assert.equal(replay.ok, true);
      assert.equal(replay.disposition, 'billed-external');
      assert.equal(replay.accountedNanoCny, 50_000_000);
      assert.equal(replay.ledgerAction, 'already-reconciled');
      assert.equal(replay.fenceCleared, true);
      assert.equal(existsSync(join(gwDir, 'admission-blocked.json')), false);
      assert.equal(readdirSync(jobDir).some(n => n.endsWith('.reconcile.tmp')), false, 'orphan tmp must be cleaned up');
      assert.equal(JSON.parse(readFileSync(join(jobDir, 'result.json'), 'utf8')).reconciled.disposition, 'billed-external');
      assert.equal(dailyCloudUsage(dir, { now }).reconciledAccountedNanoCny, 50_000_000);

      // Post-completion conflicting replay is ALSO rejected
      assert.throws(
        () => reconcileUnsettledJob(dir, { jobId, disposition: 'unbilled', confirm: true }),
        err => err.code === 'reconciliation-disposition-conflict'
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('recovery refuses settled cloud-receipt.json, corrupted result.json, corrupted events.jsonl, and non-unsettled jobs', () => {
  // 1. Settled cloud-receipt.json without result.json -> refuse (do not overwrite paid receipt!)
  const dir1 = makeTempDir('zhiyin-hf1-settled-');
  try {
    const { jobId } = setupUnsettledFixture(dir1, { settledOnDisk: true });
    assert.throws(
      () => reconcileUnsettledJob(dir1, { jobId, disposition: 'abandoned', confirm: true }),
      err => err.code === 'job-already-settled-receipt'
    );
  } finally { rmSync(dir1, { recursive: true, force: true }); }

  // 2. Corrupted result.json -> refuse
  const dir2 = makeTempDir('zhiyin-hf1-corrupt-res-');
  try {
    const { jobDir, jobId } = setupUnsettledFixture(dir2);
    writeFileSync(join(jobDir, 'result.json'), '{"status": "fail');
    assert.throws(
      () => reconcileUnsettledJob(dir2, { jobId, disposition: 'billed-external', confirm: true }),
      err => err.code === 'job-result-corrupted'
    );
  } finally { rmSync(dir2, { recursive: true, force: true }); }

  // 3. Truncated events.jsonl -> refuse & report journalCorrupted
  const dir3 = makeTempDir('zhiyin-hf1-corrupt-jnl-');
  try {
    const { gwDir, jobId } = setupUnsettledFixture(dir3);
    writeFileSync(join(gwDir, 'events.jsonl'), '{"event":"dispatched"}\n{"broken":');
    assert.equal(inspectRecoveryState(dir3).journalCorrupted, true);
    assert.throws(
      () => reconcileUnsettledJob(dir3, { jobId, disposition: 'billed-external', confirm: true }),
      err => err.code === 'journal-corrupted'
    );
  } finally { rmSync(dir3, { recursive: true, force: true }); }
});

// ============================================================================
// 2. Reliable Cloud-to-Local Handover & Real DSH Agent-Loop Command Lifecycle
// ============================================================================

async function createHostFixture({ localReady = false, handoverCheckpoint } = {}) {
  const testRuntime = join(repoRoot, '.test-runtime');
  mkdirSync(testRuntime, { recursive: true });
  const dir = mkdtempSync(join(testRuntime, 'zy03c-hf1-host-'));
  const homeDir = join(dir, 'dsh-home');
  const wsDir = mkdtempSync(join(testRuntime, 'zy03c-hf1-ws-'));
  const fakeMods = join(dir, 'mods');
  const fakeZod = join(fakeMods, 'zod');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(fakeZod, { recursive: true });
  writeFileSync(join(fakeMods, 'package.json'), '{"name":"test-mods"}');
  writeFileSync(join(fakeZod, 'package.json'), '{"name":"zod","main":"index.js"}');
  writeFileSync(join(fakeZod, 'index.js'), `
    const chain = () => new Proxy(function () { return chain(); }, {
      get: (_t, prop) => prop === 'parse' ? (v => v) : (() => chain()),
    });
    const z = new Proxy({}, { get: () => () => chain() });
    module.exports = { z };
  `);

  // Provision mock local ASR paths if requested so runtimeCfg.localAsr.ready === true
  const localAsrRoot = join(homeDir, 'video-v2', 'local-asr');
  if (localReady) {
    const nativeDir = join(localAsrRoot, 'native');
    const modelsDir = join(localAsrRoot, 'models');
    const aedDir = join(modelsDir, 'FireRedASR2-AED');
    const vadDir = join(modelsDir, 'FireRedVAD');
    const srcDir = join(localAsrRoot, 'FireRedASR2S');
    const venvSite = join(localAsrRoot, 'venv', 'Lib', 'site-packages');
    for (const d of [nativeDir, aedDir, vadDir, srcDir, venvSite]) mkdirSync(d, { recursive: true });
    for (const f of ['opt0c_native.exe', 'libomp.dll', 'libc++.dll', 'libunwind.dll']) writeFileSync(join(nativeDir, f), 'stub');
    writeFileSync(join(aedDir, 'dict.txt'), 'stub');
    writeFileSync(join(aedDir, 'train_bpe1000.model'), 'stub');
    writeFileSync(join(vadDir, 'model.pth.tar'), 'stub');
    const ggufPath = join(modelsDir, 'firered-aed-fp32.gguf');
    writeFileSync(ggufPath, '');
    spawnSync('fsutil', ['sparse', 'setflag', ggufPath], { windowsHide: true });
    truncateSync(ggufPath, 4731743648);
    mkdirSync(join(localAsrRoot, 'venv', 'Scripts'), { recursive: true });
    writeFileSync(join(localAsrRoot, 'venv', 'Scripts', 'python.exe'), 'stub');
    writeFileSync(join(homeDir, 'video-v2', 'config.json'), JSON.stringify({
      bins: { python: join(localAsrRoot, 'venv', 'Scripts', 'python.exe') },
      localAsr: {
        nativeDir,
        gguf: ggufPath,
        fireredAedDir: aedDir,
        fireredVadDir: vadDir,
        fireredSourceDir: srcDir,
        venvSitePackages: venvSite,
      },
    }));
  }

  const wsId = randomUUID();
  const wsCreatedAt = new Date().toISOString();
  const sessionA = 'session-' + randomUUID();
  const sessionB = 'session-' + randomUUID();
  const domainTables = new Map([['batches', new Map()], ['assets', new Map()]]);

  const makeSession = sid => {
    const events = [];
    let seq = 1;
    return {
      events,
      obj: {
        id: sid,
        header: { id: sid, cwd: wsDir, delegationDepth: 0 },
        get seq() { return seq; },
        inheritedEventCount: 0,
        snapshotEvents: (from = 0) => events.filter(e => e.seq >= from),
        append(type, data) { const ev = { seq: ++seq, type, data }; events.push(ev); return ev; },
      },
    };
  };
  const sA = makeSession(sessionA);
  const sB = makeSession(sessionB);
  const sessionsMap = new Map([[sessionA, sA], [sessionB, sB]]);
  const makeAgent = s => ({
    id: s.obj.id,
    session: s.obj,
    status: 'idle',
    inbox: { hasPending: false, nextStep: [] },
    modelSelection: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
  });
  const agentsMap = new Map([[sessionA, makeAgent(sA)], [sessionB, makeAgent(sB)]]);

  let currentTurn = 1;
  let failNextBatchPut = false;
  let activeDispose = null;

  async function boot({ checkpoint = handoverCheckpoint } = {}) {
    const handlers = new Map();
    const guards = [];
    const prompts = [];
    const emit = (name, ...args) => { for (const fn of handlers.get(name) ?? []) fn(...args); };
    const runPreStep = async payload => {
      const list = handlers.get('agent/pre-step') ?? [];
      let idx = 0;
      const next = async () => {
        if (idx < list.length) return list[idx++](payload, next);
        return { kind: 'enter', messages: payload.messages };
      };
      return next();
    };
    const makeTable = name => {
      const m = domainTables.get(name);
      return {
        entries: () => m.entries(),
        get: k => m.get(k),
        put: async (k, v) => {
          if (name === 'batches' && failNextBatchPut) {
            failNextBatchPut = false;
            throw Error('Simulated queue storage failure');
          }
          m.set(k, v);
        },
        update: async (k, fn) => { m.set(k, fn(m.get(k))); },
      };
    };
    const controller = {
      attachment: async () => {},
      async prompt(req) {
        const s = sessionsMap.get(req.sessionId);
        const msg = { id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: req.requestId, principal: { kind: 'owner' } }, content: req.content };
        s.obj.append('agent/inbox/spliced', { target: 'next-turn', inserted: [msg], removedCount: 0 });
        return { accepted: true, _msg: msg };
      },
      commands: { resolveAgent: async sid => agentsMap.get(sid) },
    };
    const ctx = {
      on(name, fn) {
        const list = handlers.get(name) ?? [];
        list.push(fn);
        handlers.set(name, list);
        return () => { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); };
      },
      get: k => k === 'sessionController' ? controller : k === 'agentPresets' ? { presetForSession: () => 'standard' } : undefined,
      tools: {
        register: () => () => {},
        definitions: () => ['video_help','video_locate','video_prefetch','video_probe','video_report','video_status','video_storyboard','video_subtitles','video_zoom'].map(name => ({ name })),
        guard: fn => { guards.push(fn); return () => {}; },
        async resolve({ agent }) {
          return {
            view: scope => scope === agent ? new Map([
              ['pwsh', { name: 'pwsh' }], ['web_search', { name: 'web_search' }], ['video_status', { name: 'video_status' }], ['video_subtitles', { name: 'video_subtitles' }],
            ]) : new Map(),
            dispose() {},
          };
        },
      },
      agents: {
        get: id => agentsMap.get(id),
        list: () => [...agentsMap.values()],
        turnBoundaryOf: () => ({ lastTurn: currentTurn }),
      },
      sessions: {
        get: id => sessionsMap.get(id)?.obj,
        flush: async () => true,
      },
      sessionPersistence: { getSessionMeta: () => ({ workspaceId: wsId, archived: false }) },
      sessionController: controller,
      agentPresets: { getSelectedPresetId: () => undefined },
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{ id: wsId, path: wsDir, title: 'test', sessionIds: [sessionA, sessionB], createdAt: wsCreatedAt }],
        get: id => id === wsId ? { id: wsId, path: wsDir, title: 'test', sessionIds: [sessionA, sessionB], createdAt: wsCreatedAt } : undefined,
      },
      jobs: { wait: async () => {}, start: () => ({}) },
      storageDomain: { open: async () => ({ table: makeTable, close() {} }) },
      llm: { streamWithRegistration: () => {}, resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
      attachments: { readImageRequest: async () => {}, readImage: async () => {} },
      fs: { resolve: p => p },
      shell: { execute: async () => {} },
      sessionQuery: { searchSessions: async () => [] },
      workingDirectory: { get: () => wsDir },
      subagents: { isSubagent: () => false },
      systemPrompt: { context: cfg => { prompts.push(cfg); return () => {}; } },
    };

    const prevHome = process.env.DSH_HOME;
    const prevMods = process.env.ZHIYIN_HOST_MODULES_DIR;
    process.env.DSH_HOME = homeDir;
    process.env.ZHIYIN_HOST_MODULES_DIR = fakeMods;
    const { apply } = await import('../plugin/index.mjs');
    activeDispose = await apply(ctx, { pwshPath: '', ...(checkpoint && { _onHandoverCheckpoint: checkpoint }) });

    // Simulate exact dsh-agent-loop order: prompt -> claimed -> tools.resolve -> assemble -> pre-step -> refreshContext -> user/message -> turn/end
    async function sendInRealLoopOrder(sid, text, { extraMessages = [], emitTurnEnd = true, assistantReplyText = null } = {}) {
      const reqId = randomUUID();
      currentTurn++;
      const turn = currentTurn;
      const agent = agentsMap.get(sid);
      const s = sessionsMap.get(sid);
      const res = await controller.prompt.call({ ctx: { invocation: { peer: { principal: { kind: 'owner' } } } } }, {
        sessionId: sid, requestId: reqId, content: [{ type: 'text', text }],
      });
      const msg = res._msg;
      const claimed = [msg, ...extraMessages];
      s.obj.append('turn/start', { turn });
      for (const m of claimed) emit('agent/inbox/claimed', { agent, message: m, turn });
      const toolSet = await ctx.tools.resolve({ agent, modelSelection: agent.modelSelection });
      const visibleTools = [...toolSet.view(agent).keys()];
      toolSet.dispose();
      const cmdPrompt = prompts.find(p => p.name === 'video-v2-owner-command');
      const promptBeforePreStep = cmdPrompt.text({ agent });
      await runPreStep({ agent, messages: claimed, turn, step: 1 });
      // Real dsh-agent-loop L856 refreshContext runs AFTER agent/pre-step and BEFORE user/message!
      const promptAfterPreStep = cmdPrompt.text({ agent });
      // Real dsh-agent-loop L878 appends user/message AFTER refreshContext
      const userEv = s.obj.append('user/message', msg);
      emit('session/event', s.obj, userEv);
      await new Promise(r => setTimeout(r, 60));
      let concludeCalls = 0;
      const guardResult = guards.map(g => g({ agent, name: 'pwsh', arguments: {}, concludeTurn() { concludeCalls++; } })).find(Boolean);
      if (typeof assistantReplyText === 'string') {
        const assistEv = s.obj.append('assistant/message', { turn, step: 1, message: { id: randomUUID(), role: 'assistant', content: [{ type: 'text', text: assistantReplyText }] } });
        emit('session/event', s.obj, assistEv);
      }
      if (emitTurnEnd) {
        const endEv = s.obj.append('turn/end', { turn, reason: { kind: 'completed' } });
        emit('session/event', s.obj, endEv);
        await new Promise(r => setTimeout(r, 40));
      }
      return { reqId, turn, msg, visibleTools, promptBeforePreStep, promptAfterPreStep, guardResult, concludeCalls };
    }

    return {
      ctx, controller, prompts, guards, emit, sendInRealLoopOrder,
      restoreEnv() {
        if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
        if (prevMods === undefined) delete process.env.ZHIYIN_HOST_MODULES_DIR; else process.env.ZHIYIN_HOST_MODULES_DIR = prevMods;
      },
      async dispose() {
        await activeDispose?.();
        activeDispose = null;
      },
    };
  }

  function seedPausedCloudTask(sid, ctx) {
    const reqId = randomUUID();
    const msgId = randomUUID();
    const url = 'https://www.youtube.com/watch?v=4QO1Io4IrOE';
    const owner = videoBatchOwner({ workspaceId: wsId, sessionId: sid, messageId: msgId, kind: 'ordinary', requestId: reqId });
    const batchId = sha256(JSON.stringify(['video-batch/r1', sid, msgId]));
    const taskId = sha256(JSON.stringify(['video-task/1', batchId, 0]));
    const dataRoot = join(homeDir, 'video-v2');
    const taskDir = join(dataRoot, 'tasks', taskId);
    const gwDir = join(dataRoot, 'audio', 'gateway');
    mkdirSync(taskDir, { recursive: true });
    mkdirSync(gwDir, { recursive: true });
    const audioPath = join(taskDir, 'track-preserved.media');
    const audioBytes = Buffer.from('preserved-youtube-audio-bytes-for-handover');
    writeFileSync(audioPath, audioBytes);
    const sourceObj = {
      path: audioPath, sha256: sha256(audioBytes), bytes: audioBytes.length,
      kind: 'encoded-track', identity: { platform: 'youtube', objectId: '4QO1Io4IrOE' },
      durationSeconds: 4176, usedLogin: false, accountState: 'anonymous',
    };
    const sourcePath = join(taskDir, 'source.json');
    const sourceRaw = JSON.stringify(sourceObj);
    writeFileSync(sourcePath, sourceRaw);
    writeFileSync(join(gwDir, 'admission-blocked.json'), JSON.stringify({ at: new Date().toISOString(), reason: 'unconfirmed Gateway settlement' }) + '\n');

    const db = new DatabaseSync(join(dataRoot, 'control.sqlite'));
    const epoch = randomUUID();
    db.prepare('INSERT OR REPLACE INTO scope_epoch VALUES(?,?)').run(sid, epoch);
    const auth = createAuthority(ctx, undefined, { home: homeDir, pluginRoot: join(repoRoot, 'plugin') });
    const liveScope = auth.identify(sessionsMap.get(sid).obj);
    assert.ok(liveScope, 'Seeded session must pass live authority.identify');
    const scopeObj = { ...liveScope, epoch };
    const planObj = {
      links: [url], preferred: 'Cloud', explicitLocal: false, privacy: 'policy_required',
      route: { route: 'Cloud' }, inlineReport: true, cloudMode: 'daily', cloudWindowId: 'bailian-daily-2026-12-16',
    };
    const chosen = agentsMap.get(sid).modelSelection;
    db.prepare('INSERT OR REPLACE INTO plans VALUES(?,?,?,?,?,?)').run(sid, reqId, JSON.stringify(scopeObj), JSON.stringify(planObj), JSON.stringify(chosen), 1);
    db.close();

    domainTables.get('batches').set(batchId, {
      id: batchId, requestId: reqId, owner,
      target: { channel: 'native-present', destination: sid, bindingRevision: 'video-v2/1' },
      admission: { seq: 1, selection: chosen, route: { preferred: 'Cloud', effective: 'Cloud', privacy: 'policy_required', explicitLocal: false, forceRetranscribe: false } },
      tasks: [{
        id: taskId, logicalAssetId: sha256('asset-' + taskId), linkIndex: 0, url,
        phases: {
          media: { status: 'ready', attempts: 1, artifact: { path: sourcePath, sha256: sha256(sourceRaw) } },
          l0: { status: 'failed', attempts: 1, error: 'Original Gateway settlement pending' },
          result: { status: 'pending', attempts: 0 },
        },
        delivery: { key: sha256('del-' + taskId), state: 'pending', attempts: 0 },
      }],
    });
    return { batchId, taskId, audioPath, fencePath: join(gwDir, 'admission-blocked.json') };
  }

  return {
    dir, homeDir, wsDir, sessionA, sessionB, domainTables, boot, seedPausedCloudTask,
    setFailNextBatchPut(val) { failNextBatchPut = val; },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    },
  };
}

test('real dsh-agent-loop lifecycle: owner command executes in pre-step before refreshContext, strips all tools on command turn, restores tools on normal turn, handles multi-message merge & sequential commands', async () => {
  const fx = await createHostFixture({ localReady: false });
  let host;
  try {
    host = await fx.boot();

    // 1. Control command turn in EXACT dsh-agent-loop order (pre-step -> refreshContext -> user/message)
    const r1 = await host.sendInRealLoopOrder(fx.sessionA, `继续视频任务 ${'8'.repeat(64)}`);
    assert.deepEqual(r1.visibleTools, [], 'Command turn MUST expose 0 tools via tools.resolve so LLM cannot loop');
    assert.match(r1.promptAfterPreStep, /已由插件程序确定性执行完成/, 'Deterministic outcome must be populated before refreshContext (before user/message)');
    assert.match(r1.promptAfterPreStep, /未找到处于“媒体就绪且转写暂停”状态/);
    assert.ok(typeof r1.guardResult === 'string' && r1.concludeCalls === 1, 'offGuard must also call concludeTurn as defense-in-depth');

    // 2. After turn/end, next normal turn MUST regain full normal tools (no stale command leak!)
    const agentA = host.ctx.agents.get(fx.sessionA);
    const normalSet = await host.ctx.tools.resolve({ agent: agentA });
    assert.ok(normalSet.view(agentA).has('pwsh') && normalSet.view(agentA).has('video_status'), 'Normal turn must keep normal tools');
    normalSet.dispose();

    // 3. Multi-message merge (interleaved normal user message + command in same turn) yields cleanly to normal tools
    const extraNormal = { id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: randomUUID(), principal: { kind: 'owner' } }, content: [{ type: 'text', text: '顺便帮我看一下 README' }] };
    const rMerged = await host.sendInRealLoopOrder(fx.sessionA, `取消视频任务 ${'8'.repeat(64)}`, { extraMessages: [extraNormal] });
    assert.ok(rMerged.visibleTools.includes('pwsh'), 'Multi-message merged turn must yield command constraint');
    assert.equal(rMerged.promptAfterPreStep, '', 'Multi-message merged turn must not inject pure-command prompt');

    // 4. Sequential command on next turn gets its own distinct outcome (zero cross-turn bleed)
    const r2 = await host.sendInRealLoopOrder(fx.sessionA, `取消视频任务 ${'7'.repeat(64)}`);
    assert.deepEqual(r2.visibleTools, []);
    assert.match(r2.promptAfterPreStep, /知音视频控制指令（cancel-video-task）/);
    assert.match(r2.promptAfterPreStep, /未找到可取消的对应视频任务/);

    // 5. Persisted command_outcome survives plugin restart
    const db = new DatabaseSync(join(fx.homeDir, 'video-v2', 'control.sqlite'));
    const persisted = db.prepare('SELECT type, status FROM command_outcome WHERE session=? AND request=?').get(fx.sessionA, r2.reqId);
    db.close();
    assert.deepEqual({ ...persisted }, { type: 'cancel-video-task', status: 'unavailable' });
  } finally {
    await host?.dispose();
    host?.restoreEnv();
    fx.cleanup();
  }
});

test('reliable cloud-to-local handover protects old task on submit failure, recovers crash-after-submit on restart, deduplicates repeats, preserves cloud fence, and enforces session isolation', async () => {
  const fx = await createHostFixture({ localReady: true });
  let host;
  try {
    host = await fx.boot();
    const { batchId, taskId, fencePath } = fx.seedPausedCloudTask(fx.sessionA, host.ctx);

    // 1. Cross-session isolation: Session B CANNOT switch Session A's task
    const cross = await host.sendInRealLoopOrder(fx.sessionB, `改用本地继续视频任务 ${taskId}`);
    assert.match(cross.promptAfterPreStep, /未找到可切换至本地 ASR 的暂停视频任务/);
    assert.equal(fx.domainTables.get('batches').size, 1);

    // 2. Phase 2 submit failure -> old cloud task MUST NOT be cancelled or placed in video_stop!
    fx.setFailNextBatchPut(true);
    const failRun = await host.sendInRealLoopOrder(fx.sessionA, `改用本地继续视频任务 ${taskId}`);
    assert.match(failRun.promptAfterPreStep, /原云端任务未被取消/);
    assert.equal(fx.domainTables.get('batches').get(batchId).tasks[0].delivery.state, 'pending', 'Old cloud task must remain pending');
    assert.equal(fx.domainTables.get('batches').size, 1);
    const dbCheck1 = new DatabaseSync(join(fx.homeDir, 'video-v2', 'control.sqlite'));
    assert.equal(dbCheck1.prepare('SELECT 1 FROM video_stop WHERE task=?').get(taskId), undefined, 'Old cloud task must not be in video_stop');
    assert.equal(dbCheck1.prepare('SELECT state FROM task_handover WHERE source_task=?').get(taskId).state, 'aborted');
    dbCheck1.close();

    // 3. Simulate crash right AFTER queue.submit (new local task exists, old cloud task not yet cancelled!)
    await host.dispose();
    host.restoreEnv();
    host = await fx.boot({
      checkpoint(stage) {
        if (stage === 'after-submit') throw Error('Simulated abrupt crash between submit and cancel');
      },
    });
    await host.sendInRealLoopOrder(fx.sessionA, `改用本地继续视频任务 ${taskId}`);
    // Right after simulated crash: 2 batches exist, handover is 'target-created', old task not cancelled yet
    assert.equal(fx.domainTables.get('batches').size, 2, 'New local batch must have been created');
    const dbCrash = new DatabaseSync(join(fx.homeDir, 'video-v2', 'control.sqlite'));
    const crashedRow = dbCrash.prepare('SELECT state, target_task FROM task_handover WHERE source_task=?').get(taskId);
    dbCrash.close();
    assert.equal(crashedRow.state, 'target-created');

    // 4. Restart plugin -> reconcilePendingHandovers() MUST finish cancelling old cloud task & mark 'completed'!
    await host.dispose();
    host.restoreEnv();
    host = await fx.boot();
    assert.equal(fx.domainTables.get('batches').get(batchId).tasks[0].delivery.state, 'failed');
    assert.equal(fx.domainTables.get('batches').get(batchId).tasks[0].delivery.reason, 'owner-switched-to-local');
    const dbRec = new DatabaseSync(join(fx.homeDir, 'video-v2', 'control.sqlite'));
    assert.equal(dbRec.prepare('SELECT state FROM task_handover WHERE source_task=?').get(taskId).state, 'completed');
    assert.equal(dbRec.prepare('SELECT reason FROM video_stop WHERE task=?').get(taskId).reason, 'owner-switched-to-local');
    dbRec.close();

    // 5. Cloud settlement fence MUST remain intact after local switch!
    assert.equal(existsSync(fencePath), true, 'Switching to Local ASR must NEVER clear Cloud settlement fence');

    // 6. Duplicate switch commands (both with explicit taskId and without) MUST NOT create a 3rd batch!
    const dup1 = await host.sendInRealLoopOrder(fx.sessionA, `改用本地继续视频任务 ${taskId}`);
    assert.match(dup1.promptAfterPreStep, /已交接给本地 ASR 任务/);
    assert.match(dup1.promptAfterPreStep, /无需重复切换/);
    assert.equal(fx.domainTables.get('batches').size, 2);

    const dup2 = await host.sendInRealLoopOrder(fx.sessionA, '改用本地继续视频任务');
    assert.match(dup2.promptAfterPreStep, /已交接给本地 ASR 任务/);
    assert.equal(fx.domainTables.get('batches').size, 2);
  } finally {
    await host?.dispose();
    host?.restoreEnv();
    fx.cleanup();
  }
});

// ============================================================================
// 3. Report Template 64 KiB Hard Cap, >16 KiB Warning, and 4-Tier Prompt Priority
// ============================================================================

test('report template supports up to 64 KiB without truncation, emits lightweight token notice above 16 KiB, and enforces 4-tier prompt priority', async () => {
  assert.equal(softWarnReportTemplateBytes, 16 * 1024);
  assert.equal(maxReportTemplateBytes, 64 * 1024);
  const dir = makeTempDir('zhiyin-hf1-tpl-');
  try {
    const ownerDir = join(dir, 'owner');
    const tplDir = join(ownerDir, 'report-templates');
    mkdirSync(tplDir, { recursive: true });
    writeFileSync(join(ownerDir, 'report-template.json'), JSON.stringify({ version: 1, mode: 'custom' }));

    // 1. 20 KiB custom template (>16 KiB, <=64 KiB) requesting timeline timestamps -> accepted in full + lightweight warning
    const header = '# 自定义时间轴深度报告\n请为每个章节提供清晰的时间轴表格与关键时间戳。\n\n';
    const filler = 'A'.repeat(20 * 1024 - Buffer.byteLength(header, 'utf8'));
    const tpl20k = header + filler;
    writeFileSync(join(tplDir, 'custom.md'), tpl20k, 'utf8');
    const res20k = resolveReportTemplate(dir);
    assert.equal(res20k.source, 'custom');
    assert.equal(res20k.fallback, false);
    assert.equal(res20k.bytes, 20 * 1024);
    assert.equal(res20k.markdown, tpl20k.trim(), 'Valid <=64 KiB template must NEVER be silently truncated');
    assert.equal(res20k.largeTemplate, true);
    assert.match(res20k.sizeWarning, /超过 16 KiB/);

    // Verify 4-tier priority: custom template timestamp preference is honored (not overridden by default no-timestamp rule)
    const customPrompt = reportInstructions('', { template: res20k });
    assert.match(customPrompt, /指令优先级（严格由高到低）/);
    assert.match(customPrompt, /若用户本次要求或上述自定义模板明确要求展示时间轴、章节时码或关键时间戳，按其偏好输出/);
    assert.match(customPrompt, /标为 window 的估算\/窗口精度须如实给出整个窗口范围/);
    assert.ok(customPrompt.includes(tpl20k.trim()), 'Full 20 KiB custom template must appear intact in prompt');

    // Verify default template still omits dense timestamps by default
    const defaultPrompt = reportInstructions('');
    assert.match(defaultPrompt, /默认呈现偏好（内置默认模板）/);
    assert.match(defaultPrompt, /不展示时间轴表格/);

    // Verify provenance carries full traceability (bytes, sha256, largeTemplate)
    const owner = { workspaceId: randomUUID(), sessionId: 'session-tpl-prov', messageId: randomUUID(), taskId: 'c'.repeat(64), assetId: 'd'.repeat(64), linkIndex: 0 };
    const rec = {
      schema: 'dsh-l0/1', sampleRate: 16000, owner,
      media: { platform: 'local', id: 'v', version: '1', samples: 16000, sha256: 'e'.repeat(64) },
      source: { kind: 'asr', version: 'stage2-l0/1', sha256: 'f'.repeat(64) },
      entries: [{ id: 1, from: 0, to: 16000, status: 'speech', text: '测试内容', ref: 'r1', textSha256: sha256('测试内容') }],
      chapters: [], coverage: 'complete',
    };
    const ev = await prepareReportEvidence({
      task: { id: owner.taskId, logicalAssetId: owner.assetId, linkIndex: 0 },
      intent: { inlineReport: true, visualMode: 'off', question: '' },
      manifest: { ...rec, revision: sha256(JSON.stringify(rec)) },
      agent: { id: owner.sessionId },
      authorize: async () => true,
      reportTemplate: res20k,
    });
    assert.equal(ev.provenance.reportTemplate.bytes, 20 * 1024);
    assert.equal(ev.provenance.reportTemplate.largeTemplate, true);
    assert.equal(ev.provenance.reportTemplate.sha256, res20k.sha256);

    // 2. Exact 64 KiB (65536 bytes) -> accepted in full!
    const tpl64k = 'B'.repeat(65536);
    writeFileSync(join(tplDir, 'custom.md'), tpl64k, 'utf8');
    const res64k = resolveReportTemplate(dir);
    assert.equal(res64k.source, 'custom');
    assert.equal(res64k.bytes, 65536);
    assert.equal(res64k.markdown.length, 65536);
    assert.equal(res64k.largeTemplate, true);

    // 3. 64 KiB + 1 byte (65537 bytes) -> rejected and falls back cleanly
    writeFileSync(join(tplDir, 'custom.md'), 'C'.repeat(65537), 'utf8');
    const resOver = resolveReportTemplate(dir);
    assert.equal(resOver.source, 'default');
    assert.equal(resOver.fallback, true);
    assert.equal(resOver.reason, 'too-large');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Native install_bundle Self-Contained Scripts (No Repo Clone Required!)
// ============================================================================

test('self-contained plugin/scripts/recover-task.ps1 & open-settings.ps1 work standalone in a native bundle install under Windows PowerShell 5.1', async t => {
  const dir = makeTempDir('zhiyin-hf1-bundle-');
  try {
    // Simulate a pure DSH native install_bundle layout (ONLY plugin/ copied, NO repo root scripts/!)
    const dshHome = join(dir, 'isolated-dsh-home');
    const profileDir = join(dshHome, 'profiles', 'desktop');
    const bundleDir = join(profileDir, 'node_modules', 'dsh-video-v2');
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'desktop', dsh: { profile: { bundles: ['dsh-video-v2'] } } }));
    cpSync(join(repoRoot, 'plugin'), bundleDir, { recursive: true });

    // Seed an unsettled Cloud job inside this isolated DSH_HOME
    const dataRoot = join(dshHome, 'video-v2');
    const { jobId } = setupUnsettledFixture(dataRoot);

    const recoverPs1 = join(bundleDir, 'scripts', 'recover-task.ps1');
    const settingsPs1 = join(bundleDir, 'scripts', 'open-settings.ps1');
    assert.equal(existsSync(recoverPs1), true, 'recover-task.ps1 must ship inside plugin/scripts/');
    assert.equal(existsSync(settingsPs1), true, 'open-settings.ps1 must ship inside plugin/scripts/');

    // Run under Windows PowerShell 5.1 WITHOUT passing -DshHome (tests bundle-ancestor auto-discovery!)
    const { stdout: statusOut } = await runExec('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', recoverPs1, '-Status',
    ], { timeout: 20000, env: { ...process.env, DSH_HOME: '' } });
    assert.match(statusOut, /READ-ONLY/);
    assert.match(statusOut, /\[USER AUTHORIZATION REQUIRED\]/);
    assert.match(statusOut, /bundle-ancestor/);
    assert.ok(statusOut.includes(jobId));

    const { stdout: jsonOut } = await runExec('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', recoverPs1, '-Status', '-Json',
    ], { timeout: 20000, env: { ...process.env, DSH_HOME: '' } });
    assert.equal(jsonOut.charCodeAt(0) === 0xFEFF, false, 'JSON output must not contain UTF-8 BOM');
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.fenceActive, true);
    assert.equal(parsed.pendingAttempts.length, 1);
    assert.equal(parsed.pendingAttempts[0].jobId, jobId);

    // Verify -Json error paths return strictly parseable UTF-8 JSON with non-zero exit code & empty stderr
    const runRawPs = args => spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', recoverPs1, ...args,
    ], { encoding: null, env: { ...process.env, DSH_HOME: '' } });
    for (const [args, expectCode] of [
      [['-DshHome', join(dir, 'missing-home'), '-Status', '-Json'], 'invalid-dsh-home'],
      [['-Reconcile', '-Disposition', 'unbilled', '-ConfirmReconcile', '-Json'], 'missing-job-id'],
      [['-Reconcile', '-JobId', jobId, '-ConfirmReconcile', '-Json'], 'missing-disposition'],
      [['-Reconcile', '-JobId', jobId, '-Disposition', 'bogus', '-ConfirmReconcile', '-Json'], 'invalid-disposition'],
      [['-Reconcile', '-JobId', jobId, '-Disposition', 'unbilled', '-Json'], 'confirmation-required'],
    ]) {
      const r = runRawPs(args);
      assert.equal(r.status, 1, `Expected exit 1 for ${expectCode}`);
      assert.equal(r.stderr.toString('utf8').trim(), '', `Expected empty stderr for ${expectCode}`);
      const hasBom = r.stdout.length >= 3 && r.stdout[0] === 0xEF && r.stdout[1] === 0xBB && r.stdout[2] === 0xBF;
      assert.equal(hasBom, false, `Expected no UTF-8 BOM for ${expectCode}`);
      const errObj = JSON.parse(r.stdout.toString('utf8'));
      assert.equal(errObj.ok, false);
      assert.equal(errObj.code, expectCode);
    }

    // Reconcile once (exit 0 JSON), then conflicting replay (exit 1 clean JSON)
    const rOk = runRawPs(['-Reconcile', '-JobId', jobId, '-Disposition', 'billed-external', '-Note', 'JSON audit', '-ConfirmReconcile', '-Json']);
    assert.equal(rOk.status, 0);
    assert.equal(rOk.stderr.toString('utf8').trim(), '');
    const okObj = JSON.parse(rOk.stdout.toString('utf8'));
    assert.equal(okObj.ok, true);
    assert.equal(okObj.fenceCleared, true);

    const rConflict = runRawPs(['-Reconcile', '-JobId', jobId, '-Disposition', 'unbilled', '-Note', 'Conflict', '-ConfirmReconcile', '-Json']);
    assert.equal(rConflict.status, 1);
    assert.equal(rConflict.stderr.toString('utf8').trim(), '');
    const conflictObj = JSON.parse(rConflict.stdout.toString('utf8'));
    assert.equal(conflictObj.ok, false);
    assert.equal(conflictObj.code, 'reconciliation-disposition-conflict');

    // Also test self-contained open-settings.ps1 + 20 KiB large-template warning in PowerShell 7 WPF layout check
    const pwsh = discoverPwsh();
    if (!pwsh) { t.skip('pwsh.exe not installed for WPF layout check'); return; }
    const ownerDir = join(dataRoot, 'owner');
    const tplDir = join(ownerDir, 'report-templates');
    mkdirSync(tplDir, { recursive: true });
    writeFileSync(join(ownerDir, 'report-template.json'), JSON.stringify({ version: 1, mode: 'custom' }));
    writeFileSync(join(tplDir, 'custom.md'), '# Large 20 KiB Template\n' + 'X'.repeat(20 * 1024), 'utf8');

    for (const lang of ['zh-CN', 'en']) {
      const { stdout: panelOut } = await runExec('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', settingsPs1,
        '-PwshPath', pwsh, '-Language', lang, '-VerifyLayout',
      ], { timeout: 25000, env: { ...process.env, DSH_HOME: '' } });
      assert.match(panelOut, /panel-layout-ok/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HF1-7: deterministic recovery-reference fallback triggers ONLY when model omits exact command or full task ID', () => {
  const cmd = 'powershell -ExecutionPolicy Bypass -File "C:\\plugin\\scripts\\recover-task.ps1" -DshHome "C:\\dsh-home" -Status';
  const taskId = 'a'.repeat(64);
  // 1. Model included exact command AND full 64-char task ID -> zero redundant fallback notice
  const completeReply = `请运行 \`${cmd}\` 核对账单，完成后发「继续视频任务 ${taskId}」或「改用本地继续视频任务 ${taskId}」。`;
  assert.equal(missingRecoveryReferenceNotice({ assistantText: completeReply, recoverStatusCmd: cmd, taskId, localAsrReady: true }), null);

  // 2. Model summarized command as "运行恢复脚本" -> deterministic fallback appended with exact command, full task ID & auth boundary
  const omittedCmdReply = `请先运行恢复脚本核对账单，再发「继续视频任务 ${taskId}」。`;
  const fb1 = missingRecoveryReferenceNotice({ assistantText: omittedCmdReply, recoverStatusCmd: cmd, taskId, localAsrReady: true });
  assert.ok(fb1, 'Fallback notice must trigger when recoverStatusCmd is omitted');
  assert.ok(fb1.includes(cmd), 'Fallback must include exact PowerShell read-only status command');
  assert.ok(fb1.includes(`继续视频任务 ${taskId}`), 'Fallback must include full 64-char resume command');
  assert.ok(fb1.includes(`改用本地继续视频任务 ${taskId}`), 'Fallback must include full 64-char switch-local command');
  assert.match(fb1, /只读.*Agent.*核销.*亲自确认/s, 'Fallback must preserve read-only vs user-confirmed reconciliation boundary');

  // 3. Model truncated task ID to prefix -> deterministic fallback triggers even if command was present
  const truncatedIdReply = `请运行 ${cmd}，再发「继续视频任务 aaaaaaaa...」。`;
  const fb2 = missingRecoveryReferenceNotice({ assistantText: truncatedIdReply, recoverStatusCmd: cmd, taskId, localAsrReady: false });
  assert.ok(fb2, 'Fallback notice must trigger when full 64-char taskId is omitted');
  assert.ok(fb2.includes(taskId));
  assert.ok(!fb2.includes('改用本地继续视频任务'), 'Must not suggest local ASR when localAsrReady=false');
});

test('HF1-8: plugin turn/end loop deterministically appends recovery notice ONLY when model omits command or full task ID', async () => {
  const fx = await createHostFixture({ localReady: true });
  let host;
  try {
    host = await fx.boot();
    const { taskId } = fx.seedPausedCloudTask(fx.sessionA, host.ctx);
    const recoverScript = join(repoRoot, 'plugin', 'scripts', 'recover-task.ps1');
    const expectedCmd = `powershell -ExecutionPolicy Bypass -File "${recoverScript}" -DshHome "${fx.homeDir}" -Status`;
    const sess = host.ctx.sessions.get(fx.sessionA);

    // 1. Model omits command and truncates ID -> plugin deterministically appends notice with exact command & full task ID
    await host.sendInRealLoopOrder(fx.sessionA, `继续视频任务 ${taskId}`, {
      assistantReplyText: `任务 ${taskId.slice(0, 8)}... 处于保护状态，请先运行恢复脚本核对账单。`,
    });
    const noticesAfterOmit = sess.snapshotEvents(0).filter(e => e.type === 'user/message' && e.data?.source?.kind === 'dsh-video-v2-failure');
    assert.equal(noticesAfterOmit.length, 1, 'Expected 1 deterministic fallback notice when model omitted command');
    const noticeText = noticesAfterOmit[0].data.content[0].text;
    assert.ok(noticeText.includes(expectedCmd), 'Appended notice must contain exact read-only status command');
    assert.ok(noticeText.includes(`继续视频任务 ${taskId}`), 'Appended notice must contain full 64-char resume command');
    assert.ok(noticeText.includes(`改用本地继续视频任务 ${taskId}`), 'Appended notice must contain full 64-char switch-local command');
    assert.match(noticeText, /只读.*Agent.*核销.*亲自确认/s);

    // 2. Model includes exact command AND full 64-char task ID -> ZERO extra fallback notice appended
    await host.sendInRealLoopOrder(fx.sessionA, `继续视频任务 ${taskId}`, {
      assistantReplyText: `请运行 \`${expectedCmd}\` 核对账单，完成后发「继续视频任务 ${taskId}」或「改用本地继续视频任务 ${taskId}」。`,
    });
    const noticesAfterComplete = sess.snapshotEvents(0).filter(e => e.type === 'user/message' && e.data?.source?.kind === 'dsh-video-v2-failure');
    assert.equal(noticesAfterComplete.length, 1, 'Must NOT append duplicate notice when model already included verbatim command & full ID');
  } finally {
    await host?.dispose();
    host?.restoreEnv();
    fx.cleanup();
  }
});
