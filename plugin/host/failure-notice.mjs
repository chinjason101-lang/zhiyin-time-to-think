import { randomUUID, createHash } from 'node:crypto';

const kind='dsh-video-v2-failure';
export const isVideoFailureNotice = message => message?.source?.kind===kind && message.source.form==='notice';

function formatClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatCny(nanoCny) {
  if (!Number.isFinite(nanoCny) || nanoCny < 0) return '¥0.000';
  return '¥' + (nanoCny / 1_000_000_000).toFixed(4).replace(/0$/, '');
}

export function failureNotice(task, context) {
  if (task.delivery.state!=='pending') return;
  const phase=['media','l0','result'].find(stage=>task.phases[stage].status==='failed');
  if (!phase) return;
  const {attempts,error}=task.phases[phase];
  const id=task.id.slice(0,10);
  let text;
  if(phase==='media'){
    const reason=error==='site-proxy-configuration-invalid' ? '代理端口未正确设置，请让安装助手核对知音配置文件中的代理端口并重启 DSH。' :
      error==='network-private-address' ? '媒体地址解析到了保留网段。请让安装助手检查本机 DNS 或知音代理设置后重试。' :
      error==='site-http-412' ? '站点在读取元数据时返回 HTTP 412，请核对网络分流和站点访问状态。' :
      /^media-(?:unexpected-http-200|range-identity-mismatch|body-incomplete|network-incomplete)$/.test(error??'')
      ? '下载响应未通过完整性或身份检查。'
      : /^media-http-(?:401|403|412|418|429|451|567)$/.test(error??'') ? '来源拒绝或限制了访问。'
      : error==='site-metadata-dns-policy-denied' ? '域名解析命中保留/私有网段（如代理 TUN Fake-IP），已被 SSRF 防护拦截。'
      : error==='site-metadata-proxy-unavailable' ? '本机代理端口未能连通。'
      : '未能取得可用媒体。';
    text=`视频 ${id} 获取失败。${reason}尚未开始转写，${error==='media-http-429'?'请按来源提示等待。':'可检查网络/来源后再试。'}`;
  }else if(phase==='l0'){
    if(context?.localRoute)return {phase,attempts,text:'本地转写暂停，未切换到云端。请关闭占用大量内存的程序并检查本地 ASR 安装，再重发同一链接。若仍失败，可明确要求用本地 ASR 重新处理。'};
    const pending=/settlement pending|requires reconciliation|awaits offline/i.test(error??'') ||
      context?.transcription?.state==='settlement-unknown';
    const notSent=/cloud-network-not-sent/i.test(error??'') || context?.transcription?.state==='network-not-sent';
    const headline=error?.includes('cloud-overlap-protected') ? '此段音频有待核实的云端记录。可指定本地转写，或确认费用后明确要求重新处理。' : pending
      ? `视频 ${id} 转写已暂停，需先核对结算。已取得媒体，请暂勿重复提交。`
      : notSent
        ? `视频 ${id} 转写已暂停（网络连接在建连前失败，确认未产生本片云端扣费）。已取得媒体，无需重新下载。`
        : `视频 ${id} 转写未完成。已取得媒体，请先查看任务状态再决定是否续办。`;
    if (context) {
      const tr = context.transcription;
      const lines = [headline];
      if (tr) {
        const doneMin = formatClock((tr.providerCompletedSamples ?? 0) / 16000);
        lines.push(`- 已保全资产：原始音轨已保存；已完成云端切片 ${tr.providerCompletedWindows ?? 0} 片（约 ${doneMin}），已结算估算 ${formatCny(tr.settledEstimateNanoCny ?? 0)}。`);
        if (pending && tr.reservedWindows > 0) {
          const item = tr.unsettledDetails?.[0];
          const detail = item
            ? `区间 ${formatClock(item.fromSec)}–${formatClock(item.toSec)}，阶段 ${item.phase}${item.code ? '/' + item.code : ''}${item.responseBytesObserved ? `，已收响应 ${item.responseBytesObserved} B` : ''}`
            : `${tr.reservedWindows} 片状态未知`;
          lines.push(`- 费用与暂停原因：结算未知（${detail}），已预留日预算上限 ${formatCny(tr.reservedNanoCny ?? 0)} 并触发防重复扣费保护。`);
        } else if (notSent) {
          lines.push(`- 费用与暂停原因：建连前失败（${tr.lastNotSentCode ?? 'network-unreachable'}），确认未发出请求字节、未产生本片费用（¥0.00），未触发计费熔断。`);
        }
      } else {
        lines.push('- 已保全资产：原始音轨已保存，无需重新下载。');
      }
      const recoverCmd = context.recoverScriptPath
        ? `powershell -ExecutionPolicy Bypass -File "${context.recoverScriptPath}"${context.dshHome ? ` -DshHome "${context.dshHome}"` : ''} -Status`
        : 'scripts\\recover-task.ps1 -Status';
      const actions = [];
      if (pending) {
        actions.push(`1. 继续云端 ASR：先运行 \`${recoverCmd}\`（只读查看）核对百炼账单，确认扣费状态并经您明确授权完成受控核销后，再在本会话发送「继续视频任务 ${task.id}」（将从已完成切片继续，不重下、不重转已完成片段）。`);
      } else {
        actions.push(`1. 继续云端 ASR：网络恢复后直接在本会话发送「继续视频任务 ${task.id}」（自动复用已保全音轨与已完成切片）。`);
      }
      if (context.localAsrReady) {
        actions.push(`2. 改用本地 ASR：直接在本会话发送「改用本地继续视频任务 ${task.id}」，复用已保全音轨进行本地转写（0 云端费用，原有云端账本与证据完整保留）。`);
      } else {
        actions.push('2. 改用本地 ASR：当前未配置本地 ASR；如需离线转写可按文档安装本地 ASR 组件后再复用音轨。');
      }
      actions.push(`3. 暂时搁置或取消：当前资产已保全且不产生新费用；如需终止任务可发送「取消视频任务 ${task.id}」。`);
      lines.push('- 可选后续操作：\n' + actions.join('\n'));
      text = lines.join('\n');
    } else {
      text = headline;
    }
  }else{
    text=error?.startsWith('video-report-visual-')?`视频 ${id} 所需画面未能核实，未完成视觉报告。已保留转写和原始时间轴。`:
      error==='video-report-no-recognizable-words'?`视频 ${id} 的所选范围没有可用的转写文字。已保留识别区间和完整时间轴。`:
      /awaits settlement/.test(error??'')?`视频 ${id} 的报告回执待核对。转写已保留，请暂勿重复提交。`:
      `视频 ${id} 报告未完成。转写已保留，可先查看任务状态。`;
  }
  return {phase,attempts,text};
}

