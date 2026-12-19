// Derived from stage-5db3/release-three-sites/video-request.mjs and stage-5da-r1/input.mjs.
const urlToken = /(?:https?:\/\/[^\s<>"，。！？；、【】「」《》（）“”『』]+|(?<![\w-])dsh-video-local:[a-z0-9-]+)/giu;
const localToken = /^dsh-video-local:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/iu;
const biliHosts = ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'];
export const biliShareHosts = Object.freeze(['b23.tv', 'bili2233.cn']);
const biliList = /^\/list\/(?:watchlater|ml[1-9]\d*|[1-9]\d*)\/?$/u;
const bvId = /^BV[A-Za-z0-9]{10}$/u;
const biliPathBoundary = /\/video\/BV[A-Za-z0-9]{10}\/?$/u;
const biliQueryBoundary = /^(?:bvid=BV[A-Za-z0-9]{10}|p=[1-9]\d{0,5})$/u;
const explicitTask = /(?:分析|总结|概括|解读|讲解|帮我看|看看|看一下|(?:再试|帮我试)(?:一?下|一?次)|转写|转录|提取字幕|analy[sz]e|summari[sz]e|transcri(?:be|ption)|\b(?:try again|(?:check|review|look at|watch)\s+(?:this |the )?(?:video|link))\b)/iu;
const singleLinkCommand = /^\s*(?:请\s*|帮我\s*){0,2}(?:优先\s*处理|继续(?:\s*(?:处理|分析|总结|转写))?|续办|处理)\s*(?:(?:这|那|该)(?:个|条|段|支)?\s*)?(?:视频|链接)?[\s。！!.]*$/u;
const evidenceCommand = /(?:(?:给我|列出|提供|生成|展示)\s*(?:视频|节目|片段|这段视频|这条视频)?(?:时间轴|时间线|原话|分镜|简报)|(?:定位|放大|读出|核对)\s*(?:视频中的|画面上的|那句|原话|某张|画面|图表|分镜|第\s*\d))/giu;
const videoQuestion = /(?:视频[中里]|片[中里]).{0,160}(?:[?？]|为什么|哪里|哪一句|在哪|如何|怎么|是否|什么|哪一|哪个|有无)/iu;
// 别 negates an instruction in 请别 or 可别, but is part of an affirmative
// word in common compounds such as 分别, 识别, 辨别 and 特别.
const standaloneBie = String.raw`(?<![分识辨鉴区判甄特个类级性差告道离送诀])别`;
// A prohibition on sending pictures does not revoke text processing or local decoding.
const picture = String.raw`(?:视频)?(?:图像|图片|画面|截图|分镜(?:图)?|视频帧|帧图|图)`;
const deny = String.raw`(?:不要|不用|不得|不能|不准|不许|不允许|禁止|请勿|切勿|严禁|别|不)`;
const sendPicture = String.raw`(?:上传|外发|外传|发送|发给|传给|传到|发到|传输|送给|发往|提供给|提交给|分享给|发)`;
const imageRestriction = new RegExp(
  String.raw`${deny}\s*(?:(?:把|将)?(?:任何|这些|本地的?|所有|相关的?)?${picture}\s*(?:再|被|对外)?${sendPicture}|(?:给(?:模型|云端|服务器))?${sendPicture}\s*(?:任何|这些|本地的?|所有|相关的?)?${picture})` +
  String.raw`|${picture}\s*${deny}\s*(?:再|被|对外)?${sendPicture}` +
  String.raw`|(?:no|do not|don't|never)\s+(?:upload(?:ing)?|send(?:ing)?|share|transmit)\s+(?:(?:any|the|video)\s+)*(?:images?|pictures?|screenshots?|frames?)\b`, 'giu');

export function picturePolicy(text) {
  let forbidImageEgress = false;
  const remaining = text.replace(imageRestriction, (match, index) => {
    forbidImageEgress = true;
    // Keep a broader restriction intact when images and text are both named.
    const suffix = text.slice(index + match.length);
    if (/^\s*(?:或|和|与|及|、|以及|and |or )\s*(?:转写|音频|音轨|原文|字幕|声音|文本|文字|报告|视频|数据|内容|text|audio|transcript)/iu.test(suffix)) {
      return ' 禁止外发 ';
    }
    return ' ';
  });
  return { remaining, forbidImageEgress };
}

const noWatch = new RegExp(String.raw`(?:不(?:要|用|必|需(?:要)?)?|请勿|切勿|禁止|${standaloneBie}|无须|无需)\s*(?:再|帮我)?\s*看(?:一下|看)?\s*(?!视频(?:画面|截图|图像|帧))(?:(?:(?:这|那|该)(?:个|条|段|支)?)?(?:视频|链接)|$)`, 'iu');
const cancelTask = new RegExp(String.raw`(?:(?:不(?:要|用|必|需(?:要)?)?|请勿|切勿|禁止|${standaloneBie}|无须|无需)\s*(?:(?:再|帮我|进行|做|去|继续|优先)\s*){0,3}(?:视频)?(?:分析|总结|概括|解读|转写|续办|处理|试(?:一?下|一?次))|(?:仅|只)(?:作|做|供)?(?:引用|记录|转发|参考)|(?:do\s+not|don['’]t|never)\s+(?:analy[sz]e|summari[sz]e|transcribe|try again|(?:check|review|watch|look at)\s+(?:this |the )?(?:video|link))|(?:for\s+)?reference only)`, 'iu');
const platformShare = /(?:复制.{0,80}(?:打开|链接)|(?:打开|进入)(?:抖音|哔哩哔哩|B站)|来自(?:哔哩哔哩|抖音)分享)/iu;
const localBackend = /(?:(?:只在|仅在)?本地\s*(?:ASR|识别|转写|语音识别)|CrispASR|local\s+(?:ASR|transcription))/giu;
const cloudBackend = /(?:(?:云端|云)\s*(?:ASR|识别|转写|语音识别)|cloud\s+(?:ASR|transcription))/giu;
const externalBan = new RegExp(String.raw`(?:仅限本地|完全离线|全程(?:离线|本地)|(?:只|仅)(?:允许)?(?:在|用)?(?:本地|本机)(?:处理|运行|分析)|(?:不(?:允许|要|用|得|能|可|准|许)?|请勿|切勿|严禁|禁止|${standaloneBie}|无需|no|do\s+not|don['’]t|never)\s*(?:把[^，。；\n]{0,24}?|将[^，。；\n]{0,24}?)?(?:上传|外发|出站|联网|外传|发(?:送)?(?:到|给|至)(?:任何)?(?:外部|第三方|远程|服务器|云)|upload|send\s+outside)|local[-_ ]only|(?:no|do\s+not)\s+cloud(?!\s+(?:ASR|transcription))|(?:entirely|fully)\s+(?:local|offline))`, 'iu');
const reTranscribe = new RegExp(String.raw`(?:重新\s*处理|重做(?:这个|该|这条)?视频|重做(?=\s*(?:https?:|BV|$))|重(?:新|做)\s*(?:(?:用|使用)\s*)?(?:本地|云端?)?\s*(?:(?:ASR|CrispASR)\s*)?(?:做|进行)?\s*(?:转写|转录|识别)|重转写|(?:不要|不用|请勿|跳过|忽略|${standaloneBie}用)\s*(?:再?使用|复用|用)?\s*(?:已有|现有|缓存(?:的)?|旧)?\s*(?:字幕|转写|转录|L0)|re[- ]?transcribe|transcribe\s+again|(?:skip|ignore)\s+(?:existing\s+)?(?:captions|subtitles|transcripts))`, 'giu');
const explicitlySkipEvidence = new RegExp(String.raw`(?:不要|不用|请勿|跳过|忽略|${standaloneBie}用)\s*(?:再?使用|复用|用)?\s*(?:已有|现有|旧)?\s*(?:字幕|转写结果|转录结果|L0)`, 'iu');
const negated = new RegExp(String.raw`(?:不要|不用|请勿|切勿|禁止|${standaloneBie}|无需|无须|不必|不要再|不|do\s+not|don['’]t|never|no)\s*(?:再|仅|只|使用|采用|用|走|调用|选|want|use|choose|run|perform|need|a|the|\s)*$`, 'iu');
const routeMarkers = /(?:第\s*[一二三四五六七八九十\d]+\s*(?:条|个|段|部)|前者|后者|(?:上|下)面这个|(?:first|second|third|last)\s+(?:link|video))/iu;
const punctuationOnly = /^[\s,.:;!?，。：；！？、\[\]()（）<>\-+*\d]*$/u;
const secondsRange = /(?<![\d.:])(?:第\s*|从\s*)?(\d{1,6}(?:\.\d{1,3})?)\s*(?:秒(?:钟)?|s(?:ec(?:onds?)?)?\b)?\s*(?:至|到|[-–—~～])\s*(\d{1,6}(?:\.\d{1,3})?)\s*(?:秒(?:钟)?|s(?:ec(?:onds?)?)?\b)(?!\s*(?:以外|之外|除外))/giu;
const minuteRange = /(?<![\d.:])(?:第\s*|从\s*)?(\d{1,4}(?:\.\d{1,3})?)\s*(?:分钟|min(?:utes?)?\b)?\s*(?:至|到|[-–—~～])\s*(\d{1,4}(?:\.\d{1,3})?)\s*(?:分钟|min(?:utes?)?\b)(?!\s*(?:以外|之外|除外))/giu;
const rangeLike = /(?:\d+\s*[:：]\s*\d+\s*(?:至|到|[-–—~～])\s*\d+|(?:第|从|选区|区间)\s*\d+(?:\.\d+)?\s*(?:秒(?:钟)?)?\s*(?:至|到|[-–—~～])|\d+(?:\.\d+)?\s*(?:秒(?:钟)?\s*(?:至|到|[-–—~～])|(?:至|到|[-–—~～])\s*\d+(?:\.\d+)?\s*(?:秒(?:钟)?|s\b)))/iu;

export class VideoSourceError extends Error {
  constructor(code) {
    super(code);
    this.name = 'VideoSourceError';
    this.code = code;
  }
}

export function readVideoLink(raw) {
  const localId = typeof raw === 'string' ? localToken.exec(raw)?.[1]?.toLowerCase() : undefined;
  if (localId) return { site: 'local', id: localId, part: '1', url: 'dsh-video-local:' + localId };
  const url = URL.parse(typeof raw === 'string' ? raw : '');
  if (url?.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new VideoSourceError('unsupported-video-link');
  }
  const host = url.hostname;
  if (['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? /^\/([^/]+)\/?$/.exec(url.pathname)?.[1] :
      url.pathname === '/watch' ? url.searchParams.get('v') ?? '' : /^\/(?:shorts|live)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
    if (/^[A-Za-z0-9_-]{11}$/.test(id ?? '') && url.searchParams.getAll('v').length <= 1) {
      return { site: 'youtube', id, part: '1', url: 'https://www.youtube.com/watch?v=' + id };
    }
  }
  if (biliHosts.includes(host)) {
    const videoId = /^\/(?:(?:zh-Hans|zh-Hant)\/)?video\/(BV[A-Za-z0-9]{10})\/?$/.exec(url.pathname)?.[1];
    if (videoId || biliList.test(url.pathname)) {
      const ids = url.searchParams.getAll('bvid');
      const parts = url.searchParams.getAll('p');
      const id = videoId ?? ids[0];
      const part = parts[0] ?? '1';
      if (ids.length > 1 || parts.length > 1 || (videoId && ids.length && ids[0] !== videoId))
        throw new VideoSourceError('ambiguous-video-link');
      if (!id) throw new VideoSourceError('video-object-required');
      if (bvId.test(id) && /^[1-9]\d{0,5}$/.test(part))
        return { site: 'bilibili', id, part, url: 'https://www.bilibili.com/video/' + id + '/?p=' + part };
    }
  }
  if (['www.douyin.com', 'douyin.com', 'm.douyin.com', 'www.iesdouyin.com'].includes(host)) {
    const id = /^\/(?:share\/)?video\/([1-9][0-9]{16,20})\/?$/.exec(url.pathname)?.[1];
    if (id) return { site: 'douyin', id, part: '1', url: 'https://www.douyin.com/video/' + id };
  }
  if (host === 'v.douyin.com' || biliShareHosts.includes(host)) {
    const path = /^\/([A-Za-z0-9_-]{5,32})\/?$/.exec(url.pathname)?.[1];
    if (path && !url.search && !url.hash) {
      return { site: host === 'v.douyin.com' ? 'douyin' : 'bilibili', share: true, url: 'https://' + host + '/' + path + (host === 'bili2233.cn' ? '' : '/') };
    }
  }
  throw new VideoSourceError('unsupported-video-link');
}

export function normalizeVideoLink(raw) {
  return readVideoLink(raw).url;
}

// An unencoded trailing clause belongs to the owner text only after a complete
// Bilibili object or as a separate, bare query segment. Query values stay opaque.
function separateBiliText(token) {
  const start = token.search(/\p{Script=Han}/u);
  if (start < 0) return { link: token, text: '' };
  const prefix = token.slice(0, start);
  const text = token.slice(start);
  if (/[&=#?/%]/u.test(text) || prefix.includes('#')) return { link: token, text: '' };
  const query = prefix.indexOf('?');
  const bareQuery = query >= 0 && prefix.endsWith('&');
  const objectBoundary = query < 0 ? biliPathBoundary.test(prefix) :
    biliQueryBoundary.test(prefix.slice(Math.max(query, prefix.lastIndexOf('&')) + 1));
  const short = URL.parse(prefix);
  const shortBoundary = short && biliShareHosts.includes(short.hostname) && !short.search && !short.hash;
  if (!bareQuery && !objectBoundary && !shortBoundary) return { link: token, text: '' };
  const link = bareQuery ? prefix.slice(0, -1) : prefix;
  try {
    if (readVideoLink(link).site === 'bilibili') return { link, text };
  } catch {
    // Keep an invalid or ambiguous source intact for normal error handling.
  }
  return { link: token, text: '' };
}

export function readVideoInput(raw) {
  return readVideoLink(separateBiliText(raw.trim()).link);
}
// A recognizable app-generated share caption is descriptive metadata, not a
// processing instruction or a URL. Preserve offsets when masking it.
const biliShareCaption = /【[^【】\r\n]{0,500}-哔哩哔哩】(?=\s*https:\/\/(?:www\.bilibili\.com|m\.bilibili\.com|bilibili\.com|b23\.tv|bili2233\.cn)\/)/gu;
function maskBiliShareCaptions(text) {
  return text.replace(biliShareCaption,caption=>' '.repeat(caption.length));
}
export function stripOwnerVideoLinks(text) {
  return maskBiliShareCaptions(text).replace(urlToken,token=>' '+separateBiliText(token).text);
}

function isBiliVideoAddress(candidate) {
  const url = URL.parse(candidate);
  return !!url && (biliShareHosts.includes(url.hostname) || (biliHosts.includes(url.hostname) &&
    (/^\/(?:(?:zh-Hans|zh-Hant)\/)?video(?:\/|$)/u.test(url.pathname) || /^\/list(?:\/|$)/u.test(url.pathname) ||
      /^\/watchlater(?:\/|$)/u.test(url.pathname))));
}

function ownerText(text) {
  const lines = [];
  let fence = '';
  for (const line of text.split(/\r?\n/u)) {
    if (fence) {
      if (line.trimStart().startsWith(fence)) fence = '';
      continue;
    }
    const opener = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1];
    if (opener) fence = opener;
    else if (!/^\s*>/u.test(line)) lines.push(line);
  }
  return lines.join('\n')
    .replace(/`+[^\r\n]*?(?:`+|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"\r\n]*(?:"|$)/gmu, ' ')
    .replace(/(!?)\[[^\]\r\n]*\]\(<?(https?:\/\/[^\s>)]+)>?\)/giu, (_, image, address) => image ? ' ' : ' ' + address + ' ');
}

function trustedText(content) {
  if (!Array.isArray(content)) return '';
  return content.filter(row => row?.type === 'text' && typeof row.text === 'string').map(row => row.text).join('\n');
}

// A native receipt can be subject to the same owner privacy instruction even
// if it has no text URL or local grant token. The caller supplies the receipt.
export function getVideoPrivacy(content) {
  const words = stripOwnerVideoLinks(ownerText(trustedText(content)));
  return externalBan.test(picturePolicy(words).remaining) ? 'local_only' : 'policy_required';
}

function nonNegated(text, pattern) {
  return Array.from(text.matchAll(pattern), match => !negated.test(text.slice(Math.max(0, match.index - 28), match.index)));
}

function flags(text) {
  const local = nonNegated(text, localBackend);
  // A route followed by an action is an explicit choice even without "ASR".
  local.push(...nonNegated(text, /(?:本地|\blocal\b)\s*(?=(?:重新|继续|优先|再)?(?:处理|分析|重试|重做|总结|解读))/giu));
  const cloud = nonNegated(text, cloudBackend);
  cloud.push(...nonNegated(text, /(?:云端|\bcloud\b)\s*(?=(?:重新|继续|优先|再)?(?:处理|分析|重试|重做|总结|解读))/giu));
  if (/(?:不要|不允许|禁止|不准|不可以|不得|请勿|不能|不用|不走|别用|不使用)\s*(?:再|使用|调用|走|用|\s)*(?:云端|云服务|Cloud\b)/iu.test(text)) cloud.push(false);
  const localRequested = local.includes(true) || cloud.includes(false);
  const localDenied = local.includes(false);
  const cloudRequested = cloud.includes(true);
  const privateRequest = externalBan.test(picturePolicy(text).remaining);
  const force = nonNegated(text, reTranscribe).includes(true) || explicitlySkipEvidence.test(text);
  return { localRequested, localDenied, cloudRequested, privateRequest, force };
}

function selection(text, sourceCount) {
  const [range,...rest]=[...text.matchAll(secondsRange),...text.matchAll(minuteRange)];
  if (!range) return rangeLike.test(text) ? { error: 'ambiguous-video-selection' } : {};
  const remaining = text.slice(0, range.index) + text.slice(range.index + range[0].length);
  const units = /(?:分钟|\bmin(?:utes?)?\b)/iu.test(range[0]) ? 60*16000 : 16000;
  const from = Math.round(Number(range[1]) * units), to = Math.round(Number(range[2]) * units);
  const commonScope = /(?:每(?:条|个|支|部)|均|都|分别\s*(?:分析|总结|概括|解读|讲解|转写|转录)|each\s+(?:video|link))/iu.test(text);
  if (rest.length || rangeLike.test(remaining) || to <= from ||
      (sourceCount > 1 && (!commonScope || routeMarkers.test(text)))) {
    return { error: 'ambiguous-video-selection' };
  }
  return { requested: [{ from, to }] };
}

function withItems(intent, items) {
  const first = new Map();
  const result = items.map(item => {
    if (item.status !== 'ready') return item;
    if (first.has(item.url)) return { ...item, status: 'duplicate', duplicateOf: first.get(item.url) };
    first.set(item.url, item.index);
    return item;
  });
  return { ...intent, items: result, links: [...first.keys()] };
}

// Called only with trusted owner message content. Outputs are suitable for the
// durable admission record. No URL is accessed here.
export function requestVideos(content) {
  const text = trustedText(content);
  if (!text || text.length > 12000) return;
  const clean = ownerText(text);
  const candidates = [];
  const words = maskBiliShareCaptions(clean).replace(urlToken, (value, offset) => {
    const split = separateBiliText(value.replace(/[.,;:!?)}\]]+$/u, ''));
    const caption = /【([^【】\r\n]{0,500})-哔哩哔哩】\s*$/u.exec(clean.slice(Math.max(0,offset-540),offset));
    const captionBvids = [...new Set([...(caption?.[1]??'').matchAll(/(?<![A-Za-z0-9])BV[A-Za-z0-9]{10}(?![A-Za-z0-9])/gu)].map(m=>m[0]))].slice(0,8);
    candidates.push({link:split.link,captionBvids});
    return ' ' + split.text;
  });
  const items = candidates.slice(0, 8).map(({link:candidate,captionBvids}, index) => {
    try {
      const source = readVideoLink(candidate);
      const caption=source.site==='bilibili'&&captionBvids.length?{captionBvids}:{};
      return source.share
        ? { index, status: 'pending', shareUrl: source.url, site: source.site, ...caption }
        : { index, status: 'ready', url: source.url, site: source.site, ...caption };
    } catch (error) {
      return { index, status: 'failed', ...(isBiliVideoAddress(candidate) && { site: 'bilibili' }),
        code: error instanceof VideoSourceError ? error.code : 'unsupported-video-link' };
    }
  });
  if (!items.some(item => item.site) || cancelTask.test(words) || noWatch.test(words)) return;
  const policy = flags(words);
  const selected = selection(words,items.filter(item=>item.status!=='failed').length);
  const evidence = [...words.matchAll(evidenceCommand)].some(match => !negated.test(words.slice(0,match.index)));
  const visualRequest = /(?:^|[，。！？\s])(?:请|帮我)?(?:看|读出|核对|检查|描述|放大)(?:第\s*\d+(?:\.\d+)?\s*秒的?)?(?:视频)?(?:画面|屏幕|图表|分镜|界面)/u.test(words);
  const recognized = visualRequest || explicitTask.test(words) || (candidates.length === 1 && singleLinkCommand.test(words)) ||
    evidence || videoQuestion.test(words) ||
    policy.localRequested || policy.localDenied || policy.cloudRequested ||
    policy.privateRequest || policy.force || !!selected.requested || !!selected.error;
  if (!recognized && !punctuationOnly.test(words) && !platformShare.test(words)) return;
  const privacy = policy.privateRequest ? 'local_only' : 'policy_required';
  const preferred = policy.privateRequest || policy.localRequested ? 'Local' : 'Cloud';
  const distinctScopes = candidates.length > 1 && routeMarkers.test(words) &&
    (policy.localRequested || policy.localDenied || policy.cloudRequested || policy.privateRequest || policy.force);
  const conflict = (policy.cloudRequested && preferred === 'Local') || (policy.localDenied && preferred === 'Local');
  const policyError = candidates.length > 8 ? 'too-many-video-links' :
    distinctScopes ? 'split-video-policies' : conflict ? 'conflicting-video-policy' : selected.error;
  return withItems({ preferred, privacy, explicitLocal: preferred === 'Local', forceRetranscribe: policy.force,
    ...(policy.cloudRequested && { explicitCloud: true }),
    ...(policy.localDenied && { localForbidden: true }),
    ...(selected.requested && { requested: selected.requested }),
    ...(policyError && { policyError }) }, items);
}

