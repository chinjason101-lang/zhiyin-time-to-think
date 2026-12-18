import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installTurns } from '../plugin/host/turns.mjs';

const chosen = { provider: 'fixture-provider', model: 'fixture-model', reasoningEffort: 'medium' };
const signal = new AbortController().signal;
const message = (role, kind, text) => ({ id: randomUUID(), role, source: { kind }, content: [{ type: 'text', text }] });
const timeContext = () => ({
  ...message('user', 'time-context', 'Native current time'),
  source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time', text: 'Fixture clock' }] },
});
const artifact = join(import.meta.dirname, 'turns-fixture', 'report.md');

function harness(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const events = [], projected = [], pending = [], handlers = new Map();
  const session = {
    id: 'session-' + randomUUID(), inheritedEventCount: 0,
    get seq() { return events.length; },
    snapshotEvents: (from = 0) => events.slice(from),
  };
  const agent = {
    id: session.id, session,
    get status() { return pending.length ? 'running' : 'idle'; },
    inbox: { hasPending: false },
    model: { current: () => chosen },
    followup(job) { pending.push(job); },
  };
  const add = (name, fn) => {
    const entries = handlers.get(name) ?? new Set();
    handlers.set(name, entries);
    entries.add(fn);
    return () => entries.delete(fn);
  };
  const fire = (name, ...args) => { for (const fn of handlers.get(name) ?? []) fn(...args); };
  const append = (type, data) => {
    const event = { type, data, seq: session.seq };
    events.push(event);
    fire('session/event', session, event);
    return event;
  };
  session.append = append;
  const ctx = {
    agents: new Map([[agent.id, agent]]),
    sessions: { async flush() { return true; } },
    on: add,
    tools: {
      guard: callback => add('tools/guard', callback),
      async resolve({ agent }) {
        let disposed = false;
        return {
          view: scope => disposed || agent !== scope ? new Map() : new Map([
            ['present', { name: 'present' }], ['read', { name: 'read' }], ['video_report', { name: 'video_report' }],
          ]),
          dispose() { disposed = true; },
        };
      },
    },
    llm: {
      streamWithRegistration(request, prepared) {
        projected.push({ request, prepared });
      },
    },
  };
  const ready = () => installTurns(ctx, db, () => true);
  const dispatch = async (job, turn, extra = []) => {
    append('turn/start', { turn });
    for (const item of [...extra, job]) fire('agent/inbox/claimed', { agent, turn, message: item });
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: chosen, signal });
    for (const hook of handlers.get('agent/pre-step') ?? []) {
      await hook({ agent, turn, step: 1, signal, messages: [...extra, job] }, () => ({ kind: 'enter' }));
    }
    append('step/start', { turn, step: 1 });
    for (const item of [...extra, job]) append('user/message', item);
    return toolSet;
  };
  const project = (messages, tools = [], overrides = {}) =>
    ctx.llm.streamWithRegistration({ sessionId: agent.id, ...chosen, messages, tools, toolHistory: { tools: [], updates: [] }, ...overrides },
      'prepared-fixture');
  const guard = (name, args) => {
    if (ctx.tools.checkGuards) return ctx.tools.checkGuards({ agent, name, arguments: args })?.reason;
    for (const fn of handlers.get('tools/guard') ?? []) {
      const result = fn({ agent, name, arguments: args });
      if (result !== undefined) return result;
    }
  };
  const run = (turns, purpose, overrides = {}) => turns.run({
    agent, purpose, task: 'fixture-task', content: [{ type: 'text', text: 'Authorized task material' }],
    ...(purpose === 'publish' && { path: artifact }), signal, live: () => true, chosen, ...overrides,
  });
  return { ctx, db, agent, ready, dispatch, guard, project, pending, projected, append, fire, run };
}

async function useNativePresent(h) {
  const root = process.env.DSH_VIDEO_BOUNDARY_NATIVE_MODULES;
  if (!root) return;
  const load = name => import(pathToFileURL(join(root, name, 'lib', 'index.js')).href);
  const [{ Context }, { ToolsService, defineTool }, { apply }] = await Promise.all([
    load('cordis'), load('dsh-tools'), load('dsh-tool-present'),
  ]);
  const runtime = new Context();
  runtime.provide('systemPrompt', { tools() {} });
  const tools = new ToolsService(runtime);
  tools.register(defineTool({
    name: 'read', description: 'Fixture work', parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, execute: () => '',
  }));
  apply({
    tools, on: h.ctx.on, agents: { turnBoundaryOf: () => ({ openTurnStartSeq: 0, lastTurn: 1 }) },
    workingDirectory: { ensure: async () => import.meta.dirname },
    fs: {
      async lstat() { return { type: 'file' }; },
      async resolve(path) { return { path }; },
      async stat() { return { type: 'file' }; },
      processPath(target) { return target.path; },
    },
  }, { maxFiles: 8 });
  h.ctx.tools = runtime.get('tools');
  return async definition => {
    const exec = { agent: h.agent, name: 'present', callId: 'fixture-call', signal };
    const result = await definition.execute({ files: [{ path: artifact }] }, exec);
    assert.deepEqual(result.files, [{ path: artifact }]);
    h.fire('tools/result', exec, { isError: false });
    return h.agent.session.snapshotEvents().at(-1);
  };
}

