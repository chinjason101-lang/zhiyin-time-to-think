import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuthority } from '../plugin/host/authority.mjs';
import { isNativeSessionId, isAgentsAnywhereSessionId } from '../plugin/host/session-identity.mjs';
import { isAgentsAnywhereRequestShape } from '../plugin/host/aa-ingress.mjs';
import { sha256 } from '../plugin/host/util.mjs';
import { readVideoLink, readVideoInput, requestVideos, resolveVideoRequest } from '../plugin/sources/video-request.mjs';
import { describeAsrCapability } from '../plugin/host/cloud-policy.mjs';
import { createVideoSettings } from '../plugin/settings/index.mjs';

const aa = 'aa_0123456789abcdef_sess_CompatFixture';
const desktop = 'session-' + randomUUID();
const blocks = text => [{type:'text',text}];
test('native AA grammar and request hash are bounded; the ID alone is never authority', () => {
  assert.equal(isNativeSessionId(aa), true);
  assert.equal(isAgentsAnywhereSessionId(aa), true);
  assert.equal(isNativeSessionId(desktop), true);
  for (const id of ['aa_0123456789abcdef_', 'aa_0123456789abcdef_../x', 'aa_0123456789abcdef_a/b', 'aa_0123456789abcdef_'+'a'.repeat(129), 'sess_dsh_0123456789abcdef01234567', 'subagent-foo', null]) assert.equal(isNativeSessionId(id),false);
  const prompt = { sessionId: aa, requestId: 'aa.'+sha256(aa).slice(0,16)+'.'+Buffer.from('fixture-message').toString('base64url'), mode:'queue', content:blocks('fixture') };
  assert.equal(isAgentsAnywhereRequestShape(prompt),true);
  assert.equal(isAgentsAnywhereRequestShape({...prompt,sessionId:desktop}),false);
  assert.equal(isAgentsAnywhereRequestShape({...prompt,mode:'steer'}),false);
});
test('AA live authority preserves unique workspace, directory, preset, object identity, and subagent/archive denial', async () => {
  const folder = await mkdtemp(join(tmpdir(),'authority-fixture-'));
  try {
    const session={id:aa,header:{id:aa,cwd:folder,delegationDepth:0,agentPreset:'standard'}};
    const old={id:desktop,header:{id:desktop,cwd:folder,delegationDepth:0,agentPreset:'standard'}};
    const space={id:randomUUID(),path:folder,createdAt:new Date().toISOString(),sessionIds:[aa,desktop]};
    const entries=[space], archivedSessionIds=[], sessions=new Map([[aa,session],[desktop,old]]);
    const ctx={workspaceRegistry:{archivedSessionIds,list:()=>entries},sessions,get:()=>({presetForSession:s=>s.header.agentPreset})};
    const auth=createAuthority(ctx,[]);
    assert.equal(auth.identify(session)?.workspaceId,space.id);
    assert.equal(auth.identify(old)?.workspaceId,space.id);
    assert.equal(auth.identify({...session}),undefined);
    for(const header of [{parentSession:desktop},{delegationDepth:1},{origin:'subagent'},{id:desktop},{agentPreset:'role-alpha'},{cwd:join(folder,'other')}]) {
      const saved=session.header;session.header={...saved,...header};assert.equal(auth.identify(session),undefined);session.header=saved;
    }
    archivedSessionIds.push(aa);assert.equal(auth.identify(session),undefined);archivedSessionIds.pop();
    entries.push({...space,id:randomUUID()});assert.equal(auth.identify(session),undefined);entries.pop();
    space.sessionIds=[desktop];assert.equal(auth.identify(session),undefined);
    space.sessionIds=[aa,desktop];
    const settings=createVideoSettings({dataRoot:join(folder,'settings'),pwshPath:process.env.DSH_VIDEO_SETTINGS_TEST_PWSH});
    await settings.publishSessions([{...auth.identify(session),label:'AA fixture'}]);
  } finally { await rm(folder,{recursive:true,force:true}); }
});
test('both exact Bilibili short hosts parse and preserve owner instructions, without accepting fake URLs', async () => {
  for(const host of ['b23.tv','bili2233.cn']){
    const short='https://'+host+'/Ehji0xI';
    const expected=short+(host==='bili2233.cn'?'':'/');
    assert.deepEqual(readVideoInput(short+'看看这个视频'),{site:'bilibili',share:true,url:expected});
    const plan=requestVideos(blocks(short+'请使用本地 ASR 看看这个视频'));
    assert.equal(plan.explicitLocal,true);assert.equal(plan.items[0].status,'pending');
    assert.equal(requestVideos(blocks(short+'不要分析')),undefined);
    assert.equal(requestVideos(blocks('仅供参考 '+short)),undefined);
    assert.equal(requestVideos(blocks('> '+short)),undefined);
    const resolved=await resolveVideoRequest(plan,{resolveShare:async url=>{assert.equal(url,expected);return 'https://www.bilibili.com/video/BV1d51NzTEyp?p=2'}});
    assert.equal(resolved.links[0],'https://www.bilibili.com/video/BV1d51NzTEyp/?p=2');
    const denied=await resolveVideoRequest(plan,{resolveShare:async()=> 'https://youtu.be/abcdefghijk'});
    assert.equal(denied.items[0].code,'share-redirect-out-of-scope');
    const privatePlan=requestVideos(blocks(short+'请分析，不允许上传'));
    const privateResult=await resolveVideoRequest(privatePlan,{resolveShare:()=>assert.fail('private share accessed network')});
    assert.equal(privateResult.items[0].code,'video-egress-forbidden');
  }
  for(const url of ['https://bili2233.cn.evil.test/Ehji0xI','https://bili2233.cn@evil.test/Ehji0xI','https://bili2233.cn:444/Ehji0xI','https://bili2233.cn/Ehji0xI?x=1','https://bili2233.cn/Ehji0xI/other','http://bili2233.cn/Ehji0xI','https://bili2233.cn/Ehji0xI#ref']) assert.throws(()=>readVideoLink(url),{code:'unsupported-video-link'});
});
test('ASR capability derives current policy without provider calls and keeps Local independent', async () => {
  const dir=await mkdtemp(join(tmpdir(),'asr-cap-'));
  try{
    const settings={status:async()=>({bailian:'configured'}),stores:{bailianDirectory:join(dir,'fixture-credentials')}}, settingsRoot=join(dir,'settings');
    await mkdir(settingsRoot);await writeFile(join(settingsRoot,'beijing-workspace.json'),JSON.stringify({workspace:'fixture'}));
    await writeFile(join(dir,'released-scopes.json'),JSON.stringify({cloudDaily:{enabled:true,estimateCeilingNanoCny:20000000000}}));
    const config={cloudReleased:true};
    const call=(c,extra={})=>describeAsrCapability({settings,settingsRoot,dataRoot:dir,config:c,...extra});
    const ready=await call(config,{localAsr:{ready:false,mode:'cloud-only',missing:['gguf']},pwshAvailable:true});
    assert.equal(ready.cloudDaily,'ready');assert.equal(ready.cloudReleased,true);assert.equal(ready.localSupported,false);assert.equal(ready.explicitLocalAutomaticCloud,false);
    assert.equal((await call({...config,cloudReleased:false})).cloudDaily,'not-enabled');
    assert.equal((await call()).cloudDaily,'unverified');
    assert.equal((await call(config,{pwshAvailable:false})).cloudDaily,'pwsh-required');
    assert.equal((await call(config,{localAsr:{ready:true,mode:'local-asr',missing:[]}})).localSupported,true);
  } finally {await rm(dir,{recursive:true,force:true})}
});

