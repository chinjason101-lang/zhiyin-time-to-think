import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile, unlink, link, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export async function mediaIdentity(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export function validateCanonicalSource(source) {
  if (/^dsh-video-local:[0-9a-f-]{36}$/.test(source)) return source;
  const url = new URL(source);
  if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    ['www.youtube.com','www.bilibili.com','www.douyin.com'].includes(url.hostname)) return url.href;
  throw Error('Unsupported video source');
}
export async function artifact(file, data) {
  const bytes = Buffer.from(data);
  await mkdir(dirname(file), {recursive:true});
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, bytes, {flag:'wx',flush:true});
    try { await link(temp, file); }
    catch (error) {
      if (error.code !== 'EEXIST' || sha256(await readFile(file)) !== sha256(bytes)) throw error;
    }
  } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return {path:file, sha256:sha256(bytes)};
}
export const same = isDeepStrictEqual;
export const selection = agent => {
  const model = agent?.model?.current();
  return model?.provider && model.model ? {provider:model.provider, model:model.model,
    ...(model.reasoningEffort && {reasoningEffort:model.reasoningEffort})} : null;
};
