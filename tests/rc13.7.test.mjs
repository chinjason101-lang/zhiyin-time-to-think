import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ffmpegPath, ffprobePath } from '../plugin/audio/gateway/config.mjs';
import { buildManifest } from '../plugin/audio/l0.mjs';
import { artifact, sha256 } from '../plugin/host/util.mjs';
import { anchoredTranscript, videoQuestion, prepareReportEvidence } from '../plugin/host/visual-request.mjs';
import { requestVideos } from '../plugin/sources/video-request.mjs';
import { observationCandidates, chooseObservation } from '../plugin/host/visual-choice.mjs';
import { selectTrack, selectVisualTrack } from '../plugin/sources/public-source.mjs';
import { createVisualAssets, segmentWindow } from '../plugin/sources/visual-asset.mjs';
import { installVideoTools } from '../plugin/host/tools.mjs';

const run = promisify(execFile);
const bins = { ffmpeg:ffmpegPath, ffprobe:ffprobePath };
const root = tmpdir();
const fixtureDir = process.env.ZHIYIN_TEST_MEDIA_FIXTURES || '';
const hasFfmpeg = Boolean(ffmpegPath && ffprobePath && existsSync(ffmpegPath) && existsSync(ffprobePath));
const hasExternalFixtures = Boolean(fixtureDir && hasFfmpeg &&
  existsSync(join(fixtureDir, 'bilibili.json')) && existsSync(join(fixtureDir, 'youtube.json')) &&
  existsSync(join(fixtureDir, 'bili-window.mp4')) && existsSync(join(fixtureDir, 'youtube-19s.mp4')));
const hasMediaFixtures = hasFfmpeg;
const content = text => [{type:'text',text}];
const question = text => videoQuestion(content(text),{inlineReport:true});
const chosen = {provider:'loopback',model:'vision'};
const signal = new AbortController().signal;
const check = async () => {};
const agent = {id:'session-'+randomUUID(),model:{current:()=>chosen}};
const sitePolicy = { allowImages:true, sites:['bilibili','youtube'], maxSide:360,
  allowWhole:true, maxWholeBytes:400000, maxBytes:1600000, allowPreroll:true };

async function sandbox(t) {
  const id = sha256(randomUUID());
  const parent = join(root, 'zhiyin-rc137-' + randomUUID());
  const directory = join(parent, id);
  await mkdir(directory,{recursive:true});
  const db = new DatabaseSync(':memory:');
  t.after(async()=>{ db.close(); await rm(parent,{recursive:true,force:true}); });
  return {id,directory,db};
}

test('native entry admits the explicit visual request and respects strong audio-only instructions',()=>{
  const url='dsh-video-local:'+randomUUID();
  assert.equal(requestVideos(content(url+' 请看第5秒的画面，说明画面内容。')).links[0],url);
  assert.equal(question('只听音频，右侧图表如何？').visualMode,'off');
  assert.equal(question('请总结这段演示').visualMode,'auto');
  assert.equal(question('请看第5秒的画面').atSeconds,5);
  assert.equal(observationCandidates([{id:1,text:'普通访谈',from:0,to:16000}],question('总结'),[]).length,0);
  assert.equal(observationCandidates([{id:1,text:'请看右侧图表',from:0,to:16000}],question('只听音频'),[]).length,0);
});

test('owner image restrictions are separate from audio-only, Local ASR and whole-chain privacy',async()=>{
  const link='https://www.bilibili.com/video/BV1GE411M72B/';
  for (const restriction of ['禁止图像外发','不要把图片发给模型','不要上传画面','不要给模型发图','请勿发送分镜图','图片不能外传','do not send images']) {
    const prompt='请总结，'+restriction+' '+link;
    const intent=question(prompt);
    assert.equal(intent.forbidImageEgress,true,restriction);
    assert.equal(intent.visualMode,'auto');
    assert.equal(requestVideos(content(prompt)).privacy,'policy_required');
  }
  for(const text of ['仅根据口播分析','只做音频分析','不看视频画面','请勿抽帧','禁止取图','不要下载视频画面']){
    const prompt='请总结，'+text+' '+link;
    assert.equal(question(prompt).visualMode,'off',text);
    assert.equal(requestVideos(content(prompt)).privacy,'policy_required',text);
  }
  for(const text of ['全程本地处理','禁止上传图片和文字','禁止图像外发，禁止联网','禁止外发']){
    assert.equal(requestVideos(content('请总结，'+text+' '+link)).privacy,'local_only',text);
  }
  for(const prompt of ['本地 ASR 请总结 '+link, '【禁止图像外发-哔哩哔哩】 '+link+' 请总结',
    '请总结 '+link+' “禁止取图”','请总结 '+link+'\n> 不要把图片发给模型']){
    const intent=question(prompt);
    assert.equal(intent.visualMode,'auto');
    assert.equal(intent.forbidImageEgress,undefined);
  }
});

