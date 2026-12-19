import { isAbsolute } from 'node:path';
import { videoBatchOwner, videoOwnerSchema } from './task-owner.mjs';
import { sha256, mediaIdentity, validateCanonicalSource } from './util.mjs';
const targetFields=['channel','destination','bindingRevision'];
const stages=['media','l0','result'];
const objectFields=(source,fields)=>Object.fromEntries(fields.map(key=>{
  if (typeof source?.[key]!=='string' || !source[key].trim()) throw new Error('Invalid trusted '+key);
  return [key,source[key]];
}));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const contractId=list=>sha256(JSON.stringify(list));
const copy=value=>structuredClone(value);

export class EvidenceBlocked extends Error {}

export function defineVideoDomain(defineDomain,domainTable,z) {
  const digest=z.string().regex(/^[a-f0-9]{64}$/);
  const nonempty=z.string().min(1);
  const owner=videoOwnerSchema(z);
  const target=z.object(Object.fromEntries(targetFields.map(field=>[field,nonempty]))).strict();
  const artifact=z.object({path:nonempty,sha256:digest}).strict();
  const phase=z.object({
    status:z.enum(['pending','running','ready','failed']),attempts:z.number().int().nonnegative(),
    artifact:artifact.optional(),error:nonempty.optional(),
  }).strict();
  const delivery=z.object({
    key:digest,state:z.enum(['pending','sending','delivered','uncertain','blocked','failed']),
    attempts:z.number().int().nonnegative(),receipt:nonempty.optional(),reason:nonempty.optional(),
  }).strict();
  const task=z.object({id:digest,assetId:digest.optional(),logicalAssetId:digest.optional(),
    linkIndex:z.number().int().nonnegative(),url:z.string().min(1),
    phases:z.object(Object.fromEntries(stages.map(stage=>[stage,phase]))).strict(),delivery}).strict();
  const admission=z.object({seq:z.number().int().nonnegative(),
    route:z.object({preferred:z.enum(['Cloud','Local']), effective:z.enum(['Local','Cloud']), privacy:z.enum(['local_only','policy_required']),explicitLocal:z.boolean().optional(),forceRetranscribe:z.boolean().optional()}).strict().optional(),
    selection:z.object({provider:nonempty,model:nonempty,reasoningEffort:nonempty.optional()}).strict().nullable()}).strict();
  const batch=z.object({id:digest,requestId:nonempty,owner,target,
    admission:admission.optional(),tasks:z.array(task).min(1)}).strict();
  const asset=z.object({sourceSha256:digest,processingVersion:nonempty,artifact}).strict();
  return {
    batch,asset,
    spec:defineDomain({name:'video_v2',version:1,layout:'single',
      tables:{batches:domainTable(batch),assets:domainTable(asset)}}),
  };
}