export function admissionFailureText(plan) {
  const failed=plan?.items?.filter(item=>item.status==='failed')??[];
  const reasons={
    'share-video-id-mismatch':'分享标题中的 BV 号与短链实际跳转的视频不一致，请重新复制目标视频的完整播放页链接。',
    'share-redirect-out-of-scope':'短链跳转到不支持或无法确认的视频地址，请复制完整播放页链接。',
    'share-redirect-missing':'短链没有返回可用的视频跳转地址，请复制完整播放页链接。',
    'share-network-unavailable':'短链网络访问失败，请检查网络或复制完整播放页链接。',
    'share-resolution-failed':'短链解析失败，请复制完整播放页链接。',
    'source-not-released':'该来源尚未在当前工作区启用。',
    'video-egress-forbidden':'当前指令禁止联网，未解析网络短链。',
    'ambiguous-video-link':'视频地址中的身份或分 P 参数冲突，请重新复制。',
    'unsupported-video-link':'视频链接格式暂不支持，请复制完整播放页链接。',
  };
  const codes=[...new Set(failed.map(item=>item.code))];
  const messages=codes.map(code=>reasons[code]??(/^share-http-[0-9]{3}$/.test(code??'')?'来源拒绝或限制短链访问。':'未能确认该视频来源，请检查链接。'));
  const prefix=plan?.links?.length&&plan.route?.route!=='Blocked'?`有 ${failed.length} 条链接未受理，其余已确认链接继续按原任务处理。`:'视频请求未能受理；没有开始媒体下载、ASR 或报告生成。';
  const hint=plan?.explicitLocal?'请先安装并验证本地 ASR，再重启 DSH。不会自动改用云端。':
    '请打开知音设置，在本机配置百炼北京 API Key、工作空间和每日预算，或安装本地 ASR 后重启 DSH。不要把密钥发进聊天。';
  return prefix+' '+(messages.length?messages.join(' '):hint);
}

