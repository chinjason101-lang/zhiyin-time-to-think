import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { override } from './turns.mjs';

const denied = 'Access to protected video data requires the original authorized chat';
const protectedResource = 'Access to protected video data is unavailable through this tool. Use an authorized video report or evidence tool; do not retry through shell or search.';
const imageId = /^sha256:[a-f0-9]{64}$/;
import { isNativeSessionId } from './session-identity.mjs';
const shellTools = new Set(['pwsh', 'bash', 'shell', 'exec_command']);
const searchTools = new Set(['grep', 'glob']);
const explicitHistory = new Set(['session_event_search', 'session_event_trace', 'session_event_read']);
const readOperations = new Set(['resolve', 'lstat', 'stat', 'readText', 'streamText', 'readBytes', 'readByteRange']);

function key(path) {
  const absolute = resolve(path);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function inside(path, root) {
  const suffix = relative(root, path);
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep));
}

function nearestRealPath(path) {
  try { return key(realpathSync.native(path)); }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code) || dirname(path) === path) throw error;
    return key(resolve(nearestRealPath(dirname(path)), basename(path)));
  }
}

function routePath(path, cwd) {
  if (typeof path !== 'string') return;
  if (/^[a-z]:(?![\\/])|^[/\\]{2}[.?][/\\]/i.test(path)) throw Error(denied);
  return resolve(cwd, path);
}

function imageRefs(messages) {
  return (messages ?? []).flatMap(message => (message.content ?? [])
    .filter(block => block.type === 'image').map(block => block.attachment?.attachmentId));
}

