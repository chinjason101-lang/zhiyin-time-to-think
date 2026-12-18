import { randomUUID } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { same,selection } from './util.mjs';
import { committedReport } from './report.mjs';
import { isVideoFailureNotice } from './failure-notice.mjs';

export async function collectVideoJob(jobs, spec, signal) {
  let done;
  const job = jobs.start({ ...spec, run(handle) {
    const hooks = spec.run(handle);
    done = hooks.done;
    return hooks;
  } });
  // Register in the same stack as start, before the producer can settle.
  try { await jobs.wait(job, 24 * 60 * 60 * 1000, spec.owner, signal); }
  finally { if (done) await done; }
}

export function override(service,key,build) {
  const previous=service[key], descriptor=Object.getOwnPropertyDescriptor(service,key);
  if(typeof previous!=='function') throw Error('Native method unavailable: '+key);
  const replacement=build(previous);
  Object.defineProperty(service,key,{value:replacement,writable:true,configurable:true});
  return () => {
    if (Object.getOwnPropertyDescriptor(service, key)?.value !== replacement) return;
    if (descriptor) Object.defineProperty(service, key, descriptor);
    else delete service[key];
  };
}

const promptTag = 'DSH Video V2 ';
const retryPurpose = 'analysis-retry';
const interleavingError = 'Interleaved input requires an independent turn';
const isRuntimeContext = message => message.source?.kind === 'runtime-context';
const isTimeContext = message => message.role === 'user' && message.source?.kind === 'time-context' &&
  message.source.form === 'snapshot' && Array.isArray(message.source.sections) && message.source.sections.length === 1 &&
  message.content?.length === 1 && message.content[0]?.type === 'text';
const isSystemContext = message => isRuntimeContext(message) || isTimeContext(message) || isVideoFailureNotice(message);
const jobPurpose = row => row.purpose === retryPurpose ? 'analysis' : row.purpose;
const isRegisteredMessage = (row, message) => message.id === row.id &&
  message.source?.kind === 'tool-jobs' && message.source.form === 'notice' &&
  message.source.summary === promptTag + jobPurpose(row);