test('DNS fallback stays within exact endpoints and does not retry unsafe DNS answers', async () => {
  const signal=new AbortController().signal;
  const calls=[];
  const retry=Object.assign(Error('fixture reset'),{code:'ECONNRESET'});
  const {resolveDnsWithFallback}=await import('../plugin/sources/network.mjs');
  const result=await resolveDnsWithFallback({host:'api.bilibili.com',signal,resolveOnce:async(endpoint,host)=>{
    calls.push([endpoint,host]);if(calls.length===1)throw retry;return '203.0.113.1';
  }});
  assert.equal(result,'203.0.113.1'); // mocked return, address validation remains inside actual resolver
  assert.deepEqual(calls.map(x=>x[0]),['cloudflare-dns.com','one.one.one.one']);
  for(const code of ['network-private-address','network-dns-no-public-answer','network-dns-response-invalid','ERR_TLS_CERT_ALTNAME_INVALID']){
    let count=0;await assert.rejects(resolveDnsWithFallback({host:'api.bilibili.com',signal,resolveOnce:async()=>{count++;throw Object.assign(Error(code),{code})}}),{code});
    assert.equal(count,1);
  }
  const aborted=new AbortController();aborted.abort();let called=0;
  await assert.rejects(resolveDnsWithFallback({host:'api.bilibili.com',signal:aborted.signal,resolveOnce:async()=>{called++;throw retry}}));
  assert.equal(called,0);
});

test('AA owner is consistent at native queue and audio evidence boundaries', async () => {
 const host=await import('../plugin/host/task-owner.mjs'),audio=await import('../plugin/audio/task-owner.mjs');
 const req='aa.'+sha256(aa).slice(0,16)+'.'+Buffer.from('fixture').toString('base64url');
 const owner={kind:'ordinary',workspaceId:randomUUID(),sessionId:aa,messageId:randomUUID(),requestId:req};
 const piece={...owner,taskId:'a'.repeat(64),assetId:'b'.repeat(64),linkIndex:0};
 for(const module of [host,audio]){
  assert.deepEqual(module.videoBatchOwner(owner),owner);
  assert.equal(module.isStrictOrdinaryPiece(piece),true);
  assert.throws(()=>module.videoBatchOwner({...owner,sessionId:'aa_0123456789abcdef_../x'}));
  assert.throws(()=>module.videoBatchOwner({...owner,messageId:'fake'}));
  assert.throws(()=>module.videoBatchOwner({...owner,role:'role-alpha'}));
 }
});