export function missingRecoveryReferenceNotice({
  assistantText = '',
  recoverStatusCmd = '',
  taskId = '',
  ambiguousTaskIds = [],
  localAsrReady = false,
} = {}) {
  if (!recoverStatusCmd) return null;
  const text = String(assistantText ?? '');
  const candidates = Array.isArray(ambiguousTaskIds)
    ? [...new Set(ambiguousTaskIds.filter(id => typeof id === 'string' && /^[0-9a-f]{64}$/i.test(id)).map(id => id.toLowerCase()))]
    : [];
  const resolvedTaskId = typeof taskId === 'string' && /^[0-9a-f]{64}$/i.test(taskId) ? taskId.toLowerCase() : '';
  const hasCmd = text.includes(recoverStatusCmd);
  const hasReadOnlyScope = /只读/.test(text);
  const hasUserReconcileBoundary = /核销/.test(text) && (
    /(?:亲自|人工|用户|您|明确|显式).{0,24}(?:确认|授权)/.test(text) ||
    /(?:不可|不得|严禁|不能|切勿|不要).{0,16}(?:代|自动|擅自).{0,10}核销/.test(text)
  );
  const hasAuthBoundary = hasReadOnlyScope && hasUserReconcileBoundary;

  const stripSwitchLocalPrefix = value => value.replace(/(?:改用|切换(?:到|为)?)\s*本地(?:\s*ASR)?\s*继续视频任务/giu, '');
  const textWithoutLocalSwitch = stripSwitchLocalPrefix(text);

  if (resolvedTaskId) {
    const resumeCmd = `继续视频任务 ${resolvedTaskId}`;
    const switchLocalCmd = `改用本地继续视频任务 ${resolvedTaskId}`;
    const hasResumeCmd = textWithoutLocalSwitch.includes(resumeCmd);
    const hasSwitchLocalCmd = !localAsrReady || text.includes(switchLocalCmd);
    if (hasCmd && hasResumeCmd && hasSwitchLocalCmd && hasAuthBoundary) return null;
    const lines = [
      '【程序原样附注｜完整恢复指令】检测到上一条回复缺少完整可执行恢复指令或授权边界说明，以下为可直接执行的原始信息：',
      `- 只读核对状态（Agent 可执行只读状态检查，严禁代确认费用核销）：\`${recoverStatusCmd}\``,
      `- 核对账单并经您亲自确认受控核销后继续云端：\`${resumeCmd}\``,
    ];
    if (localAsrReady) {
      lines.push(`- 或改用本地 ASR 零云费复用已保全音轨：\`${switchLocalCmd}\``);
    }
    lines.push('- 授权边界：只读状态检查可由 Agent 执行；实际费用核销（-Reconcile -ConfirmReconcile）必须由您核对服务商账单后亲自确认，Agent 不得擅自核销。');
    return lines.join('\n');
  }

  if (candidates.length > 1) {
    const hasAllCandidates = candidates.every(id => text.includes(id));
    const hasSelectionPrompt = /(?:多个|选择|指定|确认.{0,6}(?:哪|任务))/.test(text);
    const hasResumeFormat = /继续视频任务/.test(textWithoutLocalSwitch);
    const hasSwitchLocalFormat = !localAsrReady || /改用本地继续视频任务/.test(text);
    const resumePickedCount = candidates.filter(id => textWithoutLocalSwitch.includes(`继续视频任务 ${id}`)).length;
    const localPickedCount = candidates.filter(id => text.includes(`改用本地继续视频任务 ${id}`)).length;
    const autoPickedSubset = (resumePickedCount > 0 && resumePickedCount < candidates.length) ||
      (localPickedCount > 0 && localPickedCount < candidates.length);
    if (hasCmd && hasAllCandidates && hasSelectionPrompt && hasResumeFormat && hasSwitchLocalFormat && hasAuthBoundary && !autoPickedSubset) return null;
    const lines = [
      `【程序原样附注｜多暂停任务恢复指引】当前会话存在 ${candidates.length} 个符合条件的暂停任务且尚未明确指定，程序不自动选择任一任务；请先确认目标任务：`,
      `- 只读核对状态（Agent 可执行只读状态检查，严禁代确认费用核销）：\`${recoverStatusCmd}\``,
      '- 当前会话可恢复暂停任务列表（请明确指定完整 64 位任务 ID）：',
      ...candidates.map(id => `  - \`${id}\``),
      '- 明确指定任务后可执行：',
      '  - 核对账单并经您亲自确认受控核销后继续云端：`继续视频任务 <完整64位任务ID>`',
    ];
    if (localAsrReady) {
      lines.push('  - 或改用本地 ASR 零云费复用已保全音轨：`改用本地继续视频任务 <完整64位任务ID>`');
    }
    lines.push('- 授权边界：只读状态检查可由 Agent 执行；实际费用核销（-Reconcile -ConfirmReconcile）必须由您核对服务商账单后亲自确认，Agent 不得擅自核销。');
    return lines.join('\n');
  }

  if (hasCmd && hasAuthBoundary) return null;
  return [
    '【程序原样附注｜只读恢复指令】检测到上一条回复缺少完整只读恢复命令或授权边界说明（当前会话无唯一待续办暂停任务，未自动生成具体任务续办指令）：',
    `- 只读核对状态（Agent 可执行只读状态检查，严禁代确认费用核销）：\`${recoverStatusCmd}\``,
    '- 授权边界：只读状态检查可由 Agent 执行；实际费用核销（-Reconcile -ConfirmReconcile）必须由您核对服务商账单后亲自确认，Agent 不得擅自核销。',
  ].join('\n');
}

