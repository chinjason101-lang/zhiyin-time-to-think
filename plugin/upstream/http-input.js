// Copyright 2026 SAOS-3624 (original work, Apache-2.0)
// Modified by chinjason101-lang (Zhiyin · Time to Think) on 2026-12-08: restricted input to authorized local video snapshots only.
// SPDX-License-Identifier: Apache-2.0

/**
 * http-input.js — 远程取帧/探测要带的 HTTP 参数。
 *
 * B 站 CDN 对**空 UA 直接 403**（实测），Referer 也校验；两个都必须放在 `-i` 之前。
 * 本地路径不产生任何额外参数 —— 不能给所有调用都塞 header，那会让 ffmpeg 报未知选项以外的问题。
 *
 * 单独成模块（无依赖）是为了让 `probe.js` 和 `sheet.js` 都能用，而两者不必互相导入：
 * 探测（ffprobe / cropdetect）和取帧（ffmpeg）需要**同一组**头，复制一份迟早会漂。
 */

/**
 * @param {string} input 输入路径或 URL（只有 http(s) 才产生参数）
 * @param {{userAgent?:string, referer?:string}|null} http
 * @returns {string[]} 可直接展开进 argv 的参数数组
 */
export function httpInputArgs(input) {
  if (String(input).includes('://')) throw Error('Only a local video snapshot is accepted');
  return ['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm,avi,mpegts,mpeg,flv,asf,wav,mp3,flac,ogg,aac'];
}