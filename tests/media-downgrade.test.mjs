import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, get } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkedTrackResponse, materializeCompleteTrack } from '../plugin/sources/public-source.mjs';

const bytes=Buffer.from('fixture-media-content');
const etag='"fixture-1"';
const sha=buffer=>createHash('sha256').update(buffer).digest('hex');

async function materialize(t,{segment=2,probeFull=false,segmentEtag=etag,fullEtag=etag,fullMode='normal',badRange=false,deny,abort=false}={}){
  const dir=await mkdtemp(join(tmpdir(),'media-downgrade-'));
  const target=join(dir,'asset.media');
  const calls=[],trace=[];
  const controller=new AbortController();
  let ranges=0;
  const server=createServer((req,res)=>{
    const {range,'if-range':condition}=req.headers;
    calls.push({range,condition});
    const headers={'Content-Type':'audio/mp4',ETag:etag};
    if(range){
      const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(range);
      const start=Number(a),end=Math.min(Number(b),bytes.length-1);
      const probe=range==='bytes=0-0';
      if((probe&&probeFull)||(!probe&&++ranges===segment)){
        if(deny){res.writeHead(deny).end();return;}
        res.writeHead(200,{...headers,ETag:segmentEtag,'Content-Length':bytes.length}).end(bytes);return;
      }
      res.writeHead(206,{...headers,'Content-Length':end-start+1,
        'Content-Range':`bytes ${badRange&&!probe?start+1:start}-${end}/${bytes.length}`}).end(bytes.subarray(start,end+1));
    }else{
      const h={...headers,ETag:fullEtag,'Content-Length':fullMode==='oversize'?400*1024*1024:bytes.length};
      if(fullMode==='html')h['Content-Type']='text/html';
      res.writeHead(200,h);
      if(fullMode==='truncated'){res.write(bytes.subarray(0,4));setTimeout(()=>res.destroy(),10);return;}
      res.end(bytes);
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));await rm(dir,{recursive:true});});
  const open=({range,ifRange,signal})=>new Promise((done,fail)=>{
    const req=get(`http://127.0.0.1:${server.address().port}/`,{headers:{...(range&&{Range:range}),...(ifRange&&{'If-Range':ifRange})},signal},r=>{
      try{done(checkedTrackResponse(r,range,ifRange,{signal}));}catch(error){fail(error);}
    });
    req.on('error',fail);
  });
  const outcome=materializeCompleteTrack(open,target,{blockSize:5,signal:controller.signal,onTransfer:event=>{
    trace.push(event);
    if(abort&&event.stage==='full-fallback')controller.abort();
  }});
  return {dir,target,calls,trace,outcome};
}

test('late and first segment 200 create one independent verified full asset',async t=>{
  for(const segment of [1,3])await t.test('segment '+segment,async sub=>{
    const x=await materialize(sub,{segment});
    const asset=await x.outcome;
    assert.equal(asset.sha256,sha(bytes));
    assert.deepEqual(await readFile(x.target),bytes);
    assert.deepEqual(await readdir(x.dir),['asset.media']);
    assert.equal(x.calls.filter(c=>!c.range).length,1);
    assert.equal(x.calls.filter(c=>c.condition===etag).length,segment);
    assert.deepEqual(x.trace.map(v=>v.stage),['range-body-200','full-fallback','full-fallback-verified']);
  });
});

test('initial 200 uses ordinary full transfer',async t=>{
  const x=await materialize(t,{probeFull:true});
  assert.equal((await x.outcome).sha256,sha(bytes));
  assert.deepEqual(x.calls.map(c=>c.range),['bytes=0-0',undefined]);
});