export function createFailureNotices(ctx,db) {
  db.exec(`CREATE TABLE IF NOT EXISTS video_failure_notice(task TEXT, phase TEXT, attempt INTEGER,
    session TEXT NOT NULL, message TEXT NOT NULL, firstseq INTEGER NOT NULL, receipt INTEGER,
    PRIMARY KEY(task,phase,attempt))`);
  const claim=db.prepare('INSERT OR IGNORE INTO video_failure_notice(task,phase,attempt,session,message,firstseq) VALUES(?,?,?,?,?,?)');
  const find=db.prepare('SELECT * FROM video_failure_notice WHERE task=? AND phase=? AND attempt=?');
  const complete=db.prepare('UPDATE video_failure_notice SET receipt=? WHERE task=? AND phase=? AND attempt=? AND message=?');
  const publish=async ({agent,key,notice,live})=>{
    if(!notice||!live()||ctx.agents.get(agent.id)!==agent)return;
    const {phase,attempts,text}=notice, id=randomUUID(), session=agent.session;
    const created=claim.run(key,phase,attempts,session.id,id,session.seq).changes;
    const row=find.get(key,phase,attempts);
    if(row.session!==session.id||row.receipt!==null||!live())return;
    if(created){
      // A native context row has an explicit plugin source and never enters the agent inbox.
      session.append('user/message',{id,role:'user',source:{kind,form:'notice',summary:text},content:[{type:'text',text}]}, {surfaceOp:'append'});
    }
    if(!await ctx.sessions.flush(session))return;
    const event=session.snapshotEvents(Math.max(row.firstseq,session.inheritedEventCount)).find(e=>e.type==='user/message'&&
      e.data.id===row.message&&isVideoFailureNotice(e.data));
    if(event)complete.run(event.seq,key,phase,attempts,row.message);
  };
  const send=({agent,task,context,live})=>publish({agent,key:task.id,notice:failureNotice(task,context),live});
  send.operation=({agent,id,text,live})=>publish({agent,key:id,notice:{phase:'operation',attempts:1,text},live});
  send.admission=({agent,requestId,plan,live})=>publish({agent,key:createHash('sha256').update(JSON.stringify(['video-admission-notice/1',agent.id,requestId])).digest('hex'),notice:{phase:'admission',attempts:1,text:admissionFailureText(plan)},live});
  send.recoveryReference=({agent,key,text,live})=>publish({agent,key:createHash('sha256').update(JSON.stringify(['video-recovery-ref/1',agent.id,key])).digest('hex'),notice:{phase:'recovery-ref',attempts:1,text},live});
  return send;
}
