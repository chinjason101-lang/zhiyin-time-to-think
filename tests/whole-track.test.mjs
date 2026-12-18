import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ffprobePath } from '../plugin/audio/gateway/config.mjs';
import { checkedTrackResponse, selectTrack, stageTrack, verifyIndependentAudio } from '../plugin/sources/public-source.mjs';
import { materializeWholeTrack, maxTrackBytes, trackDeadlineMs } from '../plugin/sources/whole-track.mjs';
import { VideoSourceError } from '../plugin/sources/video-request.mjs';
import { abandonUnboundPilot, beginPilotMedia } from '../plugin/host/media-pilot-journal.mjs';

const buffer=Buffer.from('known media body on loopback');
const strong='"fixed-representation"';
const fixtureRoot=await realpath(tmpdir());

async function fixture(t, actions, options={}){
  const dir=await mkdtemp(join(fixtureRoot,'pilot-http-'));
  const target=join(dir,'record.media'), requests=[], traces=[], waits=[], extents=[];
  const controller=new AbortController();
  const server=createServer((req,res)=>{
    const action=actions[requests.length]??'ok';
    const range=req.headers.range;
    requests.push({range,ifRange:req.headers['if-range']});
    if(action==='head-reset'){req.socket.destroy();return;}
    if(typeof action==='number'){res.writeHead(action,{'Retry-After':'6'}).end();return;}
    const full=!range||action==='full';
    const [,start='0',end=String(buffer.length-1)]=/^bytes=(\d+)-(\d+)$/.exec(range??'')??[];
    const payload=full?buffer:buffer.subarray(Number(start),Number(end)+1);
    const headers={'Content-Type':action==='html'?'text/html':'audio/mp4','Content-Length':payload.length,
      ...(options.etag===false?{}:{ETag:action==='changed'?'"other"':options.etag??strong})};
    if(!full)headers['Content-Range']=`bytes ${action==='bad-range'?1:start}-${end}/${buffer.length}`;
    res.writeHead(full?200:206,headers);
    if(action==='body-reset'){res.flushHeaders();res.write(payload.subarray(0,4));setTimeout(()=>res.destroy(),15);return;}
    res.end(payload);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{
    server.closeAllConnections();await new Promise(done=>server.close(done));
    assert.equal(await realpath(dir),dir);assert.ok(dir.startsWith(fixtureRoot+'\\')||dir.startsWith(fixtureRoot+'/'));
    await rm(dir,{recursive:true});
  });
  const open=({range,ifRange,signal,onRequest})=>new Promise((done,fail)=>{
    onRequest?.(0);
    const req=get(`http://127.0.0.1:${server.address().port}/`,{headers:{...(range&&{Range:range}),...(ifRange&&{'If-Range':ifRange})},signal},r=>{
      try{done(checkedTrackResponse(r,range,ifRange,{signal}));}catch(error){fail(error);}
    });
    req.on('error',fail);
  });
  const outcome=materializeWholeTrack(open,produce=>stageTrack(options.disk?join(dir,'missing','record.media'):target,produce,controller.signal),{
    signal:controller.signal,limit:options.limit,authorize:options.authorize,
    ...(options.alternate&&{alternate:open}),
    onTrace(event){traces.push(event);if(options.cancel&&event.stage==='recover')controller.abort();},
    onExtent:extent=>extents.push(extent),
    wait:async ms=>{waits.push(ms);},
  });
  return {dir,target,outcome,requests,traces,waits,extents};
}

test('transient body failure can use a checked declared alternate within the one shared budget',async t=>{
  const f=await fixture(t,['ok','body-reset','ok','ok'],{alternate:true});
  await f.outcome;
  assert.equal(f.requests.length,4);
  assert.deepEqual(f.waits,[2000]);
  assert.ok(f.traces.some(event=>event.stage==='alternate-verified'));
  const broken=f.traces.find(event=>event.stage==='body'&&event.phase==='body'&&!event.complete);
  assert.deepEqual([broken.actual,broken.blocks,broken.firstBlockBytes,broken.lastBlockBytes,broken.httpComplete],[4,1,4,4,false]);
  assert.deepEqual(f.extents,[{etag:strong,bytes:buffer.length}]);
  assert.deepEqual(await readFile(f.target),buffer);
});

test('alternate identity conflict or primary refusal cannot switch to another body',async t=>{
  for(const [sequence,code,length] of [[['ok','body-reset','changed'],'media-range-identity-mismatch',3],[['ok',403],'media-http-403',2]]){
    await t.test(code,async sub=>{
      const f=await fixture(sub,sequence,{alternate:true});
      await assert.rejects(f.outcome,{code});
      assert.equal(f.requests.length,length);
      assert.deepEqual(await readdir(f.dir),[]);
    });
  }
  assert.equal(trackDeadlineMs(undefined),45*60_000);
  assert.ok(trackDeadlineMs(maxTrackBytes)>180*60_000);
});

test('multilingual YouTube audio keeps the selector and validates numeric wire itag',()=>{
  const source={site:'youtube',id:'_0uEYnd1Tl4'};
  const track=(format_id,format_note,itag='140')=>({format_id,format_note,url:`https://r1.googlevideo.com/videoplayback?id=x&itag=${itag}&xtags=fixture`,
    ext:'m4a',acodec:'mp4a.40.2',vcodec:'none',protocol:'https'});
  const metadata={id:source.id,extractor:'youtube',duration:2901,availability:'public'};
  const preferred=track('140-2','Chinese original (default)');
  const format=selectTrack({...metadata,formats:[track('140-1','English dubbed'),preferred]},source).format;
  assert.equal(format,preferred);
  assert.throws(()=>selectTrack({...metadata,formats:[track('140-2','fixture','141')]},source),{code:'site-no-supported-http-track'});
  assert.throws(()=>selectTrack({...metadata,availability:'subscriber_only',formats:[preferred]},source),{code:'site-playback-restricted'});
});

test('one probe and one closed request with a strong, weak or missing validator',async t=>{
  for(const etag of [strong,'W/"weak"',false])await t.test(String(etag),async sub=>{
    const f=await fixture(sub,[],{etag});await f.outcome;
    assert.deepEqual(await readFile(f.target),buffer);
    assert.deepEqual(f.requests,[{range:'bytes=0-0',ifRange:undefined},{range:`bytes=0-${buffer.length-1}`,ifRange:etag===strong?strong:undefined}]);
    assert.deepEqual(await readdir(f.dir),['record.media']);
  });
});

test('compatibility never treats a 200 as partial and uses the same budget',async t=>{
  for(const sequence of [['full','ok'],[416,'ok'],['ok','full','ok']])await t.test(sequence.join(' '),async sub=>{
    const f=await fixture(sub,sequence);await f.outcome;
    assert.equal(f.requests.at(-1).range,undefined);
    assert.equal(f.requests.length,sequence.length);
    assert.deepEqual(await readFile(f.target),buffer);
  });
});

test('recover headers and early body abort, always beginning at byte zero',async t=>{
  const f=await fixture(t,['head-reset','ok','body-reset',503,'ok']);await f.outcome;
  assert.deepEqual(f.waits,[2000,5000,10000]);
  assert.equal(f.requests.length,5);
  assert.ok(f.requests.slice(2).every(r=>r.range===`bytes=0-${buffer.length-1}`));
  assert.deepEqual(await readFile(f.target),buffer);
  assert.equal(f.traces.findLast(e=>e.stage==='complete').bytes,1+4+buffer.length);
});

test('stop after four body requests and preserve refusal, malformed media, cancellation and disk boundaries',async t=>{
  for(const [label,seq,opts,code,total] of [
    ['exhaustion',['ok',502,503,'body-reset',504],{},'media-unexpected-http-504',5],
    ['refusal',['ok',403],{},'media-http-403',2],['rate limit',['ok',429],{},'media-http-429',2],
    ['source refusal',['ok',567],{},'media-http-567',2],['identity',['ok','changed'],{},'media-range-identity-mismatch',2],
    ['extent',['ok','bad-range'],{},'media-range-identity-mismatch',2],['HTML',['ok','html'],{},'media-unexpected-content-type',2],
    ['cap',['ok'],{limit:8},'media-pilot-extent-out-of-scope',1],['disk',['ok','ok'],{disk:true},'ENOENT',2],
    ['cancel',['ok',503],{cancel:true},20,2],['revoked',['ok'],{authorize:(()=>{let n=0;return()=>++n===1;})()},'media-task-authorization-denied',1],
  ])await t.test(label,async sub=>{
    const f=await fixture(sub,seq,opts);
    await assert.rejects(f.outcome,error=>error.code===code);
    assert.equal(f.requests.length,total);
    assert.deepEqual(await readdir(f.dir),[]);
  });
});

test('the immutable pilot budget survives crash gaps and cleanup only removes that target',async t=>{
  const dir=await mkdtemp(join(fixtureRoot,'pilot-journal-'));
  t.after(async()=>{assert.equal(await realpath(dir),dir);await rm(dir,{recursive:true});});
  const id='b'.repeat(64),slot=join(dir,id);
  await mkdir(slot);
  const a=join(slot,'track-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.media');
  const b=join(slot,'track-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.media');
  await beginPilotMedia(slot,id,a);
  await writeFile(a,buffer);await writeFile(a+'.cccccccc-cccc-cccc-cccc-cccccccccccc.part',buffer);await writeFile(b,buffer);
  assert.equal(await abandonUnboundPilot(slot,id),true);
  assert.deepEqual(await readdir(slot),['track-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.media','whole-track-started.json']);
  await assert.rejects(beginPilotMedia(slot,id,b),{code:'EEXIST'});
  await writeFile(a,buffer);await writeFile(join(slot,'source.json'),'{}');
  assert.equal(await abandonUnboundPilot(slot,id),true);
  assert.deepEqual(await readFile(a),buffer);
});

test('three shared recoveries and one compatibility request admit at most 30 HTTP hops',async()=>{
  const trace=[];
  let transactions=0;
  const open=async({onRequest,range})=>{
    for(let hop=0;hop<=4;hop++)onRequest(hop);
    transactions++;
    if(transactions<=3)throw new VideoSourceError('media-unexpected-http-503');
    if(transactions===5){
      throw Object.assign(new VideoSourceError('media-unexpected-http-200'),{fullExtent:{total:2,etag:strong,status:200}});
    }
    return {total:2,etag:strong,length:range?1:2,status:range?206:200,stream:[Buffer.alloc(range?1:2)],close(){}};
  };
  const result=await materializeWholeTrack(open,async produce=>{
    await produce(async body=>{let n=0;for await(const block of body)n+=block.length;return n;});
    return 'verified';
  },{wait:async()=>{},onTrace:event=>trace.push(event)});
  assert.equal(result,'verified');
  const last=trace.at(-1);
  assert.deepEqual([transactions,last.probes,last.bodies,last.gets,last.redirects,last.recoveries],[6,4,2,30,24,3]);
});

test('a full body masquerading as audio fails container verification before the final link', {
  skip: (!ffprobePath || !existsSync(ffprobePath)) && 'requires ffprobe on PATH or ZHIYIN_FFPROBE_PATH',
}, async t=>{
  const dir=await mkdtemp(join(fixtureRoot,'pilot-mislabeled-'));
  t.after(async()=>{assert.equal(await realpath(dir),dir);await rm(dir,{recursive:true});});
  const target=join(dir,'bad.media');
  await assert.rejects(stageTrack(target,write=>write([Buffer.from('<html><body>login</body></html>')]),undefined,
    file=>verifyIndependentAudio(ffprobePath,file)),{code:'media-container-unverified'});
  assert.deepEqual(await readdir(dir),[]);
});
