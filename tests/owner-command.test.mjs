import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadDomainLibraries } from '../plugin/host/host-libs.mjs';
import { createOwnerVideoCommandHandler, parseOwnerVideoCommand } from '../plugin/host/owner-command.mjs';
import { createQueue, defineVideoDomain } from '../plugin/host/queue.mjs';

const ids = () => ({ workspaceId: randomUUID(), sessionId: 'session-' + randomUUID(), messageId: randomUUID() });
const media = 'dsh-video-local:315fe590-6c94-4aef-a3c1-001854662e52';
const otherMedia = 'dsh-video-local:49fca19a-cb9f-4e57-a0f2-f318004dd523';
const textBlock = text => [{ type: 'text', text }];

test('only a single exact cancel command for a 64-digit task ID is recognized', () => {
  const id = 'fa'.repeat(32);
  assert.deepEqual(parseOwnerVideoCommand(textBlock('取消视频任务 ' + id.toUpperCase())),
    { type: 'cancel-video-task', taskId: id });
  for (const text of [
    '请取消视频任务 ' + id, '> 取消视频任务 ' + id, '`取消视频任务 ' + id + '`',
    '取消视频任务\n' + id, '取消视频任务 ' + id + '。', '取消视频任务 ' + id + 'a',
    '取消视频任务 ' + id.slice(1), '取消视频任务 ' + 'z'.repeat(64),
  ]) assert.equal(parseOwnerVideoCommand(textBlock(text)), undefined);
  assert.equal(parseOwnerVideoCommand([...textBlock('取消视频任务 ' + id), { type: 'file', receiptId: 'fixture' }]), undefined);
});

async function createFixture(t) {
  const { z, defineDomain, domainTable } = await loadDomainLibraries();
  const tables = new Map();
  function table(name) {
    if (!tables.has(name)) {
      const records = new Map();
      tables.set(name, {
        get: id => records.get(id),
        put: async (id, value) => records.set(id, value),
        update: async (id, apply) => records.set(id, apply(records.get(id))),
        entries: () => records.entries(),
      });
    }
    return tables.get(name);
  }
  const queue = createQueue({ table }, defineVideoDomain(defineDomain, domainTable, z));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const aborted = [];
  const rows = () => [...table('batches').entries()].map(([, value]) => value);
  const install = (api = queue) => createOwnerVideoCommandHandler({ db, queue: api, rows, abortActive: taskId => aborted.push(taskId) });
  const handler = install();
  const submit = (owner, requestId = owner.requestId ?? randomUUID(), links = [media]) => queue.submit({
    owner, requestId, links, target: { channel: 'native-present', destination: owner.sessionId, bindingRevision: 'fixture' },
  });
  const stopRows = () => db.prepare('SELECT task,reason FROM video_stop ORDER BY task').all()
    .map(row => ({ task: row.task, reason: row.reason }));
  const updateDelivery = (batch, taskId, fields) => table('batches').update(batch.id, value => ({
    ...value, tasks: value.tasks.map(task => task.id === taskId ? { ...task, delivery: { ...task.delivery, ...fields } } : task),
  }));
  return { queue, submit, aborted, handler, stopRows, install, updateDelivery };
}

function payload(scope, taskId, { principal = 'owner', requestId = randomUUID() } = {}) {
  const content = textBlock('取消视频任务 ' + taskId);
  const source = { kind: 'user', rpcId: requestId, ...(principal && { principal: { kind: principal } }) };
  return { scope, requestId, event: { type: 'user/message', data: { source, content } }, plan: parseOwnerVideoCommand(content) };
}

test('ordinary owners cancel the exact original task once and leave its neighbor unchanged', async t => {
  const f = await createFixture(t);
  const owner = { kind: 'ordinary', ...ids(), requestId: randomUUID() };
  const batch = await f.submit(owner, owner.requestId, [media, otherMedia]);
  const [selected, neighbor] = batch.tasks;
  const input = payload(owner, selected.id);
  const results = await Promise.all([f.handler(input), f.handler(input)]);
  assert.deepEqual(results.map(row => row.status).sort(), ['already-cancelled', 'cancelled']);
  const restored = f.queue.read(batch.id, owner);
  assert.deepEqual(restored.tasks[1], neighbor);
  assert.equal(restored.tasks[0].delivery.state, 'failed');
  assert.equal(restored.tasks[0].delivery.reason, 'owner-cancelled');
  assert.deepEqual(f.stopRows(), [{ task: selected.id, reason: 'owner-cancelled' }]);
  assert.deepEqual(f.aborted, [selected.id]);
});

