import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { sha256 } from './util.mjs';

const sourceSites = Object.freeze({
  'www.bilibili.com': 'bilibili',
  'www.youtube.com': 'youtube',
  'www.douyin.com': 'douyin',
});

const metadata = Object.freeze({
  'site-metadata-unavailable': '提取器未能取得可用的元数据，底层原因尚未记录。该错误不足以判断登录态或 Cookie。',
  'site-metadata-invalid': '站点元数据响应无法解析。',
  'site-metadata-api-error': '站点接口返回业务错误，未取得可用元数据。',
  'site-metadata-timeout': '站点元数据请求超时。',
  'site-metadata-cancelled-or-timeout': '元数据提取被取消或达到时限。',
  'site-metadata-dns-unavailable': '受控域名解析失败，未通过该连接取得站点元数据。请检查本机视频取数的网络状态。',
  'site-metadata-dns-policy-denied': '域名解析结果没有通过本机网络校验，任务已停止。',
  'site-metadata-proxy-unavailable': '本机配置的代理未能建立所需连接。请检查该代理的运行和连通状态。',
  'site-metadata-connect-denied': '取数连接没有通过本机允许范围的检查，任务已停止。',
  'site-metadata-tls-unverified': '连接的 TLS 验证失败，任务已停止。',
  'site-metadata-size-limit': '元数据响应超出安全大小限制。',
  'site-extractor-unavailable': '固定版取数程序无法启动。请核查本机安装路径。',
  'site-extractor-option-rejected': '固定版取数程序不接受现有选项。',
  'site-login-required': '站点明确要求登录。请在官方页面核对访问权限；需要时可通过视频 V2 本机设置配置本站登录态。',
  'site-login-refresh-required': '站点仍要求登录。请在官方页面核对账号登录状态与作品权限。',
  'site-login-expired': '本机本站登录文件已全部过期，可通过视频 V2 本机设置替换。',
  'site-login-unavailable': '本机本站登录凭证无法用于此任务。',
  'site-extractor-cookie-required': '提取器提示与登录态相关，当前证据不足以判断凭证有效性。',
  'site-access-challenge': '站点返回验证要求，本次取数已停止。',
  'site-playback-restricted': '站点限制当前作品的访问，本次取数已停止。',
  'site-video-unavailable': '站点返回作品不可用。请在官方页面核对作品状态。',
});
const selection = Object.freeze({
  'site-single-finished-video-required': '该来源未返回单条已结束的作品。请核对作品或分 P。',
  'site-video-identity-mismatch': '返回的作品或分 P 与本任务登记的对象不一致。',
  'site-extractor-mismatch': '提取器返回了不符合当前来源的元数据。',
  'site-video-duration-out-of-scope': '媒体时长超出当前来源支持范围。',
  'site-no-formats': '元数据没有可用的媒体格式。',
  'site-no-supported-http-track': '该视频没有可用的独立音轨或受支持的完整视频格式。',
});
const transport = Object.freeze({
  'media-body-incomplete': '媒体传输不完整，本次文件未交付。',
  'media-network-incomplete': '媒体连接中断，本次文件未交付。',
  'media-unexpected-content-type': '媒体服务返回了无法使用的响应类型。',
  'media-body-exceeds-extent': '媒体正文超出了服务声明的长度。',
  'network-header-timeout': '传输阶段等待响应超时。',
  'network-body-idle-timeout': '媒体正文长时间没有进展，当前传输已停止。',
  'media-extent-out-of-scope': '媒体大小超出当前来源允许范围。',
  'media-redirect-out-of-scope': '媒体重定向超出了本机允许的范围。',
  'media-range-identity-mismatch': '媒体传输的对象发生变化。',
  'media-task-authorization-denied': '当前会话的媒体授权已变化。',
  'video-egress-forbidden': '该任务的隐私设置禁止外部取数。',
});

export function mediaFailure(task) {
  const phase = task.phases.media;
  if (phase.status !== 'failed') return;
  const site = task.url.startsWith('dsh-video-local:') ? 'local' : sourceSites[URL.parse(task.url)?.hostname] ?? 'public';
  const code = phase.error;
  const http = /^(site|media)-(?:unexpected-)?http-([45]\d{2})$/u.exec(code ?? '');
  if (http) {
    const status = Number(http[2]);
    const stage = http[1] === 'site' ? 'metadata' : 'transfer';
    const stopped = [401, 403, 412, 418, 429, 451].includes(status);
    return {site, stage, code, httpStatus: status, message: stopped
      ? '站点返回 HTTP ' + status + '，本次取数已停止。请在官方页面核对访问权限或站点状态。'
      : '站点在' + (stage === 'metadata' ? '元数据' : '媒体传输') + '阶段返回 HTTP ' + status + '。'};
  }
  if (Object.hasOwn(metadata, code)) return {site, stage:'metadata', code, message:metadata[code]};
  if (Object.hasOwn(selection, code)) return {site, stage:'format-selection', code, message:selection[code]};
  if (Object.hasOwn(transport, code)) return {site, stage:'transfer', code, message:transport[code]};
  return {site, stage:'media', code:'video-media-unavailable', message:'未取得可用媒体，当前记录不足以判断具体原因。'};
}