function fileKey(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return;
  const path = normalize(value);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function sameFile(left, right) {
  const expected = fileKey(left);
  return expected !== undefined && expected === fileKey(right);
}

function videoEvents(agent, row) {
  if (agent.id !== row.session) return;
  const events = agent.session.snapshotEvents(Math.max(agent.session.inheritedEventCount, row.firstSeq));
  const index = events.findIndex(event => event.type === 'user/message' && isRegisteredMessage(row, event.data));
  if (index < 0) return;
  const step = events.slice(0, index).findLast(event => event.type === 'step/start' || event.type === 'turn/end');
  if (step?.type !== 'step/start') return;
  const turn = step.data.turn;
  const tail = events.slice(index + 1);
  const end = tail.findIndex(event => event.type === 'turn/end' || event.type === 'turn/start');
  const stop = end >= 0 && tail[end].type === 'turn/end' && tail[end].data.turn === turn ? tail[end] : undefined;
  return { turn, stop, portion: end < 0 ? tail : tail.slice(0, end) };
}

const localRejectionEvents = new Set([
  'agent/inbox/spliced', 'step/start', 'system/message', 'user/message', 'request/header', 'developer/message', 'step/end',
]);

function failedBeforeProjection(agent, row) {
  if (row.purpose !== 'analysis' || row.session !== agent.id || agent.session.id !== row.session) return;
  const events = agent.session.snapshotEvents(Math.max(agent.session.inheritedEventCount, row.firstSeq));
  const jobs = events.filter(event => event.type === 'user/message' && event.data.id === row.id);
  if (jobs.length !== 1 || jobs[0].data.role !== 'user' || !isRegisteredMessage(row, jobs[0].data)) return;
  const job = jobs[0];
  const index = events.indexOf(job);
  const start = events.slice(0, index).findLast(event => event.type === 'turn/start' || event.type === 'turn/end');
  if (start?.type !== 'turn/start') return;
  const startIndex = events.indexOf(start);
  const enqueues = events.slice(0, startIndex).filter(event => event.type === 'agent/inbox/spliced' &&
    event.data.target === 'next-turn' && event.data.inserted.length === 1 &&
    same(event.data.inserted[0], job.data));
  if (enqueues.length !== 1) return;

  const turn = start.data.turn;
  const stopIndex = events.findIndex((event, position) => position > index &&
    (event.type === 'turn/end' || event.type === 'turn/start'));
  const stop = events[stopIndex];
  const reason = stop?.data?.reason;
  if (stop?.type !== 'turn/end' || stop.data.turn !== turn || reason?.kind !== 'error' ||
      reason.error?.code !== 'UNKNOWN' || reason.error.message !== interleavingError) return;
  if (events.slice(stopIndex + 1).some(event => event.data?.turn === turn)) return;

  const inside = events.slice(startIndex + 1, stopIndex);
  if (inside.some(event => !localRejectionEvents.has(event.type) ||
      (event.data.turn !== undefined && event.data.turn !== turn))) return;
  const stepStarts = inside.filter(event => event.type === 'step/start');
  const stepEnds = inside.filter(event => event.type === 'step/end');
  if (stepStarts.length !== 1 || stepEnds.length !== 1 || stepStarts[0].data.step !== 1 || stepEnds[0].data.step !== 1 ||
      stepStarts[0].seq >= job.seq || stepEnds[0].seq <= job.seq) return;
  const claims = inside.filter(event => event.type === 'agent/inbox/spliced');
  if (claims.length !== 1 || claims[0].seq >= stepStarts[0].seq || claims[0].data.target !== 'next-turn' ||
      claims[0].data.removedCount !== 1 || claims[0].data.inserted.length !== 0) return;
  const contexts = inside.filter(event => event.type === 'user/message' && event !== job);
  if (contexts.some(event => event.seq <= job.seq || event.seq >= stepEnds[0].seq || !isSystemContext(event.data)) ||
      contexts.filter(event => isTimeContext(event.data)).length !== 1 ||
      contexts.filter(event => isRuntimeContext(event.data)).length > 1) return;
  return job.data;
}

export function installTurns(ctx, db, canReadImage) {
  db.exec("CREATE TABLE IF NOT EXISTS video_turn(task TEXT, purpose TEXT, session TEXT, id TEXT UNIQUE, firstSeq INTEGER, selection TEXT, path TEXT, PRIMARY KEY(task,purpose))");
  const find = db.prepare('SELECT * FROM video_turn WHERE task=? AND purpose=?');
  const findMessage = db.prepare('SELECT * FROM video_turn WHERE id=?');
  const sessionRows = db.prepare('SELECT * FROM video_turn WHERE session=?');
  const register = db.prepare('INSERT OR IGNORE INTO video_turn VALUES(?,?,?,?,?,?,?)');
  const active = new Map(), scopes = new WeakMap(), off = [];
  const hiddenProjection = new WeakMap();
  const lifecycle = new AbortController();
  const scopeFor = agent => agent && scopes.get(agent);
  const permitted = state => !!state?.signal && !state.signal.aborted && !state.interleaved &&
    same(selection(state.agent), state.chosen) && state.live();
  const listen = (event, callback) => off.push(ctx.on(event, callback, { global: true }));

  function privateMessages(agent) {
    if (!agent) return;
    const seq = agent.session.seq;
    const cached = hiddenProjection.get(agent);
    if (cached?.seq === seq) return cached.ids;
    const ids = new Set();
    for (const row of sessionRows.all(agent.id)) {
      ids.add(row.id);
      const log = videoEvents(agent, row);
      if (!log) continue;
      for (const event of log.portion) {
        if (event.type === 'user/message' && isSystemContext(event.data)) ids.add(event.data.id);
        if (['assistant/message', 'tool/result'].includes(event.type) && event.data.turn === log.turn) ids.add(event.data.message.id);
      }
    }
    hiddenProjection.set(agent, { seq, ids });
    return ids;
  }

  listen('agent/inbox/claimed', ({ agent, message, turn }) => {
    const row = findMessage.get(message.id);
    if (!row || !isRegisteredMessage(row, message)) return;
    const state = active.get(row.id);
    if (state?.agent !== agent || row.session !== agent.id) {
      scopes.set(agent, { turn });
      return;
    }
    state.turn = turn;
    scopes.set(agent, state);
  });
  listen('agent/pre-step', async ({ agent, messages }, next) => {
    const state = scopeFor(agent);
    if (state?.message && messages.some(message => message.role === 'user' &&
        message.id !== state.message.id && !isSystemContext(message))) state.interleaved = true;
    return next();
  });

  off.push(override(ctx.tools, 'resolve', prior => async function (input) {
    const state = scopeFor(input.agent);
    if (!state) return prior.call(this, input);
    if (!permitted(state)) throw Error('Video turn no longer authorized');
    const set = await prior.call(this, input);
    try {
      if (!permitted(state)) throw Error('Video turn no longer authorized');
      if (state.purpose === 'publish' && !set.view(input.agent).has('present')) throw Error('Native present is unavailable in the original chat');
      return Object.freeze({
        view(agent) {
          const visible = new Map();
          if (state.purpose === 'publish' && permitted(state) && agent === input.agent) {
            const present = set.view(agent).get('present');
            if (present) visible.set('present', present);
          }
          return visible;
        },
        dispose: () => set.dispose(),
      });
    } catch (error) {
      set.dispose();
      throw error;
    }
  }));
  off.push(ctx.tools.guard(exec => {
    const state = scopeFor(exec.agent);
    if (!state) return;
    const files = exec.arguments?.files;
    if (!permitted(state) || state.purpose !== 'publish' || state.presented || exec.name !== 'present' ||
        !Array.isArray(files) || files.length !== 1 || !sameFile(state.path, files[0]?.path)) return 'Video task tool scope denied';
    state.presented = true;
  }));
  off.push(override(ctx.llm, 'streamWithRegistration', prior => function (request, prepared) {
    const agent = ctx.agents.get(request.sessionId);
    const state = scopeFor(agent);
    const messages = request.messages ?? [];
    const checkImages = rows => {
      for (const message of rows) for (const block of message.content ?? []) {
        if (block.type === 'image' && !canReadImage(request.sessionId, block.attachment?.attachmentId)) throw Error('Video image scope denied');
      }
    };
    if (!state) {
      const hidden = privateMessages(agent);
      const visible = messages.filter(message => !hidden?.has(message.id)&&!isVideoFailureNotice(message));
      checkImages(visible);
      return prior.call(this, visible.length === messages.length ? request : { ...request, messages: visible }, prepared);
    }
    if (!permitted(state) || request.provider !== state.chosen.provider || request.model !== state.chosen.model) {
      throw Error('Video projection no longer authorized');
    }
    const index = messages.findIndex(message => message.id === state.message.id);
    if (index < 0) throw Error('Video task message missing from native request');
    const allowed = state.purpose === 'publish' ? ['present'] : [];
    if ((request.tools ?? []).some(tool => !allowed.includes(tool.name))) throw Error('Unexpected tool in video turn');
    const tail = messages.slice(index + 1).filter(message => !isSystemContext(message));
    if (tail.some(message => message.role === 'user')) throw Error(interleavingError);
    const narrow = [messages[index], ...tail.filter(message => message.role === 'assistant' || message.role === 'tool')];
    checkImages(narrow);
    const stream = prior.call(this, { ...request, messages: narrow, toolHistory: undefined }, prepared);
    if (state.purpose !== 'report') return stream;
    return committedReport(stream, {
      authorize() {
        if (!permitted(state) || agent.inbox.nextStep?.length) throw Error(interleavingError);
        request.signal?.throwIfAborted();
      },
      commit: state.commit, sourceNote:state.sourceNote,
    });
  }));
  listen('session/event', (session, event) => {
    if (event.type !== 'turn/end') return;
    const agent = ctx.agents.get(session.id);
    const state = scopeFor(agent);
    if (state?.turn === event.data.turn) {
      state.ended = true;
      scopes.delete(agent);
    }
  });

  function proof(agent, row) {
    const log = videoEvents(agent, row);
    if (!log) return;
    const { turn, stop, portion } = log;
    if (row.purpose === 'publish') {
      const deliveries = portion.filter(event => event.type === 'deliverables/presented' && event.data.turn === turn);
      const receipt = deliveries[0];
      if (deliveries.length === 1 && receipt.data.files?.length === 1 &&
          sameFile(receipt.data.files[0]?.path, row.path) && typeof receipt.data.callId === 'string' && receipt.data.callId) {
        return { seq: receipt.seq, turn, callId: receipt.data.callId };
      }
      return;
    }
    if (!['analysis', 'report'].includes(jobPurpose(row)) || stop?.data.reason?.kind !== 'completed' ||
        portion.some(event => event.type === 'user/message' && !isSystemContext(event.data))) return;
    const results = portion.filter(event => event.type === 'assistant/message' && event.data.turn === turn && !event.data.interrupted);
    if (results.length !== 1) return;
    const { content, source } = results[0].data.message;
    if (row.purpose === 'report') {
      const chosen = JSON.parse(row.selection);
      if (content.length !== 1 || content[0]?.type !== 'text' || source?.provider !== chosen.provider ||
          source?.model !== chosen.model || portion.some(event => event.type === 'assistant/message' && event.data.interrupted)) return;
    }
    const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
    if (text) return { text, seq: results[0].seq, turn };
  }

  async function durableProof(agent, row) {
    if (proof(agent, row) && await ctx.sessions.flush(agent.session)) return proof(agent, row);
  }

  async function retryableJob(agent, task) {
    if (!agent?.session || typeof task !== 'string') return;
    const original = find.get(task, 'analysis');
    if (!original) return;
    let originalSelection;
    try { originalSelection = JSON.parse(original.selection); }
    catch { return; }
    const check = () => ctx.agents.get(agent.id) === agent &&
      !lifecycle.signal.aborted && !active.has(original.id) && !find.get(task, retryPurpose) &&
      same(selection(agent), originalSelection) && failedBeforeProjection(agent, original);
    if (check() && await ctx.sessions.flush(agent.session)) return check();
  }

  async function canRetryAnalysis(agent, task) {
    return !!await retryableJob(agent, task);
  }

  async function run({ agent, task, purpose, content, path = null, signal, live, chosen, commit, sourceNote }) {
    const control = AbortSignal.any([lifecycle.signal, signal]);
    const authorized = () => !control.aborted && live() && chosen && same(selection(agent), chosen);
    if (!['analysis', 'publish', 'report'].includes(purpose) || purpose !== 'analysis' && !fileKey(path) ||
        purpose === 'report' && typeof commit !== 'function') throw Error('Invalid video turn purpose or report path');
    async function resume(row) {
      if (row.session !== agent.id || !same(JSON.parse(row.selection), chosen) ||
          purpose !== 'analysis' && !sameFile(row.path, path)) throw Error('Video turn belongs to a different original delivery request');
      if (!authorized()) throw Error('Original session authorization changed');
      return active.get(row.id)?.completion ?? durableProof(agent, row);
    }
    const previous = find.get(task, purpose);
    let durablePurpose = purpose;
    if (previous) {
      const retry = purpose === 'analysis' && find.get(task, retryPurpose);
      if (retry) return resume(retry);
      if (purpose !== 'analysis' || active.has(previous.id)) return resume(previous);
      const priorResult = await resume(previous);
      if (priorResult) return priorResult;
      const failedJob = await retryableJob(agent, task);
      if (!failedJob) {
        const concurrentRetry = find.get(task, retryPurpose);
        return concurrentRetry ? resume(concurrentRetry) : undefined;
      }
      if (!same(content, failedJob.content)) throw Error('Retry differs from the original authorized analysis material');
      durablePurpose = retryPurpose;
    }
    const deadline = Date.now() + 300000;
    while (agent.status !== 'idle' || agent.inbox.hasPending) {
      control.throwIfAborted();
      if (Date.now() > deadline || !authorized()) throw Error('Original session unavailable');
      await delay(200, undefined, { signal: control });
    }
    if (!authorized()) throw Error('Original model selection changed');
    if (durablePurpose === retryPurpose) {
      const concurrentRetry = find.get(task, retryPurpose);
      if (concurrentRetry) return resume(concurrentRetry);
      const persisted = failedBeforeProjection(agent, previous);
      if (ctx.agents.get(agent.id) !== agent || !persisted || !same(content, persisted.content)) return;
    }
    const message = { id: randomUUID(), role: 'user', source: { kind: 'tool-jobs', form: 'notice', summary: promptTag + purpose }, content };
    const inserted = register.run(task, durablePurpose, agent.id, message.id, agent.session.seq, JSON.stringify(chosen), path);
    const row = find.get(task, durablePurpose);
    if (!inserted.changes) return resume(row);
    const state = { agent, purpose, path, signal: control, live, chosen, message, commit, sourceNote };
    active.set(message.id, state);
    state.completion = (async () => {
      try {
        agent.followup(message);
        while (Date.now() < deadline && authorized()) {
          control.throwIfAborted();
          const receipt = await durableProof(agent, row);
          if (receipt || state.ended) return receipt;
          await delay(200, undefined, { signal: control });
        }
      } finally { active.delete(message.id); }
    })();
    return state.completion;
  }

  return {
    run, proof, canRetryAnalysis,
    async settledReport(agent, task) {
      const row = find.get(task, 'report');
      return row && await durableProof(agent, row);
    },
    close() {
      lifecycle.abort();
      for (const remove of off.reverse()) remove?.();
      active.clear();
    },
  };
}