// resolveShare belongs to the trusted transport. Persist this result and reuse
// the already-canonical ready items on recovery.
export async function resolveVideoRequest(intent, { resolveShare, signal } = {}) {
  if (!intent) return;
  const items = [];
  const resolutions = new Map();
  for (const item of intent.items) {
    signal?.throwIfAborted();
    if (item.status !== 'pending') {
      items.push(item);
      continue;
    }
    let next;
    if (intent.policyError || intent.privacy === 'local_only' || !resolveShare) {
      next = { status: 'failed', code: intent.policyError ?? (intent.privacy === 'local_only' ? 'video-egress-forbidden' : 'share-resolution-unavailable') };
    } else {
      try {
        if (!resolutions.has(item.shareUrl)) resolutions.set(item.shareUrl, resolveShare(item.shareUrl, { signal }));
        const resolved = readVideoLink(await resolutions.get(item.shareUrl));
        if (resolved.share || resolved.site !== item.site) throw new VideoSourceError('share-redirect-out-of-scope');
        next = { status: 'ready', url: resolved.url };
      } catch (error) {
        signal?.throwIfAborted();
        next = { status: 'failed', code: error instanceof VideoSourceError ? error.code : 'share-resolution-failed' };
      }
    }
    items.push({ ...item, ...next });
  }
  return withItems(intent, items);
}