test('observation slots reach the last cue and preserve late qualifications within the text budget',()=>{
  const rows=Array.from({length:10},(_,i)=>({
    id:i+1,from:i*160000,to:(i+1)*160000,text:'请看右侧图表，例行展示',
  }));
  rows[9]={id:10,from:3500*16000,to:3510*16000,
    text:'甲'.repeat(360)+'请看右侧图表，数值需要确认。'+'乙'.repeat(360)+'刚才口误，最终数字只在图上。'};
  const selected=observationCandidates(rows,question('总结'),[{from:0,to:3600*16000}]);
  assert.equal(selected.length,8);
  assert.equal(selected[0].id,1);
  assert.equal(selected.at(-1).id,10);
  const excerpt=selected.at(-1).context.find(([id])=>id===10)[1];
  assert.ok(Array.from(excerpt).length<=240);
  assert.match(excerpt,/数值需要确认/);
  assert.match(excerpt,/刚才口误/);
});

test('comparison stays continuous on full scope and stays incomplete at a hard boundary',()=>{
  const rows = [[41,585,603.85,'证明各种数学猜想那么对于 ai来说远比让他走进陌生的厨房'],
    [42,603.85,621.9,'在不打碎任何碗碟的情况下把水槽里油腻的盘子洗干净再放进橱柜里简单的多']];
  const entries=rows.map(([id,from,to,text])=>({id,from:from*16000,to:to*16000,status:'speech',text,textSha256:sha256(text)}));
  const project=to=>anchoredTranscript({entries},[{from:585*16000,to:to*16000}]);
  assert.deepEqual(JSON.parse(project(625).text).map(r=>r.at(-1)),[41,42]);
  assert.match(project(625).text,/简单的多/);
  assert.doesNotMatch(project(604).text,/简单的多/);
  assert.match(project(604).note,/截断/);
  entries[0].text='tampered';
  assert.throws(()=>project(625),/anchor/);
});

test('private decision is single dispatch, with usage, no tools, no cross-task or unknown-result retries',async t=>{
  for (const raw of ['{"action":"zoom","id":41}','{"action":"zoom","id":99}','{"action":"board","id":41,"url":"other"}',null]) {
    const {directory}=await sandbox(t);
    let calls=0;
    const llm={async prepareCall(config){return {config,async *stream(req){
      calls++;
      assert.deepEqual(req.tools,[]);
      if (raw===null) throw Error('dropped');
      yield {type:'text-delta',text:raw};
      yield {type:'usage',usage:{inputTokens:80,outputTokens:10}};
      yield {type:'finish',reason:{kind:'stop'}};
    }}}};
    const run=()=>chooseObservation({llm,chosen,agent,directory,candidates:[{id:41,from:10,to:20}],
      question:'检查变化',revision:'sample',authorizationVersion:'v1',check,signal,maxTokens:128});
    const first=await run().catch(()=>undefined);
    const second=await run().catch(()=>undefined);
    if(raw==='{"action":"zoom","id":41}'){
      assert.deepEqual(first,{action:'zoom',atSeconds:15});
      assert.deepEqual(second,first);
    } else {assert.equal(first,undefined);assert.equal(second,undefined);}
    assert.equal(calls,1);
  }
});

