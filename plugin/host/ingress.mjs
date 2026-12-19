import { sha256 } from './util.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isNativeVideoRequestId } from '../native-request-id.mjs';
import { remotePromptAlreadyCaptured,hostOwner } from './remote-ingress.mjs';

const signature = content => sha256(JSON.stringify(content));
const keyOf = (session, request) => JSON.stringify([session,request]);
const userEvent = (event, row) => event.seq >= row.firstSeq && event.type === 'user/message' &&
  event.data?.source?.kind === 'user' && event.data.source.rpcId === row.request &&
  (!event.data.source.principal || hostOwner(event.data.source.principal)) &&
  signature(event.data.content) === row.digest;
const inputMessages = Object.freeze({
  'video-object-required': '这个 B 站列表地址没有选中单条视频。请复制带有 BV 号的播放页地址。',
  'ambiguous-video-link': 'B 站链接含重复的视频或分 P 参数。请从选定的视频重新复制链接。',
  'unsupported-video-link': '这个视频链接格式暂不支持。请复制作品播放页地址或站点分享链接。',
  'too-many-video-links': '一次最多提交 8 条视频链接。',
  'split-video-policies': '这些链接指定了不同的处理方式。请分别提交。',
  'conflicting-video-policy': '本地与云端处理指令有冲突。请明确选择一个处理方式。',
  'ambiguous-video-selection': '视频时间区间不明确。请用起止秒数描述，并注明它适用的视频。',
});