// Construct a bounded, deterministic footnote from the actual task URL, never
// from arbitrary caption text. Do not visit the IDs appearing only in a title.
export function sourceIdentityNote(intent, taskUrl) {
  let source;
  try { source=readVideoLink(taskUrl); } catch { return ''; }
  if(source.site!=='bilibili'||source.share||source.url!==taskUrl)return '';
  const ids=new Set();
  for(const item of intent?.items??[]){
    if(!['ready','duplicate'].includes(item.status)||item.site!=='bilibili'||item.url!==taskUrl)continue;
    const hints=Array.isArray(item.captionBvids)?item.captionBvids:[item.expectedBvid];
    for(const id of hints.slice(0,8))if(typeof id==='string'&&bvId.test(id)&&id!==source.id&&ids.size<8)ids.add(id);
  }
  if(!ids.size)return '';
  return '来源说明：分享标题中包含 '+[...ids].join('、')+'，实际链接指向 '+source.id+'（P'+source.part+'）。本报告以实际链接对应的视频内容为准。';
}

export function resolveVideoRoute(intent, { cloudEnabled, cloudPermitted, localReady, reliableSubtitle, authorizedL0 } = {}) {
  if (!['Local', 'Cloud'].includes(intent?.preferred)) throw new VideoSourceError('invalid-video-intent');
  const targetDefault = 'Cloud';
  if (intent.policyError) return { targetDefault, route: 'Blocked', reason: intent.policyError };
  if (Array.isArray(intent.items) && intent.items.length && !intent.items.some(item=>item.status==='ready'||item.status==='pending')) return { targetDefault, route:'Blocked', reason:'no-ready-source' };
  if (!intent.forceRetranscribe) {
    if (authorizedL0 === true) return { targetDefault, route: 'L0' };
    if (reliableSubtitle === true) return { targetDefault, route: 'Subtitle' };
  }
  if (intent.explicitLocal || intent.privacy === 'local_only' || intent.preferred === 'Local') {
    return { targetDefault, route: localReady === true ? 'Local' : 'Blocked', automaticCloud: false };
  }
  if (cloudEnabled === true && cloudPermitted === true) return { targetDefault, route: 'Cloud', automaticFallback: false };
  return { targetDefault, route: localReady === true && !intent.localForbidden && !intent.explicitCloud ? 'Local' : 'Blocked', automaticFallback: false,
    reason: cloudEnabled === true ? 'cloud-scope-unapproved' : 'cloud-not-enabled' };
}