// Three real video fragments from the approved 300–310s comparison. Only the index is synthetic.
function withIndex(clip) {
  const index=Buffer.alloc(68);
  index.writeUInt32BE(68); index.write('sidx',4);
  index.writeUInt32BE(1,12); index.writeUInt32BE(1000,16);
  index.writeUInt32BE(295080,20); index.writeUInt16BE(3,30);
  const offsets=[987,267008,836987,clip.length];
  for(let i=0;i<3;i++){
    index.writeUInt32BE(offsets[i+1]-offsets[i],32+12*i);
    index.writeUInt32BE(5000,36+12*i);
    index.writeUInt32BE(0x90000000,40+12*i);
  }
  return Buffer.concat([clip.subarray(0,987),index,clip.subarray(987)]);
}

function withDynamicIndex(clip, earliestMs = 295080, subsegMs = 5000) {
  let initEnd = 0;
  const frags = [];
  let mediaEnd = clip.length;
  for (let pos = 0; pos + 8 <= clip.length; ) {
    const size = clip.readUInt32BE(pos);
    const type = clip.toString('ascii', pos + 4, pos + 8);
    if (size < 8 || pos + size > clip.length) break;
    if (type === 'moov') initEnd = pos + size;
    if (type === 'moof') frags.push(pos);
    if (type === 'mfra') { mediaEnd = pos; break; }
    pos += size;
  }
  assert.ok(initEnd > 0 && frags.length >= 2, 'Synthetic fMP4 must contain moov + >=2 moof fragments');
  const trimmed = Buffer.from(clip.subarray(0, mediaEnd));
  // Shift each moof's tfdt baseMediaDecodeTime by earliestMs (requires -video_track_timescale 1000).
  const bounds = [...frags, trimmed.length];
  for (let i = 0; i < frags.length; i++) {
    const moofStart = frags[i];
    const moofEnd = moofStart + trimmed.readUInt32BE(moofStart);
    const tfdtIdx = trimmed.indexOf(Buffer.from('tfdt'), moofStart);
    if (tfdtIdx >= moofStart + 4 && tfdtIdx + 12 <= moofEnd) {
      const ver = trimmed[tfdtIdx + 4];
      if (ver === 1) {
        const cur = trimmed.readBigUInt64BE(tfdtIdx + 8);
        trimmed.writeBigUInt64BE(cur + BigInt(earliestMs), tfdtIdx + 8);
      } else {
        const cur = trimmed.readUInt32BE(tfdtIdx + 8);
        trimmed.writeUInt32BE(cur + earliestMs, tfdtIdx + 8);
      }
    }
  }
  const count = frags.length;
  const boxSize = 32 + 12 * count;
  const index = Buffer.alloc(boxSize);
  index.writeUInt32BE(boxSize, 0);
  index.write('sidx', 4);
  index.writeUInt32BE(1, 12);
  index.writeUInt32BE(1000, 16);
  index.writeUInt32BE(earliestMs, 20);
  index.writeUInt16BE(count, 30);
  for (let i = 0; i < count; i++) {
    index.writeUInt32BE(bounds[i + 1] - bounds[i], 32 + 12 * i);
    index.writeUInt32BE(subsegMs, 36 + 12 * i);
    index.writeUInt32BE(0x90000000, 40 + 12 * i);
  }
  return { data: Buffer.concat([trimmed.subarray(0, initEnd), index, trimmed.subarray(initEnd)]), sidxOffset: initEnd };
}