export function attachIngress(ctx, {db,authority,parse,accept,prepare,onActivity,onError,isAgentsAnywhereOwner}) {
  const controller = ctx.get('sessionController');
  const prior = controller.prompt;
  const descriptor = Object.getOwnPropertyDescriptor(controller,'prompt');
  if (typeof prior !== 'function' || prior.videoV2Ingress) throw Error('Video ingress already owned or unavailable');
  db.exec('CREATE TABLE IF NOT EXISTS ingress (session TEXT, request TEXT, workspace TEXT NOT NULL, firstSeq INTEGER NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(session,request))');
  db.exec('CREATE TABLE IF NOT EXISTS ingress_approval (session TEXT, request TEXT, approval TEXT NOT NULL, PRIMARY KEY(session,request))');
  const get = db.prepare('SELECT * FROM ingress WHERE session=? AND request=?');
  const insert = db.prepare('INSERT OR IGNORE INTO ingress VALUES(?,?,?,?,?,?)');
  const mark = db.prepare('UPDATE ingress SET state=? WHERE session=? AND request=?');
  db.exec("CREATE TABLE IF NOT EXISTS video_intake_trace(session TEXT,request TEXT,channel TEXT,stage TEXT,PRIMARY KEY(session,request))");
  const trace=db.prepare("INSERT INTO video_intake_trace VALUES(?,?,?,?) ON CONFLICT(session,request) DO UPDATE SET stage=excluded.stage");
  const stage=db.prepare("UPDATE video_intake_trace SET stage=? WHERE session=? AND request=?");
  const getApproval = db.prepare('SELECT approval FROM ingress_approval WHERE session=? AND request=?');
  const insertApproval = db.prepare('INSERT INTO ingress_approval VALUES(?,?,?)');
  const recoveryRows = db.prepare("SELECT * FROM ingress WHERE session=? AND state IN ('accepted','prepared')");
  const latestRow = db.prepare('SELECT request,state FROM ingress WHERE session=? ORDER BY rowid DESC LIMIT 1');
  db.exec('CREATE TABLE IF NOT EXISTS ingress_preflight (session TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, approval TEXT NOT NULL, plan TEXT NOT NULL, PRIMARY KEY(session,request))');
  const preflightRow=db.prepare('SELECT digest,approval,plan FROM ingress_preflight WHERE session=? AND request=?');
  const savePreflight=db.prepare('INSERT INTO ingress_preflight VALUES(?,?,?,?,?) ON CONFLICT(session,request) DO UPDATE SET digest=excluded.digest,approval=excluded.approval,plan=excluded.plan');
  function preflightFor(row, approval) {
    const saved=preflightRow.get(row.session,row.request);
    return saved?.digest===row.digest&&saved.approval===approval ? JSON.parse(saved.plan) : undefined;
  }
  const inflight = new Map();
  const activeCapture = new AsyncLocalStorage();
  let disposed = false, tail = Promise.resolve();
  async function inspect(session, row) {
    row = row && get.get(row.session,row.request);
    if (disposed || !row || !['accepted','prepared'].includes(row.state) || inflight.has(keyOf(row.session,row.request))) return;
    const scope = await authority.identify(session);
    const ticketApproval = getApproval.get(row.session, row.request)?.approval;
    if (!scope || scope.workspaceId !== row.workspace ||
        (ticketApproval ? ticketApproval !== scope.approvalId : scope.nativeOrdinary) ||
        !isNativeVideoRequestId(row.request) ||
        !await ctx.sessions.flush(session)) return;
    const events = session.snapshotEvents(Math.max(row.firstSeq,session.inheritedEventCount));
    const matching = events.filter(event => userEvent(event,row));
    if (matching.length !== 1) return;
    const hit = matching[0];
    const logged = events.some(event => event.seq < hit.seq && event.type === 'agent/inbox/spliced' &&
      event.data.inserted.some(message => message.id === hit.data.id && message.source?.rpcId === row.request &&
        signature(message.content) === row.digest));
    const live=await authority.identify(session);
    if (!logged || !live || live.kind!==scope.kind || live.role!==scope.role ||
      live.workspaceId!==scope.workspaceId || live.sessionId!==scope.sessionId ||
      live.canonicalPath!==scope.canonicalPath || live.approvalId!==scope.approvalId || disposed) return;
    try {
      await accept({scope,event:hit,requestId:row.request,plan:parse(hit.data.content),preflight:preflightFor(row,ticketApproval)});
    } catch(error) {
      stage.run('registration-failed',row.session,row.request);
      throw error;
    }
    mark.run('admitted',row.session,row.request);
    stage.run('admitted',row.session,row.request);
    onActivity(session);
  }
  const schedule = (session,row) => {
    tail = tail.then(() => inspect(session,row)).catch(onError);
    return tail;
  };
  function recover(session) {
    if (!session || !authority.membership(session.id)) return;
    for (const row of recoveryRows.all(session.id)) schedule(session,row);
  }
  async function captureOwnerPrompt(request,invokeNative,{origin='native-controller-owner'}={}) {
    if (disposed || !request?.content?.length)return invokeNative();
    const plan = parse(request.content);
    if (!plan) return invokeNative();
    const current = authority.membership(request.sessionId);
    if (!current) {
      if (plan.items || ['cancel-video-task','resume-video-task','switch-local-video-task'].includes(plan.type))
        throw Error('此会话尚未获得视频工作区授权。请在 DSH 正常、未归档的原生工作区会话中提交。');
      return invokeNative();
    }
    if (plan?.forbidEgress) throw Error('视频材料未发送。当前视频理解不支持全程离线。');
    if (!isNativeVideoRequestId(request.requestId)) throw Error('未取得可登记视频任务的原生请求编号。请从 DSH 会话发送链接。');
    if (plan.policyError) throw Error(inputMessages[plan.policyError] ?? '无法登记该视频请求。');
    if (plan.items && plan.items.every(item => item.status === 'failed'))
      throw Error(inputMessages[plan.items.find(item => item.site)?.code] ?? inputMessages['unsupported-video-link']);
    const s = ctx.sessions.get(request.sessionId);
    if (s && !authority.identify(s)) throw Error('此会话的工作区、目录或会话模式未通过视频授权。');
    const k = keyOf(request.sessionId,request.requestId);
    if (activeCapture.getStore()===k)return invokeNative();
    if (inflight.has(k)) {
      if (inflight.get(k).digest !== signature(request.content)) throw Error('Video request identity conflict');
      return inflight.get(k).done;
    }
    const digest = signature(request.content);
    const exists = get.get(request.sessionId,request.requestId);
    const priorApproval = exists && getApproval.get(request.sessionId,request.requestId)?.approval;
    if (exists && (exists.digest !== digest || exists.workspace !== current.space.id ||
      (priorApproval ? priorApproval !== current.approvalId : current.nativeOrdinary))) throw Error('Video request identity conflict');
    if (!exists) {
      db.exec('BEGIN');
      try {
        insert.run(request.sessionId,request.requestId,current.space.id,s?.seq ?? 0,digest,'prepared');
        insertApproval.run(request.sessionId,request.requestId,current.approvalId);
        trace.run(request.sessionId,request.requestId,origin,'captured');
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    const done = Promise.resolve().then(async () => {
      // A verified owner has already supplied the URL, and the durable ticket binds it.
      // Resolve pending short links before acknowledging a new native turn, so mobile
      // clients receive a real request error instead of an endless false acknowledgement.
      if (prepare && s && plan.items?.some(item=>item.status==='pending') && exists?.state!=='admitted') {
        try {
          const live=await authority.identify(s);
          if(!live||live.approvalId!==current.approvalId||live.workspaceId!==current.space.id)throw Error('原会话视频授权已变化。');
          const row=get.get(request.sessionId,request.requestId);
          const prepared=preflightFor(row,current.approvalId)??await prepare(plan,live);
          const after=await authority.identify(s);
          if(disposed||!after||after.approvalId!==live.approvalId||after.workspaceId!==live.workspaceId)throw Error('原会话视频授权已变化。');
          savePreflight.run(row.session,row.request,row.digest,current.approvalId,JSON.stringify(prepared));
        } catch(error) { mark.run('rejected',request.sessionId,request.requestId);throw error; }
      }
      return activeCapture.run(k,invokeNative);
    }).then(result => {
      if (!exists || exists.state !== 'admitted') mark.run(result?.accepted === true ? 'accepted':'rejected',request.sessionId,request.requestId);
      return result;
    });
    inflight.set(k,{done,digest});
    try {return await done;}
    finally {
      inflight.delete(k);
      const live = ctx.sessions.get(request.sessionId);
      if (live) {onActivity(live);recover(live);}
    }
  }
  async function prompt(request,...rest) {
    const invoke=()=>prior.call(this,request,...rest);
    if(remotePromptAlreadyCaptured(request))return invoke();
    if(hostOwner(this.ctx?.invocation?.peer?.principal)&&!this.ctx.invocation.peer.signal?.aborted &&
      !this.ctx.invocation.signal?.aborted)return captureOwnerPrompt(request,invoke);
    if(isAgentsAnywhereOwner?.(this.ctx,request))return captureOwnerPrompt(request,invoke,{origin:'paired-aa-owner'});
    return invoke();
  }
  Object.defineProperty(prompt,'videoV2Ingress',{value:true});
  Object.defineProperty(controller,'prompt',{configurable:true,writable:true,value:prompt});
  const off = ctx.on('session/event',(session,event) => {
    if (disposed || !authority.membership(session.id)) return;
    if (event.type === 'user/message' && event.data.source?.rpcId) {
      onActivity(session);
      const row = get.get(session.id,event.data.source.rpcId);
      if (row) schedule(session,row);
    }
    if (event.type === 'turn/end') recover(session);
  },{global:true});
  return {recover,captureOwnerPrompt, latest: sessionId => latestRow.get(sessionId),
    trustedClaim(session,message) {
      const request=message?.source?.rpcId;
      if(message?.source?.kind!=='user' || !isNativeVideoRequestId(request) ||
          message.source.principal && !hostOwner(message.source.principal))return false;
      const ticket=get.get(session.id,request), live=authority.identify(session);
      return !!ticket && ticket.state!=='rejected' && !!live && ticket.workspace===live.workspaceId &&
        getApproval.get(session.id,request)?.approval===live.approvalId && ticket.digest===signature(message.content);
    }, async close() {
    disposed = true;
    off();
    if (Object.getOwnPropertyDescriptor(controller,'prompt')?.value === prompt) {
      if (descriptor) Object.defineProperty(controller,'prompt',descriptor);
      else delete controller.prompt;
    }
    await Promise.allSettled([...inflight.values()].map(x=>x.done));
    await tail;
  }};
}
