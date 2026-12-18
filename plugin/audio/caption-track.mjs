import { parseTimecode } from './transcript-file.mjs';
import { sha256, subtitleManifest } from './l0.mjs';
const sampleRate = 16000;
const samples = s => Math.round(s * sampleRate);

export function timedVtt(original) {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(original).replace(/\r\n?/g,'\n');
  if (!/^WEBVTT\b/.test(text)) throw new Error('Expected WEBVTT');
  const cues=[];
  for (const block of text.split(/\n\n+/)) {
    const lines=block.split('\n');
    const index=lines.findIndex(line=>line.includes('-->'));
    if (index<0) continue;
    const [left,right]=lines[index].split('-->');
    const from=parseTimecode(left);
    const to=parseTimecode(right.trim().split(/\s+/)[0]);
    const body=lines.slice(index+1).join('\n').trimEnd();
    if (!Number.isFinite(from) || !Number.isFinite(to) || from<0 || to<=from) throw new Error('Invalid VTT cue time');
    if (body.trim()) cues.push({from,to,text:body});
  }
  return cues;
}

// Author and automatic subtitles pass through the same admission and optional repair.
export function admitTrack({owner, media, kind, original, verifiedTail}) {
  const cues=timedVtt(original);
  const end=media.samples/sampleRate;
  const overrun=cues.filter(cue=>samples(cue.to)>media.samples);
  let repair;
  if (overrun.length) {
    const last=cues.at(-1);
    const anchors=[...last.text.matchAll(/<(\d{2}:\d{2}:\d{2}\.\d{3})>/g)].map(m=>parseTimecode(m[1]));
    // Only a separately verified terminal cue is eligible. Word anchors must survive intact.
    if (verifiedTail?.sha256!==media.sha256 || verifiedTail.end!==end || !verifiedTail.sameEdition ||
        overrun.length!==1 || overrun[0]!==last || last.from>=end || last.to-end>2 ||
        !anchors.length || anchors.some((time,i)=>time<last.from || time>=end || (i && time<anchors[i-1]))) {
      return {status:'rejected-duration-overrun',sha256:sha256(original),overrun:overrun.length};
    }
    repair={cue:cues.length,from:last.from,originalEnd:last.to,derivedEnd:end,anchors,
      sourceSha256:sha256(original),verifiedTail};
    cues[cues.length-1]={...last,to:end};
  }
  const manifest=subtitleManifest({owner,media,kind,version:repair?'webvtt-verified-tail-repair/1':'webvtt-original-cues/1',original,cues});
  return {status:repair?'accepted-derived':'accepted-original',repair,manifest};
}

