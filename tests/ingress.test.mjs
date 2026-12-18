import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as tick } from 'node:timers/promises';
import { test } from 'node:test';
import { attachIngress } from '../plugin/host/ingress.mjs';
import { sha256 } from '../plugin/host/util.mjs';

const content = [{ type: 'text', text: '请使用本地 ASR 处理这份已授权视频。' }];
const digest = value => sha256(JSON.stringify(value));
const remoteRequest = 'aa.0123456789abcdef.' + 'Ab_9-z'.repeat(9);

function nativeSession(workspaceId, fields = {}) {
  const events = [];
  return {
    events, scope: { kind: 'ordinary', workspaceId, canonicalPath: 'D:\\synthetic-scope\\' + workspaceId,
      approvalId: 'test-approval-' + workspaceId, ...fields },
    id: 'session-' + randomUUID(),
    inheritedEventCount: 0,
    get seq() { return events.length; },
    snapshotEvents(firstSeq) { return events.filter(event => event.seq >= firstSeq); },
    logUser(requestId, value, { splice = true, principal = 'owner' } = {}) {
      const message = { id: randomUUID(), source: { kind: 'user', rpcId: requestId, ...(principal && { principal: { kind: principal } }) }, content: value };
      if (splice) events.push({ seq: this.seq, type: 'agent/inbox/spliced', data: { inserted: [message] } });
      const event = { seq: this.seq, type: 'user/message', data: message };
      events.push(event);
      return event;
    },
  };
}

function attach(db, ...sessions) {
  const active = new Set();
  const registered = new Map(sessions.map(session => [session.id, session]));
  const accepted = [];
  const failures = [];
  const controller = {
    ctx: { invocation: { peer: { principal: { kind: 'owner' } } } },
    nativeCalls: 0,
    async prompt({ sessionId, requestId, content }) {
      this.nativeCalls++;
      const session = registered.get(sessionId);
      const event = session.logUser(requestId, content);
      for (const listener of active) listener(session, event);
      return { accepted: true };
    },
  };
  const original = controller.prompt;
  const host = {
    get: () => controller,
    sessions: { get: id => registered.get(id), flush: async () => true },
    on(type, listener) {
      assert.equal(type, 'session/event');
      active.add(listener);
      return () => active.delete(listener);
    },
  };
  const authority = {
    membership(id) {
      const session = registered.get(id);
      return session && { space: { id: session.scope.workspaceId }, policy: session.scope, approvalId: session.scope.approvalId };
    },
    async identify(session) { return { ...session.scope, sessionId: session.id }; },
  };
  const ingress = attachIngress(host, {
    db, authority, parse: value => ({ digest: digest(value) }),
    accept: async item => accepted.push(item), onActivity() {}, onError: error => failures.push(error),
  });
  return { ingress, controller, original, accepted, failures };
}

async function settle() {
  await tick();
  await tick();
}

function prepare(db, session, requestId, { state = 'prepared', firstSeq = 0, payload = content } = {}) {
  db.prepare('INSERT INTO ingress(session,request,workspace,firstSeq,digest,state) VALUES(?,?,?,?,?,?)')
    .run(session.id, requestId, session.scope.workspaceId, firstSeq, digest(payload), state);
}

test('normal restart admits a stranded prepared intent once when its original user message is durable', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'ingress-contract-'));
  const file = join(folder, 'ingress.sqlite');
  try {
    const session = nativeSession(randomUUID());
    const requestIds = [randomUUID(), remoteRequest];
    let db = new DatabaseSync(file);
    const first = attach(db, session);
    const events = requestIds.map(requestId => {
      prepare(db, session, requestId, { firstSeq: session.seq });
      return session.logUser(requestId, content, { principal: null });
    });
    await first.ingress.close();
    assert.equal(first.controller.prompt, first.original);
    assert.equal(first.accepted.length, 0);
    db.close();

    db = new DatabaseSync(file);
    const recovered = attach(db, session);
    try {
      // Session restore and a normal turn/end can schedule the same pending row.
      recovered.ingress.recover(session);
      recovered.ingress.recover(session);
      await settle();
      assert.deepEqual(recovered.failures, []);
      assert.equal(recovered.accepted.length, requestIds.length);
      const byRequest = new Map(recovered.accepted.map(item => [item.requestId, item.event.data.id]));
      assert.deepEqual(requestIds.map(requestId => byRequest.get(requestId)), events.map(event => event.data.id));
      assert.ok(recovered.accepted.every(item => item.scope.workspaceId === session.scope.workspaceId));
      assert.equal(db.prepare("SELECT count(*) AS n FROM ingress WHERE state='admitted'").get().n, 2);
    } finally {
      await recovered.ingress.close();
      db.close();
    }
  } finally {
    await unlink(file);
    await rmdir(folder);
  }
});

