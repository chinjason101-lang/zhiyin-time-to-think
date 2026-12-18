import { extname, isAbsolute, resolve } from 'node:path';

export const exportMarker = '[DSH 保存已选原文]';
const markdown = /(?:Markdown|\.?(?:MD)(?:\s*文档|\s*文件)?)/iu;
const save = /(?:保存|导出|另存|写入|整理成|存成)/iu;
const reference = /(?:这[份条篇]|刚才|上[一个条]|原样|已有|已完成|正式|视频(?:分析)?报告)/u;
const report = /(?:已(?:有|完成)(?:的)?(?:视频)?报告|(?:正式|视频(?:分析)?)报告)/u;
const freshAnalysis = /(?:重新(?:分析|总结|解读)|(?:分析|总结|解读|转写)\s*(?:这[个段条]|该|下面|以下|https?:|视频(?:[:：\s。，；]|$)))/iu;
const bare = /^(?:请|帮我|麻烦)?\s*(?:整理成|保存(?:成|为)|导出(?:成|为)?)\s*(?:Markdown|MD)(?:\s*(?:文档|文件))?[。！.!]?$/iu;
const direct = /^(?:(?:请|帮我|麻烦你?)\s*)*(?:把|将|原样(?:保存|导出)|保存|导出|另存|读取|回读|引用|整理|对照|查阅)/u;
const file = /(?:保存到|另存到|导出到|写入|保存至|存到|文件名(?:为|是)?|路径(?:为|是)?)\s*[：:]?\s*(?:["“「]([^\r\n"”」]+\.md)["”」]|`([^`\r\n]+\.md)`|([^\s<>"'，。；、]+\.md))(?=$|[\s。，！!，；;、])/giu;
const unsupported = /(?:不要|不用|无需|禁止|请勿|不必|别)[^，。；！？]{0,80}(?:保存|导出|另存|写入|整理成)|(?:覆盖|重写|重新(?:分析|整理|生成)|追加|外发|上传)/u;

// Call only for a trusted native owner message. Authorization comes from the
// owner event. The parser limits the operation described by that event.
export function ownerExport(content) {
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text') return;
  const text = content[0].text?.trim();
  if (!text || text.length > 1000 || /[\r\n]/u.test(text) || !direct.test(text) || unsupported.test(text) || !save.test(text) || !markdown.test(text)) return;
  const paths = [...text.matchAll(file)].map(match => match[1] ?? match[2] ?? match[3]);
  if (paths.length > 1 || (paths.length === 0 && /(?:保存到|另存到|导出到|写入|保存至|存到|文件名|路径)/u.test(text))) return;
  const path = paths[0];
  if (path && (extname(path).toLowerCase() !== '.md' || /[<>|?*\x00-\x1f]|^[/\\]{2}|^(?:[a-z]:(?![/\\])|[/\\](?![/\\]))|(?<!^[a-z]):/iu.test(path))) return;
  const url = text.match(/https?:\/\/[^\s，。；）"”>]+/giu) ?? [];
  const ids = text.match(/\b[a-f0-9]{64}\b/giu) ?? [];
  if (url.length + ids.length > 1) return;
  if (report.test(text) && !freshAnalysis.test(text)) return { kind:'report', path, input:ids[0]??url[0]??'' };
  if (url.length || ids.length) return;
  if (bare.test(text) || (reference.test(text) && /原样|刚才|上[一条个]|这[条份](?:回答|报告)/u.test(text))) return {kind:'answer',path};
  if (path && /(?:字幕|转写|视频证据|视频内容|片中)/u.test(text)) return {kind:'mixed',path};
}

export function previousAnswer(session) {
  const events = session.snapshotEvents(session.inheritedEventCount);
  const answer = events.findLast(event => event.type === 'assistant/message' && !event.data.interrupted &&
    !event.data.message.content.some(block => block.type === 'tool-call') &&
    event.data.message.content.some(block => block.type === 'text' && block.text.trim()));
  if (!answer) return;
  const body=answer.data.message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n');
  return { body, seq:answer.seq };
}

export function exportPath(intent, cwd, seq) {
  if (!isAbsolute(cwd ?? '')) return;
  return resolve(cwd,intent.path??`video-answer-${seq}.md`);
}