test('dedicated analysis projects only job material and leaves ordinary discussion in ordinary requests', async t => {
  const h = harness(t);
  const turns = h.ready();
  t.after(() => turns.close());
  const privateContext = message('system', 'system', 'Ordinary workspace context');
  const priorResearch = message('user', 'user', 'Ordinary research question');
  const operation = h.run(turns, 'analysis');
  const job = h.pending.shift();
  const set = await h.dispatch(job, 1);
  assert.deepEqual([...set.view(h.agent)], []);
  assert.match(h.guard('read', { file_path: artifact }), /scope denied/);
  const runtime = message('user', 'runtime-context', 'Native workspace runtime context');
  const time = timeContext();
  h.append('user/message', runtime);
  h.append('user/message', time);
  h.project([privateContext, priorResearch, job, runtime, time]);
  assert.deepEqual(h.projected[0].request.messages, [job]);
  assert.equal(h.projected[0].request.toolHistory, undefined);
  assert.equal(h.projected[0].prepared, 'prepared-fixture');
  assert.throws(() => h.project([job, runtime], [], { model: 'different-model' }), /no longer authorized/);
  assert.throws(() => h.project([job, runtime], [{ name: 'read' }]), /Unexpected tool/);
  const analysis = message('assistant', 'assistant', 'Fixture summary');
  h.append('assistant/message', { turn: 1, step: 1, message: analysis });
  h.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  assert.equal((await operation).text, 'Fixture summary');
  set.dispose();

  const discussion = message('user', 'user', 'A new owner question');
  const ordinaryTool = message('tool', 'tool', 'Previous research tool output');
  h.project([privateContext, priorResearch, ordinaryTool, job, runtime, time, analysis, discussion], [{ name: 'read' }]);
  assert.deepEqual(h.projected.at(-1).request.messages, [privateContext, priorResearch, ordinaryTool, discussion]);
  assert.deepEqual(h.projected.at(-1).request.toolHistory, { tools: [], updates: [] });
  assert.equal(h.guard('read', { file_path: artifact }), undefined);
});

test('native present produces a unique persistent receipt and is not dispatched again after reload', async t => {
  const h = harness(t);
  const nativePresent = await useNativePresent(h);
  const turns = h.ready();
  const operation = h.run(turns, 'publish');
  const joinOperation = h.run(turns, 'publish');
  assert.equal(h.pending.length, 1);
  const job = h.pending.shift();
  const set = await h.dispatch(job, 1);
  assert.deepEqual([...set.view(h.agent).keys()], ['present']);
  assert.equal(set.view({}).size, 0);
  assert.match(h.guard('present', { files: [{ path: join(artifact, 'wrong') }] }), /scope denied/);
  assert.match(h.guard('present', { files: [{ path: artifact }, { path: artifact }] }), /scope denied/);
  assert.equal(h.guard('present', { files: [{ path: artifact }] }), undefined);
  assert.match(h.guard('present', { files: [{ path: artifact }] }), /scope denied/);
  const runtime = message('user', 'runtime-context', 'Native runtime context');
  h.append('user/message', runtime);
  h.project([job, runtime], [...set.view(h.agent).values()]);
  assert.deepEqual(h.projected[0].request.messages, [job]);
  const native = nativePresent ? await nativePresent(set.view(h.agent).get('present'))
    : h.append('deliverables/presented', { turn: 1, callId: 'fixture-call', files: [{ path: artifact }] });
  h.append('turn/end', { turn: 1, reason: { kind: 'error' } });
  const receipt = { seq: native.seq, turn: 1, callId: 'fixture-call' };
  assert.deepEqual(await operation, receipt);
  assert.deepEqual(await joinOperation, receipt);
  set.dispose();
  turns.close();
  assert.equal(Object.getOwnPropertyDescriptor(h.ctx.tools, 'resolve')?.value instanceof Function, !nativePresent);

  const restarted = h.ready();
  t.after(() => restarted.close());
  assert.deepEqual(await h.run(restarted, 'publish'), receipt);
  assert.equal(h.pending.length, 0);
  const row = h.db.prepare('SELECT * FROM video_turn').get();
  assert.equal(restarted.proof({ id: 'other-chat', session: h.agent.session }, row), undefined);
  await assert.rejects(h.run(restarted, 'publish', { path: join(artifact, 'unrelated') }), /different original delivery/);
});

test('interleaved owner input stays out of the dedicated request and remains available afterward', async t => {
  const h = harness(t);
  const turns = h.ready();
  t.after(() => turns.close());
  const operation = h.run(turns, 'publish');
  const job = h.pending.shift();
  const owner = message('user', 'user', 'Steer the ordinary research work');
  const set = await h.dispatch(job, 1, [owner]);
  assert.throws(() => h.project([owner, job]), /no longer authorized/);
  assert.match(h.guard('present', { files: [{ path: artifact }] }), /scope denied/);
  h.append('turn/end', { turn: 1, reason: { kind: 'error' } });
  assert.equal(await operation, undefined);
  set.dispose();
  h.project([owner, job]);
  assert.deepEqual(h.projected.at(-1).request.messages, [owner]);
  assert.equal(await h.run(turns, 'publish'), undefined);
  assert.equal(h.pending.length, 0);
});