export function createQueue(domain, schemas, {maxAttempts=2}={}) {
  const batches=domain.table('batches');
  const assets=domain.table('assets');
  const activeAssets=new Map();
  let chain=Promise.resolve();
  let draining=false;
  const serialized=work=>{
    const next=chain.then(work);
    chain=next.catch(()=>{});
    return next;
  };
  const update=(batchId,taskId,change)=>serialized(()=>batches.update(batchId,data=>{
    const task=data.tasks.find(entry=>entry.id===taskId);
    if (!task) throw new Error('Unknown task');
    return schemas.batch.parse({...data,tasks:data.tasks.map(entry=>entry===task?change(copy(entry)):entry)});
  }));
  const status=(batchId,taskId)=>batches.get(batchId)?.tasks.find(row=>row.id===taskId);
  async function cancel(batchId,taskId,owner,reason='Host job cancelled') {
    read(batchId,owner);
    await update(batchId,taskId,task=>{
      if (!['pending','blocked'].includes(task.delivery.state)) return task;
      return {...task,delivery:{...task.delivery,state:'failed',reason}};
    });
  }
  async function checkArtifact(ref) {
    if (!isAbsolute(ref?.path??'') || await mediaIdentity(ref.path).catch(()=>null)!==ref.sha256) {
      throw new Error('Artifact missing or hash mismatch');
    }
    return ref;
  }
  async function submit({owner,target,requestId,links,admission,identifyAsset}) {
    return serialized(async ()=>{
      const binding=videoBatchOwner(owner);
      if(binding.kind==='ordinary'&&binding.requestId!==requestId)throw Error('Request differs from native video owner');
      const destination=objectFields(target,targetFields);
      const urls=links.map(validateCanonicalSource);
      const id=contractId(['video-batch/r1',binding.sessionId,binding.messageId]);
      const previous=batches.get(id);
      if (previous) {
        if (!equal(previous.owner,binding) || !equal(previous.target,destination) || !equal(previous.admission?.route,admission?.route) || !equal(previous.tasks.map(task=>task.url),urls)) {
          throw new Error('Replay differs from registered video batch');
        }
        return copy(previous);
      }
      const tasks=urls.map((url,linkIndex)=>{
        const idTask=contractId(['video-task/1',id,linkIndex]);
        const source=identifyAsset?.(url);
        const identity=source?{logicalAssetId:contractId(['video-logical-asset/r1',source])}:{};
        return {id:idTask,...identity,url,linkIndex,phases:Object.fromEntries(stages.map(stage=>[stage,{status:'pending',attempts:0}])),
          delivery:{key:contractId(['video-delivery/1',idTask,destination]),state:'pending',attempts:0}};
      });
      const batch=schemas.batch.parse({id,requestId,owner:binding,target:destination,...(admission?{admission}:{}),tasks});
      await batches.put(id,batch);
      return copy(batch);
    });
  }
  function read(batchId,owner) {
    const batch=batches.get(batchId);
    if (!batch || !equal(videoBatchOwner(owner),batch.owner)) throw new Error('Video batch access denied');
    return copy(batch);
  }
  async function sharedAsset({source,processingVersion,produce}) {
    await checkArtifact(source);
    const key=contractId(['video-asset/1',source.sha256,processingVersion]);
    const pending=activeAssets.get(key);
    if (pending) return {id:key,...copy(await pending)};
    const create=(async ()=>{
      const cached=assets.get(key);
      if (cached && await checkArtifact(cached.artifact).catch(()=>null)) return cached;
      const artifact=await checkArtifact(await produce());
      const row=schemas.asset.parse({sourceSha256:source.sha256,processingVersion,artifact});
      await assets.put(key,row);
      return row;
    })();
    activeAssets.set(key,create);
    try {return {id:key,...copy(await create)};}
    finally {activeAssets.delete(key);}
  }
  async function recover() {
    if (draining) throw new Error('Cannot recover an active queue');
    const outcomes=[];
    for (const [batchId,batch] of batches.entries()) {
      for (const task of batch.tasks) {
        if (task.delivery.state==='delivered') continue;
        const next=copy(task);
        if (next.delivery.state==='sending') {
          next.delivery.state='uncertain';
          next.delivery.reason='Process ended before delivery receipt was recorded';
        }
        let bad=false;
        for (const stage of stages) {
          const phase=next.phases[stage];
          bad ||= phase.status==='ready' && !await checkArtifact(phase.artifact).catch(()=>null);
          if (bad) next.phases[stage]={status:'pending',attempts:0,error:'Upstream artifact missing or changed'};
          else if (phase.status==='running') next.phases[stage]={
            status:phase.attempts<maxAttempts?'pending':'failed',attempts:phase.attempts,error:'Interrupted phase',
          };
        }
        if (next.phases.media.status!=='ready') delete next.assetId;
        if (bad && next.delivery.state==='blocked') {
          next.delivery={key:next.delivery.key,state:'pending',attempts:next.delivery.attempts};
        }
        if (!equal(task,next)) {
          await update(batchId,task.id,()=>next);
          outcomes.push(task.id);
        }
      }
    }
    return outcomes;
  }
  async function runNext(processors,signal,selection) {
    if (draining) return null;
    draining=true;
    try {
      for (const [,batch] of batches.entries()) {
        if (selection && batch.id!==selection.batchId) continue;
        for (const original of batch.tasks) {
          if (selection && original.id!==selection.taskId) continue;
          if (original.delivery.state!=='pending' || original.phases.result.status==='ready') continue;
          for (const stage of stages) {
            // A continuation may reuse the original ASR job while its report
            // is delivered as a separate request in the invoking conversation.
            if(stage==='result' && selection?.audioOnly)return {batchId:batch.id,taskId:original.id,status:'audio-ready'};
            signal?.throwIfAborted();
            const task=status(batch.id,original.id);
            const phase=task.phases[stage];
            if (phase.status==='ready') continue;
            if (phase.status==='running' || phase.status==='failed' || phase.attempts>=maxAttempts) break;
            const attempts=phase.attempts+1;
            const save=(next,assetId)=>update(batch.id,task.id,data=>({
              ...data,...(assetId?{assetId}:{}),phases:{...data.phases,[stage]:next},
            }));
            await save({status:'running',attempts});
            let artifact, assetId;
            try {
              const output=await processors[stage]({task:copy(task),owner:copy(batch.owner),signal,sharedAsset});
              artifact=await checkArtifact(output.artifact??output);
              if (stage==='media' && output.id) {
                if (!equal(assets.get(output.id)?.artifact,artifact)) throw new EvidenceBlocked('Media asset association is invalid');
                assetId=output.id;
              }
              signal?.throwIfAborted();
            } catch (error) {
              await save({status:!(error instanceof EvidenceBlocked) && attempts<maxAttempts?'pending':'failed',attempts,
                error:String(error.message||error).slice(0,400)});
              return {batchId:batch.id,taskId:task.id,stage,status:'failed-attempt'};
            }
            await save({status:'ready',attempts,artifact},assetId);
          }
          if (status(batch.id,original.id).phases.result.status==='ready') {
            return {batchId:batch.id,taskId:original.id,status:'ready'};
          }
        }
      }
      return null;
    } finally {draining=false;}
  }
  async function deliver(batchId,taskId,owner,channel) {
    const attempt=await serialized(async ()=>{
      const batch=read(batchId,owner);
      const task=batch.tasks.find(row=>row.id===taskId);
      if (!task || task.phases.result.status!=='ready') throw new Error('Result not ready');
      const delivery=task.delivery;
      const persist=next=>batches.update(batchId,row=>schemas.batch.parse({...row,tasks:row.tasks.map(entry=>
        entry.id===taskId?{...entry,delivery:next}:entry)}));
      const finish=async next=>{await persist(next);return {finished:next};};
      if (!['pending','uncertain','blocked'].includes(delivery.state)) return {finished:delivery};
      if (delivery.state==='uncertain') {
        const observed=await channel.lookup(delivery.key,batch.target).catch(()=>({state:'unknown'}));
        if (observed.state==='delivered' && observed.receipt) return finish({...delivery,state:'delivered',receipt:observed.receipt});
        if (observed.state!=='missing') return {finished:delivery};
      }
      if (!equal(await channel.resolveTarget(batch.owner),batch.target)) {
        return finish({...delivery,state:'blocked',reason:'Original binding is unavailable or changed'});
      }
      if (delivery.attempts>=maxAttempts) return finish({...delivery,state:'failed',reason:'Delivery retry limit'});
      for (const stage of stages) {
        if (!await checkArtifact(task.phases[stage].artifact).catch(()=>null)) {
          return finish({...delivery,state:'blocked',reason:stage+' artifact missing or changed'});
        }
      }
      const started={key:delivery.key,state:'sending',attempts:delivery.attempts+1};
      await persist(started);
      return {started,artifact:task.phases.result.artifact,target:batch.target};
    });
    if (attempt.finished) return attempt.finished;
    const {started,artifact,target}=attempt;
    let next;
    try {
      const result=await channel.send({key:started.key,artifact,target});
      if (result.state==='delivered' && result.receipt) next={...started,state:'delivered',receipt:result.receipt};
      else if (result.state==='retryable') next={...started,state:'pending',reason:result.reason??'Channel deferred'};
      else next={...started,state:'uncertain',reason:'No confirmed receipt'};
    } catch {
      next={...started,state:'uncertain',reason:'Transport outcome unknown'};
    }
    await update(batchId,taskId,task=>({...task,delivery:next}));
    return copy(next);
  }
  async function reopenSettledAudio(batchId,taskId,owner) {
    const original=read(batchId,owner).tasks.find(task=>task.id===taskId);
    if(!original||original.delivery.state!=='pending')throw new Error('Only pending audio can resume after settlement');
    await update(batchId,taskId,task=>{
      const l0=task.phases.l0;
      if(l0.status==='ready')return task;
      if(l0.status==='running')throw new Error('Audio attempt is still active');
      return {...task,phases:{...task.phases,l0:{status:'pending',attempts:Math.min(l0.attempts,maxAttempts-1)}}};
    });
  }
  async function pauseContinuation(batchId,taskId,owner,reason) {
    read(batchId,owner);
    await update(batchId,taskId,task=>{
      const l0=task.phases.l0;
      if(l0.status!=='pending')return task;
      return {...task,phases:{...task.phases,l0:{...l0,status:'failed',error:reason}}};
    });
  }
  async function reopenSettledResult(batchId,taskId,owner) {
    const original=read(batchId,owner).tasks.find(task=>task.id===taskId);
    if(!original||original.delivery.state!=='pending'||original.phases.l0.status!=='ready')throw Error('No pending L2');
    await update(batchId,taskId,task=>{
      const result=task.phases.result;
      if(result.status==='running'||result.status==='ready')throw Error('L2 phase already active or complete');
      return {...task,phases:{...task.phases,result:{status:'pending',attempts:Math.min(result.attempts,maxAttempts-1)}}};
    });
  }
  async function reopenUnstartedSource(batchId,taskId,owner,reason='site-extractor-unavailable') {
    read(batchId,owner);
    await update(batchId,taskId,task=>{
      if(task.delivery.state!=='pending'||task.phases.media.status!=='failed'||
         !['site-extractor-unavailable','media-unexpected-http-200'].includes(reason)||task.phases.media.error!==reason||
         task.phases.l0.attempts!==0||task.phases.result.attempts!==0||task.delivery.attempts!==0||
         (reason==='media-unexpected-http-200'&&task.phases.media.attempts!==1))
        throw new Error('Media request is not eligible for the reviewed pre-ASR retry');
      return {...task,phases:{...task.phases,media:{status:'pending',attempts:Math.min(task.phases.media.attempts,maxAttempts-1)}}};
    });
  }
  return {submit,read,recover,runNext,deliver,sharedAsset,cancel,reopenSettledAudio,reopenSettledResult,reopenUnstartedSource,pauseContinuation};
}