async function media(t,site) {
  const {id,directory,db}=await sandbox(t);
  const bili=site==='bilibili';
  let metadata, file, data, sidxOffset = 987;
  const link={site,id:bili?'BV1GE411M72B':'jNQXAC9IVRw',part:'1'};
  if (hasExternalFixtures) {
    metadata=JSON.parse(await readFile(join(fixtureDir,site+'.json')));
    file=await readFile(join(fixtureDir,bili?'bili-window.mp4':'youtube-19s.mp4'));
    data=bili?withIndex(file):file;
  } else if (bili) {
    const fragPath = join(directory, 'synthetic-bili.mp4');
    await run(ffmpegPath, [
      '-v', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=5:duration=15',
      '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-keyint_min', '25', '-sc_threshold', '0',
      '-video_track_timescale', '1000', '-pix_fmt', 'yuv420p',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-frag_duration', '5000000', fragPath,
    ], { windowsHide: true, timeout: 30000 });
    file = await readFile(fragPath);
    const built = withDynamicIndex(file, 295080, 5000);
    data = built.data;
    sidxOffset = built.sidxOffset;
    metadata = {
      id: link.id + '_p' + link.part, extractor: 'bilibili', duration: 320, availability: 'public',
      formats: [
        { format_id: '30280', ext: 'm4a', protocol: 'https', acodec: 'mp4a.40.2', vcodec: 'none', filesize: 1024000,
          url: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/82/88/162408882/162408882-1-30280.m4s' },
        { format_id: '30016', ext: 'mp4', protocol: 'https', acodec: 'none', vcodec: 'avc1.64001e', width: 320, height: 180,
          url: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/82/88/162408882/162408882-1-30016.m4s' },
      ],
    };
  } else {
    const ytPath = join(directory, 'synthetic-yt.mp4');
    await run(ffmpegPath, [
      '-v', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=5:duration=12',
      '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '34', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', ytPath,
    ], { windowsHide: true, timeout: 30000 });
    file = await readFile(ytPath);
    data = file;
    metadata = {
      id: link.id, extractor: 'youtube', duration: 12, availability: 'public',
      formats: [
        { format_id: '140', ext: 'm4a', protocol: 'https', acodec: 'mp4a.40.2', vcodec: 'none', filesize: 192000,
          url: 'https://rr1---sn-synthetic.googlevideo.com/videoplayback?id=synthetic01&itag=140&lmt=1700000000000000' },
        { format_id: '134', ext: 'mp4', protocol: 'https', acodec: 'none', vcodec: 'avc1.4d4015', width: 320, height: 180, filesize: data.length,
          url: 'https://rr1---sn-synthetic.googlevideo.com/videoplayback?id=synthetic01&itag=134&lmt=1700000000000001' },
      ],
    };
  }
  const audio=selectTrack(metadata,link);
  const track=selectVisualTrack(metadata,link,audio,360,bili?400000:200000);
  assert.ok(track);
  assert.equal(track.format.acodec,'none');
  if (bili) {
    const swapped={...metadata,formats:[{...track.format,url:track.format.url.replace('162408882-','999999999-')}]};
    assert.equal(selectVisualTrack(swapped,link,audio,360),undefined);
  }
  const identity={platform:site,objectId:link.id,part:'1',track:audio.format.format_id};
  const source={identity,kind:'encoded-track',visualBinding:track.binding};
  const task={id,linkIndex:0,logicalAssetId:sha256('media'),url:'fixture',phases:{media:{status:'ready',
    artifact:await artifact(join(directory,'source.json'),JSON.stringify(source))}}};
  const requests=[];
  const sites={async open(){
    return {metadata:{identity},close(){},visualTrack:()=>({binding:track.binding,async open({range,ifRange}){
      requests.push(range);
      const [from,to]=range?range.slice(6).split('-').map(Number):[0,data.length-1];
      if(from)assert.equal(ifRange,'"same"');
      const body=data.subarray(from,to+1);
      return {stream:[body],close(){},length:body.length,total:data.length,etag:'"same"'};
    }})};
  }};
  const acquire=createVisualAssets({sites,bins,db,policy:{...sitePolicy,maxWholeBytes:bili?400000:200000}});
  const window=bili?{from:300,to:310}:{from:4,to:9};
  return {task,source,window,check,signal,directory,acquire,requests,data,db,sidxOffset};
}

test('Bilibili local slice serves public storyboard and revision-bound zoom from a single download',{
  skip: !hasMediaFixtures && 'set ZHIYIN_TEST_MEDIA_FIXTURES to run external sample storyboard verification',
},async t=>{
  const m=await media(t,'bilibili');
  const {task,source,requests,directory,acquire}=m;
  const owner={taskId:task.id,assetId:task.logicalAssetId,kind:'ordinary',workspaceId:randomUUID(),
    sessionId:agent.id,messageId:randomUUID(),requestId:randomUUID(),linkIndex:0};
  const ranges=[{from:300*16000,to:310*16000}];
  const manifest=buildManifest({owner,media:{platform:'bilibili',id:'sample',version:'1',samples:320*16000,sha256:sha256('original')},
    source:{kind:'asr',version:'1',sha256:sha256('base'),analysisRanges:ranges},
    spans:[{...ranges[0],status:'empty',text:'',ref:'silent',reason:'provider-no-transcript'}]});
  task.phases.l0={status:'ready',artifact:await artifact(join(directory,'l0.json'),JSON.stringify(manifest))};
  const defs=new Map();
  const ctx={tools:{register(def){defs.set(def.name,def);}},llm:{async resolveModelInfo(){return {inputModalities:['image','text']};}},
    attachments:{async saveImage({data}){return {mediaType:'image/png',attachmentId:'sha256:'+sha256(data),
      width:data.readUInt32BE(16),height:data.readUInt32BE(20),bytes:data.length};}}};
  const boundary={recordImage(){},canReadImage:()=>true};
  const visualFor=async(task,source,window,check,signal,dryRun)=>acquire({task,source,window,check,signal,directory,dryRun});
  installVideoTools(ctx,{owned:async()=>task,allow:check,readSource:async()=>source,visualFor,bins,boundary,signal,onUse(){}});
  const call=(name,args)=>defs.get(name).execute({input:task.id,...args},{agent,signal});
  await assert.rejects(call('video_storyboard',{from:300,to:310,dryRun:true}));
  assert.equal(requests.length,0);
  const board=JSON.parse((await call('video_storyboard',{from:300,to:310,maxFrames:3})).text);
  assert.deepEqual(board.window,{from:300,to:310});
  assert.ok(board.cells.every(c=>c.t>=300&&c.t<310));
  await assert.rejects(call('video_zoom',{cellId:1,sheetRevision:'stale'}));
  const zoom=await call('video_zoom',{cellId:1,sheetRevision:board.sheetRevision,maxFrames:1});
  assert.equal(zoom.images.length,1);
  const evidence=await prepareReportEvidence({task,source,manifest,ctx,agent,bins,signal,authorize:check,
    directory,boundary,visualPolicy:sitePolicy,intent:{...question('请看第305秒的画面'),inlineReport:true},
    acquireVisual:(window,check)=>visualFor(task,source,window,check,signal)});
  assert.equal(evidence.hasSpeech,false);
  assert.equal(evidence.provenance.visual.state,'attached');
  assert.equal(evidence.content.at(-1).type,'image');
  assert.equal(requests.length,2);
  const restarted=createVisualAssets({sites:{open:()=>assert.fail('must reuse after restart')},bins,db:m.db,policy:sitePolicy});
  const reused=await restarted({...m,window:{from:302,to:303}});
  assert.equal(reused.offset,295.08);
  const invalid=Buffer.from(m.data.subarray(0,65536));
  invalid.writeUInt32BE(0x80000001,m.sidxOffset+32);
  assert.throws(()=>segmentWindow(invalid,m.data.length,m.window));
  await assert.rejects(call('video_zoom',{from:299,to:301}),/授权/);
});

test('YouTube small independent video verifies and reuses one body, even for concurrent callers',{
  skip: !hasMediaFixtures && 'set ZHIYIN_TEST_MEDIA_FIXTURES to run external sample visual verification',
},async t=>{
  const m=await media(t,'youtube');
  const [one,two]=await Promise.all([m.acquire(m),m.acquire(m)]);
  assert.equal(one.sha256,sha256(m.data));
  assert.deepEqual(one,two);
  assert.deepEqual(m.requests,[undefined]);
  const denied=createVisualAssets({sites:{open:()=>assert.fail('denied')},bins,db:m.db,policy:{...sitePolicy,allowImages:false}});
  await assert.rejects(denied(m),/未取得/);
  assert.equal(m.db.prepare('SELECT reserved FROM visual_bytes').get().reserved,m.data.length);
  await assert.rejects(m.acquire({...m,check:async()=>{throw Error('revoked');}}),/revoked/);
});