test('role cancellation requires the original workspace, session and role across Desktop and Remote', async t => {
  const f = await createFixture(t);
  const role = { role: 'role-alpha', ...ids() };
  const batch = await f.submit(role);
  const [task] = batch.tasks;
  const nativeScope = { kind: 'role', ...role };
  const refused = [
    payload({ ...nativeScope, workspaceId: randomUUID() }, task.id),
    payload({ ...nativeScope, sessionId: 'session-' + randomUUID() }, task.id),
    payload({ ...nativeScope, role: 'role-beta' }, task.id),
    payload({ ...nativeScope, kind: 'ordinary', role: undefined }, task.id),
    payload(nativeScope, task.id, { principal: 'companion' }),
    payload(nativeScope, '0'.repeat(64)),
  ];
  const wrongSource = payload(nativeScope, task.id);
  wrongSource.event.data.source.kind = 'tool-jobs';
  refused.push(wrongSource);
  const wrongRequest = payload(nativeScope, task.id);
  wrongRequest.event.data.source.rpcId = randomUUID();
  refused.push(wrongRequest);
  for (const request of refused) assert.deepEqual(await f.handler(request), { status: 'unavailable' });
  assert.deepEqual(f.stopRows(), []);
  assert.deepEqual(f.aborted, []);
  assert.deepEqual(f.queue.read(batch.id, role), batch);

  const remote = payload(nativeScope, task.id, { principal: null, requestId: 'aa.0123456789ABCDEF.owner-fixture' });
  assert.deepEqual(await f.handler(remote), { status: 'cancelled' });
  assert.equal(f.queue.read(batch.id, role).tasks[0].delivery.reason, 'owner-cancelled');
  assert.deepEqual(f.aborted, [task.id]);
});

test('sending, delivery awaiting settlement, and already delivered reports stay on the original ledger', async t => {
  const f = await createFixture(t);
  const owner = { kind: 'ordinary', ...ids(), requestId: randomUUID() };
  const batch = await f.submit(owner, owner.requestId, [media, otherMedia, 'dsh-video-local:34c380d5-113e-4faa-9851-668af78ea44b']);
  const [sending, uncertain, delivered] = batch.tasks;
  await f.updateDelivery(batch, sending.id, { state: 'sending', attempts: 1 });
  await f.updateDelivery(batch, uncertain.id, { state: 'uncertain', attempts: 2, reason: 'Original attempt pending proof' });
  await f.updateDelivery(batch, delivered.id, { state: 'delivered', attempts: 1, receipt: 'fixture-native-present' });
  const ledger = f.queue.read(batch.id, owner);
  assert.deepEqual(await f.handler(payload(owner, sending.id)), { status: 'delivery-pending' });
  assert.deepEqual(await f.handler(payload(owner, uncertain.id)), { status: 'delivery-pending' });
  assert.deepEqual(await f.handler(payload(owner, delivered.id)), { status: 'delivered' });
  assert.deepEqual(f.queue.read(batch.id, owner), ledger);
  assert.deepEqual(f.stopRows(), []);
  assert.deepEqual(f.aborted, []);
});

test('a concurrently started delivery is rechecked after the serialized queue operation', async t => {
  const f = await createFixture(t);
  const owner = { kind: 'ordinary', ...ids(), requestId: randomUUID() };
  const batch = await f.submit(owner);
  const [task] = batch.tasks;
  const handler = f.install({
    ...f.queue,
    async cancel(...args) {
      await f.updateDelivery(batch, task.id, { state: 'sending', attempts: 1 });
      return f.queue.cancel(...args);
    },
  });
  assert.deepEqual(await handler(payload(owner, task.id)), { status: 'delivery-pending' });
  assert.equal(f.queue.read(batch.id, owner).tasks[0].delivery.state, 'sending');
  assert.deepEqual(f.stopRows(), []);
  assert.deepEqual(f.aborted, []);
});