test('identity, invalid content and cancellation publish no media and leave no partial file',async t=>{
  for(const [name,options,expected,fulls] of [
    ['changed ETag in rejected segment',{segmentEtag:'"another"'},'media-range-identity-mismatch',0],
    ['changed ETag in full response',{fullEtag:'"another"'},'media-range-identity-mismatch',1],
    ['HTML',{fullMode:'html'},'media-unexpected-content-type',1],
    ['over limit',{fullMode:'oversize'},'media-extent-out-of-scope',1],
    ['truncated',{fullMode:'truncated'},'media-network-incomplete',1],
    ['wrong 206 extent',{badRange:true},'media-range-identity-mismatch',0],
    ['denied',{deny:403},'media-http-403',0],
    ['rate limited',{deny:429},'media-http-429',0],
    ['cancelled',{abort:true},20,0],
  ])await t.test(name,async sub=>{
    const x=await materialize(sub,options);
    await assert.rejects(x.outcome,error=>error.code===expected);
    assert.deepEqual(await readdir(x.dir),[]);
    assert.equal(x.calls.filter(c=>!c.range).length,fulls);
  });
});

test('no-ETag immutable chunked transfer chunks cleanly and rejects Last-Modified drift',async t=>{
  async function runNoEtag(sub,{immutableRangeBytes,driftAtSegment=0}={}){
    const dir=await mkdtemp(join(tmpdir(),'media-noetag-'));
    const target=join(dir,'asset.media');
    const calls=[];
    let ranges=0;
    const server=createServer((req,res)=>{
      const {range}=req.headers;
      calls.push({range,ifRange:req.headers['if-range']});
      const [,a,b]=/^bytes=(\d+)-(\d+)$/.exec(range);
      const start=Number(a),end=Math.min(Number(b),bytes.length-1);
      const probe=range==='bytes=0-0';
      if(!probe)ranges++;
      const lm=driftAtSegment&&ranges===driftAtSegment
        ?'Sat, 12 Dec 2026 06:13:31 GMT'
        :'Fri, 11 Dec 2026 06:13:31 GMT';
      res.writeHead(206,{'Content-Type':'audio/mp4','Last-Modified':lm,'Content-Length':end-start+1,
        'Content-Range':`bytes ${start}-${end}/${bytes.length}`}).end(bytes.subarray(start,end+1));
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    sub.after(async()=>{server.closeAllConnections();await new Promise(done=>server.close(done));await rm(dir,{recursive:true});});
    const open=({range,ifRange,signal})=>new Promise((done,fail)=>{
      const req=get(`http://127.0.0.1:${server.address().port}/`,{headers:{...(range&&{Range:range}),...(ifRange&&{'If-Range':ifRange})},signal},r=>{
        try{done(checkedTrackResponse(r,range,ifRange,{signal}));}catch(error){fail(error);}
      });
      req.on('error',fail);
    });
    const outcome=materializeCompleteTrack(open,target,{blockSize:5,immutableRangeBytes});
    return {dir,target,calls,outcome};
  }

  await t.test('without immutableRangeBytes keeps single full-range request',async sub=>{
    const x=await runNoEtag(sub);
    const asset=await x.outcome;
    assert.equal(asset.sha256,sha(bytes));
    assert.deepEqual(x.calls.map(c=>c.range),['bytes=0-0',`bytes=0-${bytes.length-1}`]);
  });

  await t.test('with matching immutableRangeBytes chunks at blockSize',async sub=>{
    const x=await runNoEtag(sub,{immutableRangeBytes:bytes.length});
    const asset=await x.outcome;
    assert.equal(asset.sha256,sha(bytes));
    assert.deepEqual(await readFile(x.target),bytes);
    assert.ok(x.calls.length>2);
    assert.equal(x.calls[1].range,'bytes=0-4');
    assert.ok(x.calls.every(c=>c.ifRange===undefined));
  });

  await t.test('rejects Last-Modified drift mid-transfer and leaves no partial file',async sub=>{
    const x=await runNoEtag(sub,{immutableRangeBytes:bytes.length,driftAtSegment:2});
    await assert.rejects(x.outcome,error=>error.code==='media-range-identity-mismatch');
    assert.deepEqual(await readdir(x.dir),[]);
  });
});
