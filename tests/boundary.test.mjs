import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installVideoBoundary } from '../plugin/host/boundary.mjs';

test('video protection preserves ordinary engineering and restricts scoped data at native entry points', async () => {
  const paths = join(import.meta.dirname, 'boundary-no-secret-fixture');
  const dataRoot = join(paths, 'video-data');
  const settingsRoot = join(paths, 'video-settings');
  const pluginRoot = join(paths, 'plugin');
  const dshHome = join(paths, 'dsh');
  const project = join(paths, 'research');
  const makeSession = (depth = 0, parentSession) => ({
    id: 'session-' + randomUUID(), header: { delegationDepth: depth, cwd: project, parentSession },
  });
  const original = makeSession();
  delete original.header.delegationDepth;
  const other = makeSession();
  const child = makeSession(1, original.id);
  const agentMap = new Map([original, other, child].map(session => [session.id, { session }]));
  const workspace = { id: randomUUID(), path: project };
  const memberships = new Map([[original.id, { space: workspace }], [other.id, { space: workspace }]]);
  const authority = {
    membership: id => memberships.get(id),
    identify: session => (session.header.delegationDepth ?? 0) === 0 && memberships.has(session.id) &&
      { workspaceId: workspace.id, canonicalPath: project },
  };
  const calls = new Map();
  const fs = {
    resolve(path, opts) { return { targetKey: resolve(opts.cwd, path) }; },
    readText(target) { return target.targetKey; },
    editText(target) { return target.targetKey; },
  };
  const attachments = {
    async readImage(ref) { return ref.attachmentId; },
    async readImageRequest(ref) { return this.readImage(ref); },
    imageHostPath(ref) { return ref.attachmentId; },
  };
  const controller = {
    ctx: { invocation: { peer: { principal: { kind: 'owner' } } } },
    async attachment(request) { return attachments.readImage(request.attachment); },
  };
  let checkpoint;
  let terminals = {
    async spawn(_, request) { return { sessionId: 'pty-1', path: request.cwd }; },
    startSend(_, id, request) { return { done: Promise.resolve(request.text), id }; },
  };
  if (process.env.DSH_VIDEO_BOUNDARY_NATIVE_MODULES) {
    const scopedModule = name => pathToFileURL(join(process.env.DSH_VIDEO_BOUNDARY_NATIVE_MODULES, name, 'lib', 'index.js')).href;
    const [{ Context }, { TerminalSessionService }] = await Promise.all([
      import(scopedModule('cordis')), import(scopedModule('dsh-terminal')),
    ]);
    const runtime = new Context();
    runtime.provide('agents', agentMap);
    for (const [id, agent] of agentMap) Object.assign(agent, { id, ctx: runtime });
    terminals = new TerminalSessionService(runtime);
    terminals.registerBackend({
      type: 'test-terminal',
      async spawn(request) {
        checkpoint = request.cwd;
        return {
          status: () => ({ kind: 'running' }),
          startSend: input => ({ done: Promise.resolve(input.text) }),
          close: async () => {},
        };
      },
    });
  }
  const sessionQuery = {
    async searchSessions() {
      return { items: [original, other, child].map(session => ({ header: { id: session.id, ...session.header } })), cursor: undefined };
    },
    async readEvent(request) {
      const session = agentMap.get(request.sessionId).session;
      return { session: { id: session.id, ...session.header }, event: { text: 'fixture output' } };
    },
  };
  let availableTerminals;
  const ctx = {
    get(name) { return name === 'sessionController' ? controller : name === 'terminals' ? availableTerminals : undefined; },
    on(event, callback) {
      const listeners = calls.get(event);
      if (!listeners) calls.set(event, callback);
      return () => { if (calls.get(event) === callback) calls.delete(event); };
    },
    tools: { guard(callback) { calls.set('guard', callback); return () => calls.delete('guard'); } },
    agents: agentMap, fs, attachments, terminals, sessionQuery,
    shell: { async execute(spec) { return spec.command; } },
    llm: {
      async *streamWithRegistration(request) {
        for (const message of request.messages) {
          for (const item of message.content) {
            yield item.type === 'image' ? await attachments.readImageRequest(item.attachment) : item.text;
          }
        }
      },
    },
  };
  const db = new DatabaseSync(':memory:');
  const oldRead = attachments.readImageRequest;
  const boundary = installVideoBoundary(ctx, { db, authority, dataRoot, settingsRoot, pluginRoot, dshHome });
  const spawnBeforeRegistration = terminals.spawn;
  availableTerminals = terminals;
  calls.get('internal/service')('terminals');
  assert.notEqual(terminals.spawn, spawnBeforeRegistration);
  const tool = async (session, name, args, run) => {
    const exec = { name, arguments: args, agent: agentMap.get(session.id) };
    return calls.get('tools/execute')(exec, run);
  };
  const invokeRead = async (file, method = 'readText') => fs[method](await fs.resolve(file, { cwd: project }));
  const render = async (session, message) => {
    const result = [];
    for await (const block of ctx.llm.streamWithRegistration({ sessionId: session.id, messages: [message] })) result.push(block);
    return result;
  };
  const report = join(dataRoot, 'report.md');
  const task = '0'.repeat(64);
  const job = randomUUID();
  db.prepare('INSERT INTO video_turn VALUES(?,?,?,?,?,?,?)').run(task, 'publish', original.id, job, 0, '{}', report);

  try {
    assert.equal(await tool(other, 'read', {}, () => invokeRead('experiment.md')), join(project, 'experiment.md'));
    assert.equal(await tool(other, 'edit', {}, () => invokeRead('experiment.md', 'editText')), join(project, 'experiment.md'));
    assert.equal(await tool(other, 'pwsh', { command: 'Get-Content experiment.md' },
      () => ctx.shell.execute({ command: 'Get-Content experiment.md', workdir: project })), 'Get-Content experiment.md');
    const terminal = await tool(other, 'terminal_open', { cwd: project },
      () => terminals.spawn(agentMap.get(other.id), { cwd: project, type: 'test-terminal' }));
    assert.equal(terminal.path ?? checkpoint, project);
    const ptySend = text => tool(other, 'terminal_send', { text, sessionId: terminal.sessionId },
      () => terminals.startSend(agentMap.get(other.id), terminal.sessionId, { text, submit: true }).done);
    assert.equal(await ptySend('Get-Content experiment.md'), 'Get-Content experiment.md');
    await assert.rejects(ptySend('Set-Location -LiteralPath "' + settingsRoot + '"'), /protected video data/);
    assert.equal(await ptySend('Get-Location'), 'Get-Location');
    assert.equal(await tool(original, 'present', {}, () => invokeRead(report)), report);
    await assert.rejects(tool(other, 'read', {}, () => invokeRead(report)), /protected video data/);
    await assert.rejects(tool(original, 'edit', {}, () => invokeRead(report, 'editText')), /protected video data/);
    await assert.rejects(tool(other, 'read', {}, () => invokeRead(join(settingsRoot, 'site-cookies', 'youtube.cookies.txt'))), /protected video data/);
    await assert.rejects(tool(other, 'read', {}, () => invokeRead(join(dshHome, '.credentials.yaml'))), /protected video data/);
    await assert.rejects(tool(other, 'write', {}, () => invokeRead(join(pluginRoot, 'settings', 'open-panel.ps1'))), /protected video data/);
    await assert.rejects(tool(other, 'grep', { path: paths }, () => assert.fail()), /protected video data/);
    await assert.rejects(tool(other, 'pwsh', { command: 'Get-Content "' + join(settingsRoot, 'bailian', 'bailian.dpapi') + '"' },
      () => assert.fail()), /protected video data/);

    const image = { attachmentId: 'sha256:' + '1'.repeat(64) };
    const ordinary = { attachmentId: 'sha256:' + '2'.repeat(64) };
    const imageMessage = attachment => ({ id: randomUUID(), content: [{ type: 'image', attachment }] });
    boundary.recordImage(original.id, task, image);
    assert.deepEqual(await render(original, imageMessage(image)), [image.attachmentId]);
    await assert.rejects(render(other, imageMessage(image)), /protected video data/);
    await assert.rejects(render(child, imageMessage(image)), /protected video data/);
    assert.deepEqual(await render(other, imageMessage(ordinary)), [ordinary.attachmentId]);
    await assert.rejects(attachments.readImageRequest(image), /protected video data/);
    assert.equal(attachments.imageHostPath(image), undefined);
    assert.equal(attachments.imageHostPath(ordinary), ordinary.attachmentId);
    assert.equal(await controller.attachment({ sessionId: original.id, attachment: image }), image.attachmentId);
    memberships.delete(original.id);
    await assert.rejects(controller.attachment({ sessionId: original.id, attachment: image }), /protected video data/);
    await assert.rejects(render(original, imageMessage(image)), /protected video data/);
    memberships.set(original.id, { space: workspace });
    await assert.rejects(controller.attachment({ sessionId: other.id, attachment: image }), /protected video data/);
    controller.ctx.invocation.peer.principal.kind = 'companion';
    await assert.rejects(controller.attachment({ sessionId: original.id, attachment: image }), /protected video data/);

    const assistant = randomUUID();
    calls.get('session/event')(original, { type: 'step/start', data: { turn: 1 } });
    calls.get('session/event')(original, { type: 'user/message', data: { id: job } });
    calls.get('session/event')(original, { type: 'assistant/message', data: { turn: 1, message: { id: assistant } } });
    calls.get('session/event')(original, { type: 'turn/end', data: { turn: 1 } });
    await assert.rejects(render(child, { id: assistant, content: [{ type: 'text', text: 'fixture video report' }] }), /protected video data/);
    assert.deepEqual(await render(original, { id: assistant, content: [{ type: 'text', text: 'fixture video report' }] }),
      ['fixture video report']);
    await assert.rejects(tool(other, 'session_event_read', { session_id: original.id }, () => assert.fail()), /protected video data/);
    await assert.rejects(tool(child, 'session_event_read', {}, () => sessionQuery.readEvent({ sessionId: child.id })), /protected video data/);
    const matches = await tool(other, 'session_search', {}, () => sessionQuery.searchSessions());
    assert.deepEqual(matches.items.map(item => item.header.id), [other.id]);
  } finally {
    await terminals.disposeAll?.();
    boundary.close();
    db.close();
  }
  assert.equal(attachments.readImageRequest, oldRead);
  assert.equal(calls.size, 0);
});