test('pending accepted/prepared rows need the original persisted owner message and splice after the watermark', async () => {
  const db = new DatabaseSync(':memory:');
  const session = nativeSession(randomUUID());
  const run = attach(db, session);
  try {
    const missing = randomUUID();
    prepare(db, session, missing);
    const wrongPayload = randomUUID();
    prepare(db, session, wrongPayload, { state: 'accepted' });
    session.logUser(wrongPayload, [{ type: 'text', text: '不同消息' }]);
    const wrongPrincipal = randomUUID();
    prepare(db, session, wrongPrincipal, { state: 'accepted' });
    session.logUser(wrongPrincipal, content, { principal: 'model' });
    const noSplice = randomUUID();
    prepare(db, session, noSplice, { state: 'accepted' });
    session.logUser(noSplice, content, { splice: false });
    const beforeWatermark = randomUUID();
    session.logUser(beforeWatermark, content);
    prepare(db, session, beforeWatermark, { firstSeq: session.seq });
    const ambiguous = randomUUID();
    prepare(db, session, ambiguous);
    session.logUser(ambiguous, content);
    session.logUser(ambiguous, content);
    const invalidRemote = remoteRequest + '=';
    prepare(db, session, invalidRemote);
    session.logUser(invalidRemote, content);

    run.ingress.recover(session);
    await settle();
    assert.deepEqual(run.failures, []);
    assert.deepEqual(run.accepted, []);
    assert.equal(db.prepare("SELECT count(*) AS n FROM ingress WHERE state='admitted'").get().n, 0);
  } finally {
    await run.ingress.close();
    db.close();
  }
});

test('Remote owner prompt admits the unchanged request for the approved ordinary and role sessions only', async () => {
  const ordinary = nativeSession(randomUUID());
  const role = nativeSession(randomUUID(), { kind: 'role', role: 'role-alpha' });
  const db = new DatabaseSync(':memory:');
  const run = attach(db, ordinary, role);
  try {
    const submit = (session, requestId) => run.controller.prompt({ content, requestId, sessionId: session.id });
    await Promise.all([submit(ordinary, remoteRequest), submit(ordinary, remoteRequest), submit(role, remoteRequest)]);
    await settle();
    assert.equal(run.controller.nativeCalls, 2);
    assert.deepEqual(run.failures, []);
    assert.equal(run.accepted.length, 2);
    assert.ok(run.accepted.every(item => item.requestId === remoteRequest && item.event.data.source.rpcId === remoteRequest));
    const bySession = new Map(run.accepted.map(item => [item.scope.sessionId, item.scope]));
    assert.equal(bySession.get(ordinary.id).role, undefined);
    assert.equal(bySession.get(role.id).role, 'role-alpha');
    run.controller.ctx.invocation.peer.principal.kind = 'model';
    await submit(ordinary, remoteRequest.slice(0, -1) + 'X');
    run.controller.ctx.invocation.peer.principal.kind = 'owner';
    await assert.rejects(submit(ordinary, remoteRequest + '='), /原生请求编号/u);
    await settle();
    assert.equal(run.accepted.length, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM ingress').get().n, 2);
  } finally {
    await run.ingress.close();
    db.close();
  }
});

test('concurrent owners stay separate and same-session repeated RPC carries only one native submission', async () => {
  const ordinary = nativeSession(randomUUID());
  const role = nativeSession(randomUUID(), { kind: 'role', role: 'role-alpha' });
  const requestId = randomUUID();
  const db = new DatabaseSync(':memory:');
  const run = attach(db, ordinary, role);
  try {
    const submit = (session, value = content) =>
      run.controller.prompt({ content: value, requestId, sessionId: session.id });
    const first = submit(ordinary);
    const retry = submit(ordinary);
    const another = submit(role);
    await assert.rejects(submit(ordinary, [{ type: 'text', text: '重用编号的不同文本' }]), /identity conflict/i);
    assert.ok((await Promise.all([first, retry, another])).every(row => row.accepted));
    await settle();
    assert.deepEqual(run.failures, []);
    assert.equal(run.controller.nativeCalls, 2);
    assert.equal(run.accepted.length, 2);
    const sessions = new Map(run.accepted.map(hit => [hit.scope.sessionId, hit]));
    assert.equal(sessions.get(ordinary.id).scope.role, undefined);
    assert.equal(sessions.get(ordinary.id).scope.workspaceId, ordinary.scope.workspaceId);
    assert.equal(sessions.get(role.id).scope.role, 'role-alpha');
    assert.equal(sessions.get(role.id).scope.workspaceId, role.scope.workspaceId);
    assert.notEqual(sessions.get(ordinary.id).event.data.id, sessions.get(role.id).event.data.id);
  } finally {
    await run.ingress.close();
    db.close();
  }
});