export function taskProgress(task) {
  const failure = mediaFailure(task);
  if (failure) return {state:'media-failed', mediaFailure:failure, nextAction:'stop-this-task-tool'};
  if (task.delivery.state === 'delivered') return {state:'complete'};
  if (task.delivery.state === 'failed') return {state:'task-finished', nextAction:'stop-this-task-tool'};
  const stage = task.phases.media.status;
  if (stage === 'ready') return {state:'media-ready'};
  return {state:stage === 'running' ? 'fetching-media' : 'awaiting-media', nextAction:'wait-for-task'};
}

export function transcriptionProgress(dataRoot,task,scope) {
  try {
    if(task.phases.l0.status==='ready'){
      const artifact=task.phases.l0.artifact;
      const bytes=readFileSync(artifact.path);
      if(sha256(bytes)!==artifact.sha256)return;
      const m=JSON.parse(bytes);
      if(m.owner?.taskId!==task.id||m.owner.sessionId!==scope.sessionId||m.owner.workspaceId!==scope.workspaceId)return;
      const ranges=m.source.analysisRanges??[{from:0,to:m.media.samples}];
      let missing=0,covered=0;
      for(const range of ranges)for(const row of m.entries){
        const n=Math.max(0,Math.min(row.to,range.to)-Math.max(row.from,range.from));
        if(['failed','missing'].includes(row.status))missing+=n;
        else covered+=n;
      }
      return {state:missing?'partial-l0':'l0-ready',coveredSamples:covered,missingSamples:missing,
        coverageMeaning:'采样区间处理状态，不能推断有声时长、语音密度或画面内容。',
        windowPrecisionEntries:m.entries.filter(r=>r.timestampPrecision==='window'||r.alignment==='uniform_estimate').length,
        repetitionAnomalyEntries:m.entries.filter(r=>Array.isArray(r.qualityFlags)&&r.qualityFlags.includes('asr_repetition_anomaly')).length};
    }
    if(!task.phases.l0.attempts)return;
    const gatewayDir=join(dataRoot,'audio','gateway');
    const path=join(gatewayDir,'bailian-daily.sqlite');
    if(!existsSync(path))return;
    const db=new DatabaseSync(path,{readOnly:true});
    let rows;
    try {
      db.exec('PRAGMA query_only=ON');
      rows=db.prepare(`SELECT state,row,json_extract(row,'$.from') AS start,json_extract(row,'$.to') AS end
        FROM attempts WHERE json_extract(row,'$.owner.taskId')=? AND json_extract(row,'$.owner.sessionId')=?
        AND json_extract(row,'$.owner.workspaceId')=? AND json_extract(row,'$.authorizationVersion')=?`)
        .all(task.id,scope.sessionId,scope.workspaceId,scope.epoch);
    }finally{db.close();}
    if(!rows.length){
      if(task.phases.l0.error==='Daily cloud authorization requires reconciliation')
        return {state:'awaiting-authorization',note:'已有音轨，未发现云端派发记录。请核对当前授权日期和云端准入状态。'};
      return;
    }
    const done=rows.filter(r=>r.state==='completed'||r.state==='terminal-unpriced');
    const unknown=rows.filter(r=>r.state==='terminal-unpriced' && !JSON.parse(r.row).reconciliation);
    const pendingRows=rows.filter(r=>r.state==='pending');
    const notSentRows=rows.filter(r=>r.state==='not-sent');
    const settledNanoCny=done.reduce((sum,r)=>{try{return sum+(JSON.parse(r.row).reconciliation?.chargedNanoCny??JSON.parse(r.row).estimateNanoCny??0);}catch{return sum;}},0);
    const reservedNanoCny=unknown.reduce((sum,r)=>sum+JSON.parse(r.row).holdNanoCny,0)+pendingRows.reduce((sum,r)=>{try{return sum+(JSON.parse(r.row).reservedNanoCny??50_000_000);}catch{return sum+50_000_000;}},0);
    const unsettledDetails=pendingRows.map(r=>{
      try{
        const parsed=JSON.parse(r.row);
        const detailPath=join(gatewayDir,'jobs',parsed.jobId,'cloud-unsettled.json');
        const detail=existsSync(detailPath)?JSON.parse(readFileSync(detailPath,'utf8')):null;
        return {jobId:parsed.jobId,fromSec:parsed.from/16000,toSec:parsed.to/16000,
          reservedNanoCny:parsed.reservedNanoCny??50_000_000,
          phase:detail?.phase??'unknown',code:detail?.code??null,
          responseBytesObserved:detail?.transport?.responseBytesObserved??null};
      }catch{return null;}
    }).filter(Boolean);
    const lastNotSentCode=notSentRows.length?(()=>{try{return JSON.parse(notSentRows.at(-1).row).notSentReason??null;}catch{return null;}})():null;
    return {state:task.phases.l0.status==='running'?'transcribing':pendingRows.length?'settlement-unknown':notSentRows.length?'network-not-sent':'paused',
      ...(unknown.length&&{unverifiedCharges:unknown.length,chargeNote:'已计入转写进度，费用单独预留待核实。'}),
      providerCompletedWindows:done.length,providerCompletedSamples:done.reduce((n,r)=>n+(r.end-r.start),0),
      settledEstimateNanoCny:settledNanoCny,
      settledUnverifiedWindows:rows.filter(r=>r.state==='incomplete-timestamps').length,
      reservedWindows:pendingRows.length+unknown.length,reservedNanoCny,
      notSentWindows:notSentRows.length,...(lastNotSentCode&&{lastNotSentCode}),
      ...(unsettledDetails.length&&{unsettledDetails})};
  }catch{return;}
}