export function installVideoBoundary(ctx, { db, authority, dataRoot, settingsRoot, pluginRoot,
  taskBelongs = () => true, historyBelongs = () => true, readableReport = () => true,
  authorizeWrite, dshHome = process.env.DSH_HOME }) {
  const controller = ctx.get('sessionController');
  const localRoots = [dataRoot, settingsRoot, pluginRoot];
  if (!localRoots.every(path => typeof path === 'string' && isAbsolute(path))) throw Error('Invalid protected video paths');
  if (dshHome && isAbsolute(dshHome)) localRoots.push(
    resolve(dshHome, 'sessions'), resolve(dshHome, 'attachments'), resolve(dshHome, '.credentials.yaml'));
  const roots = [...new Set(localRoots.flatMap(path => [key(path), nearestRealPath(path)]))];
  const scope = new AsyncLocalStorage();
  const disposers = [];
  const optionalDisposers = new Map();
  const optionalRefresh = new Map();
  let closed = false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS video_turn(task TEXT, purpose TEXT, session TEXT, id TEXT UNIQUE, firstSeq INTEGER, selection TEXT, path TEXT, PRIMARY KEY(task,purpose));
    CREATE TABLE IF NOT EXISTS video_image(attachment TEXT, session TEXT, task TEXT, workspace TEXT, directory TEXT, PRIMARY KEY(attachment,session,task));
    CREATE TABLE IF NOT EXISTS video_message(id TEXT PRIMARY KEY, session TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS video_turn_session ON video_turn(session);
    CREATE INDEX IF NOT EXISTS video_image_session ON video_image(session);
    CREATE INDEX IF NOT EXISTS video_message_session ON video_message(session);
  `);
  const images = db.prepare('SELECT session,task,workspace,directory FROM video_image WHERE attachment=?');
  const added = db.prepare('INSERT OR IGNORE INTO video_image VALUES(?,?,?,?,?)');
  const privateHistory = db.prepare(
    'SELECT session FROM video_turn WHERE session=? UNION SELECT session FROM video_image WHERE session=? UNION SELECT session FROM video_message WHERE session=? LIMIT 1');
  const messageOwner = db.prepare('SELECT session FROM video_turn WHERE id=? UNION SELECT session FROM video_message WHERE id=? LIMIT 1');
  const addMessage = db.prepare('INSERT OR IGNORE INTO video_message VALUES(?,?)');
  const reports = db.prepare("SELECT task,path FROM video_turn WHERE session=? AND purpose IN ('publish','report') AND path IS NOT NULL");
  const workingTurns = new Map();
  const terminalLocations = new Map();
  const protectedHistory = id => typeof id === 'string' && !!privateHistory.get(id, id, id);
  const agentSession = id => ctx.agents.get(id)?.session ?? ctx.sessions?.get(id);
  function sessionOK(id) {
    if (closed || !isNativeSessionId(id)) return;
    return authority.identify(agentSession(id));
  }

  function recordImage(id, taskId, ref) {
    const owner = sessionOK(id);
    if (!owner || !/^[a-f0-9]{64}$/.test(taskId) || !imageId.test(ref?.attachmentId ?? '') || !taskBelongs(owner,taskId))
      throw Error(denied);
    added.run(ref.attachmentId, id, taskId, owner.workspaceId, key(owner.canonicalPath));
  }

  function canReadImage(id, attachment) {
    if (typeof attachment !== 'string') return false;
    const records = images.all(attachment);
    if (!records.length) return true;
    const owner = sessionOK(id);
    return !!owner && records.some(record => record.session === id && record.workspace === owner.workspaceId &&
      record.directory === key(owner.canonicalPath) && taskBelongs(owner,record.task));
  }

  function canReadHistory(id, target, suppliedHeader) {
    const seen = new Set();
    let parent = (suppliedHeader ?? agentSession(target)?.header)?.parentSession;
    while (parent && !seen.has(parent)) {
      if (protectedHistory(parent)) return false;
      seen.add(parent);
      parent = agentSession(parent)?.header?.parentSession;
    }
    if (!protectedHistory(target)) return true;
    const owner = id === target && sessionOK(id);
    return !!owner && historyBelongs(owner);
  }

  function inspectPath(path, operation, active, cwd, recursive = false) {
    const raw = typeof path === 'string' ? path : path?.targetKey;
    if (typeof raw !== 'string') return;
    const lexical = routePath(raw, cwd);
    const actual = nearestRealPath(lexical);
    const candidates = [key(lexical), actual];
    const isProtected = candidates.some(candidate => roots.some(root => inside(candidate, root) ||
      (recursive && inside(root, candidate))) || (basename(candidate).length === 64 && images.get('sha256:' + basename(candidate))));
    if (!isProtected) return;
    const owner = readOperations.has(operation) && !recursive && ['read', 'present'].includes(active.tool) && sessionOK(active.id);
    const allowedReport = owner && reports.all(active.id).some(row =>
      candidates.every(path => path === key(row.path)) && taskBelongs(owner,row.task) && readableReport(owner,row.task,row.path,active.tool));
    if (!allowedReport) throw Error(protectedResource);
  }

  function inspectShell(command, cwd, active) {
    if (typeof command !== 'string') return;
    inspectPath(cwd, 'shell', active, cwd);
    const expanded = dshHome ? command.replace(/\$\{?env:DSH_HOME\}?\b/gi, () => dshHome) : command;
    const quotedCommand = expanded.replaceAll('\\', '/').toLowerCase();
    if (roots.some(root => quotedCommand.includes(root.replaceAll('\\', '/').toLowerCase())) ||
        /\b(?:bailian\.dpapi|site-cookies\.psm1|bailian-store\.psm1|video-settings-token)\b/i.test(command)) throw Error(protectedResource);
    const recursive = /(?:^|\s)(?:-recurse|--recursive|-r)(?:\s|$)/i.test(command);
    if (recursive) inspectPath(cwd, 'shell', active, cwd, true);
    for (const match of expanded.matchAll(/'([^']+)'|"([^"]+)"|([^\s;|&(),'"<>]+)/gu)) {
      const token = match[1] ?? match[2] ?? match[3];
      if (!token || token.startsWith('-') || /^https?:\/\//i.test(token)) continue;
      if (/[\\/]/.test(token) || /^[\p{L}\p{N}_ .-]+$/u.test(token)) {
        inspectPath(token, 'shell', active, cwd, recursive);
      }
    }
  }

  function checkTool(exec) {
    if (!exec.agent) return;
    const args = exec.arguments ?? {};
    const id = exec.agent.session.id;
    const active = { tool: exec.name, id, cwd: ctx.workingDirectory?.get(exec.agent.session) ??
      exec.agent.session.header?.cwd ?? process.cwd() };
    if (explicitHistory.has(exec.name) && !canReadHistory(id, args.session_id ?? id)) {
      throw Error(denied);
    }
    if (shellTools.has(exec.name)) {
      inspectShell(args.command, routePath(args.workdir ?? args.cwd, active.cwd) ?? active.cwd, active);
    }
    if (exec.name === 'terminal_open') inspectPath(args.cwd ?? active.cwd, 'shell', active, active.cwd);
    if (exec.name === 'terminal_send') {
      const terminal = terminalLocations.get(id + '/' + args.sessionId);
      inspectShell((terminal?.pending ?? '') + (args.text ?? ''), terminal?.cwd ?? active.cwd, active);
    }
    if (searchTools.has(exec.name)) {
      inspectPath(args.path ?? active.cwd, 'search', active, active.cwd, true);
    }
    return active;
  }

  const patch = (service, method, build) => {
    if (typeof service?.[method] === 'function') disposers.push(override(service, method, build));
  };
  const listen = (event, fn) => disposers.push(ctx.on(event, fn, { global: true, prepend: true }));
  function watchOptional(name, install) {
    const refresh = () => {
      for (const undo of optionalDisposers.get(name) ?? []) undo();
      const hooks = [];
      const service = ctx.get(name);
      if (service) install((method, build) => {
        if (typeof service[method] === 'function') hooks.push(override(service, method, build));
      });
      optionalDisposers.set(name, hooks);
    };
    optionalRefresh.set(name, refresh);
    refresh();
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const undo of disposers.reverse()) undo?.();
    for (const items of optionalDisposers.values()) for (const undo of items.reverse()) undo();
    optionalDisposers.clear();
    optionalRefresh.clear();
    workingTurns.clear();
    terminalLocations.clear();
  }

  try {
    for (const [service, method] of [[controller, 'attachment'], [ctx.attachments, 'readImageRequest'], [ctx.attachments, 'readImage'],
      [ctx.llm, 'streamWithRegistration'], [ctx.fs, 'resolve'], [ctx.shell, 'execute'], [ctx.sessionQuery, 'searchSessions']]) {
      if (typeof service?.[method] !== 'function') throw Error('Native video protection is unavailable: ' + method);
    }
    listen('internal/service', name => optionalRefresh.get(name)?.());
    listen('tools/execute', async (exec, next) => {
      const active = checkTool(exec);
      if (active && /^video_(?:locate|subtitles|report|storyboard|zoom|prefetch|probe)$/.test(active.tool)) {
        const turn = workingTurns.get(active.id);
        if (turn) turn.video = true;
      }
      if(active?.tool==='write' && authorizeWrite) {
        active.export=await authorizeWrite(exec);
        if(active.export)inspectPath(active.export.path,'writeText',active,active.cwd);
      }
      return active ? scope.run(active, next) : next();
    });
    if(authorizeWrite)listen('fs/write-intent', async (target, actor, next)=>{
      const active=scope.getStore(), operation=active?.export;
      if(!operation || actor?.agent?.session.id!==active.id || actor.name!=='write')return next();
      const prior=await next();
      if(prior && prior.kind!=='createIfAbsent')throw Error('Native write intent conflicts with a create-only export');
      const path=target?.targetKey;
      if(!operation.live() || typeof path!=='string' || key(path)!==key(operation.path) || nearestRealPath(path)!==key(operation.path))
        throw Error('Export destination or original authorization changed');
      return {kind:'createIfAbsent'};
    });
    for (const method of [...readOperations, 'listDir', 'writeText', 'editText', 'patchText', 'deleteFile', 'moveFile', 'observe']) {
      patch(ctx.fs, method, prior => function (...args) {
        const active = scope.getStore();
        if (active?.tool) {
          const cwd = ['resolve', 'lstat'].includes(method) ? args[1]?.cwd ?? active.cwd : active.cwd;
          inspectPath(args[0], method, active, cwd);
          if (method === 'moveFile') inspectPath(args[1], method, active, cwd);
          if(method==='writeText' && active.export){
            const op=active.export;
            if(!op.live() || args[2]?.kind!=='createIfAbsent' || key(args[0].targetKey)!==key(op.path) || nearestRealPath(op.path)!==key(op.path))
              throw Error('Export requires the verified native create-only write');
            if(op.body!==undefined)args[1]=op.body;
            op.consume();
          }
        }
        return prior.apply(this, args);
      });
    }
    patch(ctx.shell, 'execute', prior => function (spec) {
      const active = scope.getStore();
      if (active?.tool) inspectShell(spec.command, routePath(spec.workdir, active.cwd) ?? active.cwd, active);
      return prior.call(this, spec);
    });
    watchOptional('terminals', hook => {
      hook('spawn', prior => async function (owner, request, ...args) {
        const active = scope.getStore();
        const cwd = active && (routePath(request.cwd, active.cwd) ?? active.cwd);
        if (active?.tool) inspectPath(cwd, 'shell', active, cwd);
        const terminal = await prior.call(this, owner, request, ...args);
        if (active?.tool && terminal?.sessionId) terminalLocations.set(active.id + '/' + terminal.sessionId, { cwd, pending: '' });
        return terminal;
      });
      hook('startSend', prior => function (owner, terminalId, request, ...args) {
        const active = scope.getStore();
        if (!active?.tool) return prior.call(this, owner, terminalId, request, ...args);
        const terminalKey = active.id + '/' + terminalId;
        const state = terminalLocations.get(terminalKey) ?? { cwd: active.cwd, pending: '' };
        const command = state.pending + (request.text ?? '');
        inspectShell(command, state.cwd, active);
        const result = prior.call(this, owner, terminalId, request, ...args);
        const move = /^\s*(?:cd|chdir|sl|set-location|pushd)(?:\s+-literalpath)?\s+(?:'([^']+)'|"([^"]+)"|([^\s;|&]+))\s*$/i.exec(command);
        if (move && request.submit) state.cwd = routePath(move[1] ?? move[2] ?? move[3], state.cwd);
        state.pending = request.submit || command.includes('\u0003') ? '' : command.slice(-12000);
        terminalLocations.set(terminalKey, state);
        return result;
      });
      hook('kill', prior => function (owner, terminalId, ...args) {
        const active = scope.getStore();
        if (active?.id) terminalLocations.delete(active.id + '/' + terminalId);
        return prior.call(this, owner, terminalId, ...args);
      });
    });
    patch(ctx.sessionQuery, 'searchSessions', prior => async function (...args) {
      const active = scope.getStore();
      const page = await prior.apply(this, args);
      if (!active?.tool) return page;
      return { ...page, items: page.items.filter(item => canReadHistory(active.id, item.header.id, item.header)) };
    });
    for (const method of ['readEvent', 'searchEvents', 'traceEvent']) {
      patch(ctx.sessionQuery, method, prior => async function (...args) {
        const result = await prior.apply(this, args);
        const active = scope.getStore();
        if (active?.tool && !canReadHistory(active.id, result.session.id, result.session)) throw Error(denied);
        return result;
      });
    }
    watchOptional('sessionReferenceResolver', hook => {
      hook('prepare', prior => async function (agent, content, references, ...args) {
        if (references.some(ref => !canReadHistory(agent.session.id, ref.sessionId))) throw Error(denied);
        return prior.call(this, agent, content, references, ...args);
      });
    });
    listen('session/event', (session, event) => {
      const id = session.id;
      if (event.type === 'step/start') {
        const prior = workingTurns.get(id);
        if (!prior || prior.turn !== event.data.turn) workingTurns.set(id, { turn: event.data.turn, video: false });
      } else if (event.type === 'user/message' && messageOwner.get(event.data.id, event.data.id)?.session === id) {
        const current = workingTurns.get(id);
        if (current) current.video = true;
      } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
        const current = workingTurns.get(id);
        if (current?.video && current.turn === event.data.turn && event.data.message?.id) addMessage.run(event.data.message.id, id);
      } else if (event.type === 'turn/end') {
        workingTurns.delete(id);
      }
    });
    patch(controller, 'attachment', prior => async function (request) {
      const attachment = request.attachment?.attachmentId;
      if (typeof attachment !== 'string' || !images.get(attachment)) return prior.call(this, request);
      const id = request.sessionId;
      const permitted = () => canReadImage(id, attachment);
      if (this.ctx?.invocation?.peer?.principal?.kind !== 'owner' || !permitted()) throw Error(denied);
      return scope.run({ uiAttachment: attachment, id }, async () => {
        const result = await prior.call(this, request);
        if (!permitted()) throw Error(denied);
        return result;
      });
    });
    for (const method of ['readImage', 'readImageRequest']) {
      patch(ctx.attachments, method, prior => async function (ref, ...args) {
        const attachment = ref?.attachmentId;
        if (typeof attachment !== 'string' || !images.get(attachment)) return prior.call(this, ref, ...args);
        const active = scope.getStore();
        const permitted = () => canReadImage(active?.id, attachment);
        if (!(active?.modelImages?.has(attachment) || method === 'readImage' && active?.uiAttachment === attachment) ||
            !permitted() || (active.modelImages && !await authority.identify(agentSession(active.id)))) throw Error(denied);
        const data = await prior.call(this, ref, ...args);
        if (!permitted() || (active.modelImages && !await authority.identify(agentSession(active.id)))) throw Error(denied);
        return data;
      });
    }
    patch(ctx.attachments, 'imageHostPath', prior => function (ref, ...args) {
      if (typeof ref?.attachmentId === 'string' && images.get(ref.attachmentId)) return undefined;
      return prior.call(this, ref, ...args);
    });
    patch(ctx.llm, 'streamWithRegistration', prior => function (request, prepared) {
      const ids = imageRefs(request.messages).filter(attachment => typeof attachment === 'string' && images.get(attachment));
      const id = request.sessionId;
      const owners = (request.messages ?? []).flatMap(message => {
        const row = typeof message.id === 'string' && messageOwner.get(message.id, message.id);
        return row ? [row.session] : [];
      });
      const owns = () => ids.every(attachment => canReadImage(id, attachment)) && owners.every(owner => canReadHistory(id, owner));
      if (!owns()) throw Error(denied);
      if (!ids.length && !owners.length) return prior.call(this, request, prepared);
      const service = this;
      const active = { id, modelImages: new Set(ids) };
      return (async function* () {
        if (!owns() || !await authority.identify(agentSession(id))) throw Error(denied);
        const iterator = await scope.run(active, async () => (await prior.call(service, request, prepared))[Symbol.asyncIterator]());
        try {
          while (true) {
            if (!owns()) throw Error(denied);
            const step = await scope.run(active, () => iterator.next());
            if (!owns()) throw Error(denied);
            if (step.done) return;
            yield step.value;
          }
        } finally { await scope.run(active, () => iterator.return?.()); }
      })();
    });
  } catch (error) { close(); throw error; }
  return { recordImage, canReadImage, close };
}
