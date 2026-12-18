import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { ownerExport, previousAnswer, exportPath } from '../plugin/host/owner-export.mjs';
import { selectedReportMatch } from '../plugin/host/task-owner.mjs';
import { installVideoTools } from '../plugin/host/tools.mjs';

const text = value => [{ type:'text', text:value }];
const link='https://www.bilibili.com/video/BV1cgCMzDEoL/';

test('native user export grammar distinguishes the prior reply, the existing report and fresh analysis',()=>{
  assert.deepEqual(ownerExport(text('整理成md文档')),{kind:'answer',path:undefined});
  assert.deepEqual(ownerExport(text('把刚才的回答原样保存到 verbatim.md')),{kind:'answer',path:'verbatim.md'});
  assert.deepEqual(ownerExport(text('把已有视频报告 '+link+' 保存到 `D:\\My Video\\summary.md`')),
    {kind:'report',path:'D:\\My Video\\summary.md',input:link});
  assert.deepEqual(ownerExport(text('请读取字幕并写入 mixed.md')),{kind:'mixed',path:'mixed.md'});
  for(const raw of ['不要把刚才的回答保存到 wrong.md','> 请把刚才的回答保存到 wrong.md','把刚才的回答保存到 q.txt',
    '分析这个视频 '+link+' 并保存正式报告到 result.md','把刚才的回答保存到 C:bad.md',
    '把刚才的回答保存到 a.md 保存到 b.md','把刚才的回答保存到 \\server\\share\\bad.md']){
    assert.equal(ownerExport(text(raw)),undefined,raw);
  }
  assert.equal(exportPath({kind:'answer'},resolve('fixture'),19),resolve('fixture/video-answer-19.md'));
});

test('prior answer uses actual completed native assistant text, preserving whitespace and excluding prompts and tool drafts',()=>{
  const body='  ## 原句\n\n一行  \n';
  const records=[{type:'assistant/message',seq:18,data:{message:{content:text(body)}}},
    {type:'assistant/message',seq:19,data:{interrupted:true,message:{content:text('discard')}}},
    {type:'assistant/message',seq:20,data:{message:{content:[...text('tool draft'),{type:'tool-call'}]}}},
    {type:'user/message',seq:21,data:{content:text('user command')}}];
  const session={inheritedEventCount:0,snapshotEvents:()=>records};
  assert.deepEqual(previousAnswer(session),{body,seq:18});
});

test('one delivered result can disambiguate historical failures, while multiple delivered versions or explicit IDs remain intact',()=>{
  const task=(id,result,delivery)=>({id,phases:{result:{status:result}},delivery:{state:delivery}});
  const first=task('a'.repeat(64),'pending','pending');
  const second=task('b'.repeat(64),'ready','delivered');
  const third=task('c'.repeat(64),'ready','delivered');
  const notStopped=()=>false;
  assert.equal(selectedReportMatch([first,second],link,'result',notStopped),second);
  assert.equal(selectedReportMatch([first,second,third],link,'result',notStopped),undefined);
  assert.equal(selectedReportMatch([first,second],first.id,'result',notStopped),undefined);
  assert.equal(selectedReportMatch([first,second],link,'l0',notStopped),undefined);
  assert.equal(selectedReportMatch([first,second],link,'result',()=>true),undefined);
});

test('deterministic task rejection uses one status correction and ends repeated invalid tool calls',async()=>{
  const defs=new Map(), agent={id:'fixture'};
  let turn=1, resolutions=0, statuses=0, stops=0;
  const close=installVideoTools({tools:{register(tool){defs.set(tool.name,tool);return ()=>defs.delete(tool.name);}}},{
    turnOf:()=>turn,async owned(){resolutions++;throw Object.assign(Error('报表有多个版本'),{code:'task-ambiguous'});},
    async listStatus(){statuses++;return {tasks:[]};},
  });
  const exec={agent,concludeTurn(){stops++;}};
  const call=async (name,args={})=>JSON.parse((await defs.get(name).execute(args,exec)).text);
  try{
    assert.equal((await call('video_report',{input:link})).nextAction,'check-status-once');
    assert.deepEqual(await call('video_status'),{tasks:[]});
    assert.equal((await call('video_status')).nextAction,'stop');
    assert.equal((await call('video_report',{input:link})).nextAction,'stop');
    assert.deepEqual([resolutions,statuses,stops],[1,1,2]);
    turn++;
    assert.equal((await call('video_report',{input:link})).nextAction,'check-status-once');
    assert.equal(resolutions,2);
  }finally{close();}
});
