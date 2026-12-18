import { randomInt } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { VideoSourceError } from './video-request.mjs';

export const maxTrackBytes = 384 * 1024 * 1024;
export function trackDeadlineMs(bytesHint) {
  const base=45*60_000;
  if(!Number.isSafeInteger(bytesHint)||bytesHint<1||bytesHint>maxTrackBytes)return base;
  return Math.max(base,10*60_000+Math.ceil(bytesHint*1000/(32*1024)));
}
const backoff = [2000,5000,10000];
const retryable = new Set(['ECONNRESET','EPIPE','ETIMEDOUT','EAI_AGAIN','ERR_STREAM_PREMATURE_CLOSE',
  'network-header-timeout','network-body-idle-timeout','network-dns-timeout','network-dns-temporary',
  'media-early-eof','media-unexpected-http-408','media-unexpected-http-502','media-unexpected-http-503','media-unexpected-http-504']);
const publicCodes=new Set([...retryable,'ENOTFOUND','ECONNREFUSED','CERT_HAS_EXPIRED','ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN','DEPTH_ZERO_SELF_SIGNED_CERT','UNABLE_TO_VERIFY_LEAF_SIGNATURE','ENOSPC','EACCES','EPERM','EIO','ABORT_ERR']);
const fail = code => new VideoSourceError(code);
export const boundedFault=error=>publicCodes.has(error?.code)?error.code:undefined;

export async function materializeWholeTrack(open, save, {signal, authorize, alternate, onTrace=()=>{}, onExtent=()=>{}, limit=maxTrackBytes,
  wait=(ms,signal)=>delay(ms+randomInt(0,251),undefined,{signal})}={}) {
  let recoveries=0, probes=0, bodies=0, gets=0, redirects=0, bytes=0, expected, mode='range';
  const snapshot=()=>({probes,bodies,gets,redirects,bytes,recoveries,expected:expected?.total});
  const emit=(stage,detail={})=>onTrace({stage,...snapshot(),...detail});
  async function check(){
    signal?.throwIfAborted();
    if(await authorize?.()===false)throw fail('media-task-authorization-denied');
    signal?.throwIfAborted();
  }
  let active=open, alternateConsidered=false;
  const read=async ({range,ifRange},phase, readFrom=active)=>{
    await check();
    const started=Date.now();
    let answer;
    try{
      answer=await readFrom({range,ifRange,signal,onRequest(hop){
        if(gets>=30)throw fail('media-get-budget-exhausted');
        gets++;if(hop)redirects++;
      }});
      if(answer.total>limit){answer.close();throw fail('media-pilot-extent-out-of-scope');}
      emit('headers',{phase,status:answer.status,requestBytes:answer.length,strong:!!answer.etag,headerMs:Date.now()-started});
      return answer;
    }catch(error){
      emit('headers-rejected',{phase,status:error.httpStatus??error.fullExtent?.status,code:error.code,
        fault:error.mediaFault,headerMs:Date.now()-started,retryAfterSec:error.retryAfterSec});
      throw error;
    }
  };
  const count=async function*(response,phase){
    const at=Date.now();let actual=0,complete=false;
    try{
      for await(const piece of response.stream){
        actual+=piece.length;bytes+=piece.length;
        if(bytes>4*(expected?.total??limit)+4)throw fail('media-pilot-byte-budget-exhausted');
        yield piece;
      }
      complete=true;
    }finally{
      response.close();
      emit('body',{phase,actual,complete,bodyMs:Date.now()-at,...response.bodyTrace?.()});
    }
  };
  async function retry(error,phase){
    await check();
    const code=error.mediaFault??error.code;
    if(!retryable.has(code)||recoveries>=backoff.length||(phase==='body'&&bodies>=4))throw error;
    const ms=backoff[recoveries++];
    emit('recover',{phase,code,delayMs:ms});
    await wait(ms,signal);
  }
  try{
    for(;;){
      probes++;
      try{
        const probe=await read({range:'bytes=0-0'},'probe');
        try{for await(const _ of count(probe,'probe')){/* Fully consume the one-byte proof. */}}
        finally{probe.close();}
        expected={total:probe.total,etag:probe.etag};
        break;
      }catch(error){
        if(error.code==='media-unexpected-http-200' && error.fullExtent){
          if(error.fullExtent.total>limit)throw fail('media-pilot-extent-out-of-scope');
          expected={total:error.fullExtent.total,etag:error.fullExtent.etag};mode='full';break;
        }
        if(error.code==='media-unexpected-http-416'){mode='full';break;}
        await retry(error,'probe');
      }
    }
    let last;
    while(bodies<4){
      bodies++;
      try{
        const range=mode==='range'?'bytes=0-'+(expected.total-1):undefined;
        const response=await read({range,ifRange:range?expected.etag:undefined},'body');
        try{
          if(expected&&(response.total!==expected.total||(expected.etag&&response.etag!==expected.etag)))
            throw fail('media-range-identity-mismatch');
          expected??={total:response.total,etag:response.etag};
          const result=await save(async write=>{
            if(await write(count(response,'body'))!==expected.total)throw fail('media-body-incomplete');
          });
          if(response.etag)onExtent({etag:response.etag,bytes:response.total});
          emit('complete');return result;
        }finally{response.close();}
      }catch(error){
        last=error;
        if(mode==='range'&&error.code==='media-unexpected-http-200'&&error.fullExtent){
          if(error.fullExtent.total!==expected.total||(expected.etag&&error.fullExtent.etag&&error.fullExtent.etag!==expected.etag))
            throw fail('media-range-identity-mismatch');
          mode='full';emit('compatibility',{code:error.code});continue;
        }
        await retry(error,'body');
        if(alternate&&!alternateConsidered&&mode==='range'&&expected.etag){
          // The alternate is another declared endpoint for the very same track.
          // Verify it afresh; never combine primary and alternate payloads.
          alternateConsidered=true;
          probes++;
          const proof=await read({range:'bytes=0-0'},'alternate-probe',alternate);
          try{
            if(proof.total!==expected.total||proof.etag!==expected.etag)throw fail('media-range-identity-mismatch');
            for await(const _ of count(proof,'alternate-probe')){/* Fully consume the scoped proof. */}
          }finally{proof.close();}
          active=alternate;
          emit('alternate-verified');
        }
      }
    }
    throw last??fail('media-get-budget-exhausted');
  }catch(error){
    emit('failed',{code:error instanceof VideoSourceError?error.code:boundedFault(error)??(signal?.aborted?'cancelled':'media-disk-or-finalization-failed'),fault:error.mediaFault});
    throw error;
  }
}
