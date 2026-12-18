import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const run=promisify(execFile);
const safeInput=['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,mpegts,mpeg,flv,asf,wav,mp3,flac,ogg,aac'];
const languages={eng:'en',en:'en',chi:'zh',zho:'zh',zh:'zh',jpn:'ja',ja:'ja',deu:'de',ger:'de',fra:'fr'};
export async function captionLanguage(source,{ffprobe,signal}) {
  if(source.kind==='encoded-track')return null;
  const {stdout}=await run(ffprobe,['-v','error',...safeInput,'-show_entries','stream=index,codec_type,codec_name:stream_tags=language:stream_disposition=default,forced','-of','json',source.path],
    {signal,timeout:20000,maxBuffer:1024*1024,windowsHide:true});
  const streams=JSON.parse(stdout).streams??[];
  const audio=streams.find(x=>x.codec_type==='audio'&&x.disposition?.default)||streams.find(x=>x.codec_type==='audio');
  const language=languages[audio?.tags?.language?.toLowerCase()];
  if(!language)return null;
  const choices=streams.filter(x=>x.codec_type==='subtitle'&&!x.disposition?.forced&&
    ['subrip','webvtt','mov_text','ass','ssa'].includes(x.codec_name)&&languages[x.tags?.language?.toLowerCase()]===language);
  const subtitle=choices.find(x=>x.disposition?.default)||choices[0];
  return {language,index:subtitle?.index};
}
export async function embeddedCaption(source,media,{ffmpeg,signal,caption}) {
  if(!Number.isSafeInteger(caption?.index))return [];
  const {stdout}=await run(ffmpeg,['-hide_banner','-v','error','-nostdin',...safeInput,'-i',source.path,
    '-map','0:'+caption.index,'-f','webvtt','pipe:1'],{signal,timeout:30000,maxBuffer:4*1024*1024,windowsHide:true});
  if(!stdout.includes('-->'))return [];
  return [{platform:media.platform,objectId:media.id,edition:media.version,language:caption.language,
    kind:'automatic-subtitle',original:Buffer.from(stdout,'utf8'),id:'embedded-text-'+caption.index}];
}
