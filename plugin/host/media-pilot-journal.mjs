import { lstat, readFile, realpath, readdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { artifact } from './util.mjs';

const name='whole-track-started.json';
const filename=/^track-[a-f0-9-]{36}\.media$/u;
const samePath=(a,b)=>resolve(a).toLowerCase()===resolve(b).toLowerCase();

async function checkedDirectory(dir, taskId) {
  const info=await lstat(dir);
  if(basename(dir)!==taskId||!/^[a-f0-9]{64}$/u.test(taskId)||!info.isDirectory()||info.isSymbolicLink()||
    !samePath(dir,await realpath(dir)))throw Error('Invalid isolated pilot media directory');
}

export async function beginPilotMedia(dir,taskId,target) {
  await checkedDirectory(dir,taskId);
  if(!samePath(dirname(target),dir)||!filename.test(basename(target)))throw Error('Invalid pilot media target');
  const file=join(dir,name);
  // The random target makes a second claim differ from the existing immutable marker.
  await artifact(file,JSON.stringify({schema:'bili-whole-track/1',taskId,target:basename(target)}));
}

export async function abandonUnboundPilot(dir,taskId) {
  const claim=join(dir,name);
  const info=await lstat(claim).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!info)return false;
  await checkedDirectory(dir,taskId);
  if(!info.isFile()||info.isSymbolicLink()||info.size>512)throw Error('Invalid pilot media claim');
  const {schema,target,taskId:bound}=JSON.parse(await readFile(claim,'utf8'));
  if(schema!=='bili-whole-track/1'||bound!==taskId||!filename.test(target))throw Error('Invalid pilot media claim');
  const entries=await readdir(dir,{withFileTypes:true});
  if(entries.some(entry=>entry.name==='source.json'))return true;
  for (const entry of entries){
    if(entry.name!==target&&!(entry.name.startsWith(target+'.')&&/^[a-f0-9-]{36}\.part$/u.test(entry.name.slice(target.length+1))))continue;
    if(!entry.isFile()||entry.isSymbolicLink())throw Error('Invalid unbound pilot media artifact');
    await unlink(join(dir,entry.name));
  }
  // Keep the claim across Host restarts. There is no automatic second body budget.
  return true;
}