async function recordLegacyTimeRejection(h, turns, { extra, omitEnqueue = false, code = 'UNKNOWN',
  error = 'Interleaved input requires an independent turn' } = {}) {
  const operation = h.run(turns, 'analysis');
  const job = h.pending.shift();
  if (!omitEnqueue) h.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [job] });
  h.append('turn/start', { turn: 9 });
  h.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
  h.fire('agent/inbox/claimed', { agent: h.agent, message: job, turn: 9 });
  h.append('step/start', { turn: 9, step: 1 });
  h.append('system/message', { turn: 9, step: 1, message: message('system', 'system-prompt', 'Workspace defaults') });
  h.append('user/message', job);
  h.append('user/message', message('user', 'runtime-context', 'Native runtime context'));
  h.append('user/message', timeContext());
  if (extra) h.append(extra.type, extra.data);
  h.append('request/header', { reason: 'resume' });
  h.append('developer/message', { turn: 9, step: 1, message: message('developer', 'tool-registry', 'Native tool registry') });
  h.append('step/end', { turn: 9, step: 1 });
  h.append('turn/end', { turn: 9, reason: { kind: 'error', error: { code, message: error } } });
  assert.equal(await operation, undefined);
  return job;
}

test('the original pre-provider rejection can open one fresh analysis intent and preserves the original row', async t => {
  const h = harness(t);
  const initial = h.ready();
  const originalJob = await recordLegacyTimeRejection(h, initial);
  const original = h.db.prepare("SELECT * FROM video_turn WHERE purpose='analysis'").get();
  initial.close();
  const recovered = h.ready();
  t.after(() => recovered.close());
  assert.equal(await recovered.canRetryAnalysis(h.agent, 'fixture-task'), true);
  await assert.rejects(h.run(recovered, 'analysis', { content: [{ type: 'text', text: 'Different material' }] }),
    /Retry differs from the original authorized analysis material/);
  const operation = h.run(recovered, 'analysis');
  const concurrent = h.run(recovered, 'analysis');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.pending.length, 1);
  assert.equal(await recovered.canRetryAnalysis(h.agent, 'fixture-task'), false);
  const retryJob = h.pending.shift();
  assert.notEqual(retryJob.id, originalJob.id);
  assert.deepEqual(retryJob.content, originalJob.content);
  assert.deepEqual(h.db.prepare("SELECT * FROM video_turn WHERE purpose='analysis'").get(), original);
  assert.equal(h.db.prepare("SELECT id FROM video_turn WHERE purpose='analysis-retry'").get().id, retryJob.id);
  const set = await h.dispatch(retryJob, 10);
  const time = timeContext();
  h.append('user/message', time);
  h.project([originalJob, retryJob, time]);
  assert.deepEqual(h.projected.at(-1).request.messages, [retryJob]);
  h.append('assistant/message', { turn: 10, step: 1, message: message('assistant', 'assistant', 'Recovered analysis') });
  h.append('step/end', { turn: 10, step: 1 });
  h.append('turn/end', { turn: 10, reason: { kind: 'completed' } });
  assert.equal((await operation).text, 'Recovered analysis');
  assert.equal((await concurrent).text, 'Recovered analysis');
  set.dispose();
  assert.equal((await h.run(recovered, 'analysis')).text, 'Recovered analysis');
  assert.equal(h.pending.length, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM video_turn').get().n, 2);
});

test('human input, ambiguous errors, attempts, tools and missing native admission block analysis replay', async t => {
  const scenarios = [
    ['owner input', { extra: { type: 'user/message', data: message('user', 'user', 'Owner interruption') } }],
    ['unknown context', { extra: { type: 'user/message', data: message('user', 'extension', 'Unverified context') } }],
    ['provider attempt', { extra: { type: 'assistant/attempt', data: { turn: 9 } } }],
    ['assistant output', { extra: { type: 'assistant/message', data: { turn: 9,
      message: message('assistant', 'assistant', 'Provider output') } } }],
    ['tool dispatch', { extra: { type: 'tool/call', data: { turn: 9 } } }],
    ['presentation', { extra: { type: 'deliverables/presented', data: { turn: 9 } } }],
    ['inexact guard error', { error: 'Interleaved input requires an independent turn after provider negotiation' }],
    ['different error code', { code: 'ABORTED' }],
    ['missing durable native insertion', { omitEnqueue: true }],
  ];
  for (const [label, options] of scenarios) {
    await t.test(label, async sub => {
      const h = harness(sub);
      const turns = h.ready();
      sub.after(() => turns.close());
      await recordLegacyTimeRejection(h, turns, options);
      assert.equal(await turns.canRetryAnalysis(h.agent, 'fixture-task'), false);
      assert.equal(await h.run(turns, 'analysis'), undefined);
      assert.equal(h.pending.length, 0);
      assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM video_turn').get().n, 1);
    });
  }
});
