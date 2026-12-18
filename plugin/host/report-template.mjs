// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { sha256 } from './util.mjs';

export const softWarnReportTemplateBytes = 16 * 1024;
export const maxReportTemplateBytes = 64 * 1024;
const defaultTemplateUrl = new URL('./default-report-template.md', import.meta.url);
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
let cachedDefaultTemplate;

export function getDefaultReportTemplate() {
  cachedDefaultTemplate ??= readFileSync(defaultTemplateUrl, 'utf8').replace(/\r\n?/g, '\n').trim();
  return cachedDefaultTemplate;
}

const fallbackMessages = Object.freeze({
  'missing': '自定义报告模板文件不存在，已自动回退至内置默认模板。',
  'symlink': '自定义报告模板目录或文件为符号链接（已拒绝），已自动回退至内置默认模板。',
  'too-large': `自定义报告模板超过 64 KiB（${maxReportTemplateBytes} 字节）硬上限，已自动回退至内置默认模板。`,
  'invalid-utf8': '自定义报告模板不是合法 UTF-8 文本，已自动回退至内置默认模板。',
  'control-chars': '自定义报告模板包含非法控制字符，已自动回退至内置默认模板。',
  'empty': '自定义报告模板内容为空，已自动回退至内置默认模板。',
  'unreadable': '自定义报告模板配置或文件无法读取，已自动回退至内置默认模板。',
});

function formatLargeTemplateWarning(bytes) {
  return `自定义报告模板大小为 ${(bytes / 1024).toFixed(1)} KiB（超过 16 KiB 建议值，仍会完整生效不截断），可能增加每次报告生成的输入 Token 消耗。`;
}

function checkRegularNoSymlink(path, expectedParent) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  const real = resolve(realpathSync(path));
  if (real.toLowerCase() !== resolve(path).toLowerCase()) return { ok: false, reason: 'symlink' };
  if (expectedParent) {
    const parentReal = resolve(realpathSync(expectedParent));
    const realLower = real.toLowerCase();
    const parentLower = parentReal.toLowerCase();
    const prefix = parentLower.endsWith(sep) ? parentLower : parentLower + sep;
    if (realLower !== parentLower && !realLower.startsWith(prefix)) return { ok: false, reason: 'symlink' };
  }
  return { ok: true, stat: st, real };
}

export function validateReportTemplateBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return { ok: false, reason: 'empty' };
  if (bytes.length > maxReportTemplateBytes) return { ok: false, reason: 'too-large' };
  let text;
  try {
    text = utf8Fatal.decode(bytes);
  } catch {
    return { ok: false, reason: 'invalid-utf8' };
  }
  // Reject NUL and non-whitespace ASCII control characters
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)) return { ok: false, reason: 'control-chars' };
  const normalized = text.replace(/^\uFEFF/u, '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { ok: false, reason: 'empty' };
  const largeTemplate = bytes.length > softWarnReportTemplateBytes;
  return {
    ok: true,
    markdown: normalized,
    bytes: bytes.length,
    sha256: sha256(bytes),
    largeTemplate,
    ...(largeTemplate && { sizeWarning: formatLargeTemplateWarning(bytes.length) }),
  };
}

/**
 * Trusted local-only report template loader.
 * Custom templates are strictly confined to <dataRoot>/owner/report-templates/custom.md
 * so plugin upgrades never overwrite user preferences and external video content can never
 * steer file paths or override system safety boundaries.
 */
export function resolveReportTemplate(dataRoot) {
  const defaultMarkdown = getDefaultReportTemplate();
  const defaultBytes = Buffer.byteLength(defaultMarkdown, 'utf8');
  const base = {
    mode: 'default',
    source: 'default',
    markdown: defaultMarkdown,
    bytes: defaultBytes,
    sha256: sha256(defaultMarkdown),
    largeTemplate: false,
    fallback: false,
  };
  if (typeof dataRoot !== 'string' || !isAbsolute(dataRoot)) return base;

  const ownerDir = join(dataRoot, 'owner');
  const configPath = join(ownerDir, 'report-template.json');
  const templatesDir = join(ownerDir, 'report-templates');
  const customPath = join(templatesDir, 'custom.md');

  if (!existsSync(configPath)) return base;

  const failFallback = reason => ({
    mode: 'custom',
    source: 'default',
    markdown: defaultMarkdown,
    bytes: defaultBytes,
    sha256: base.sha256,
    largeTemplate: false,
    fallback: true,
    reason,
    warning: fallbackMessages[reason] ?? fallbackMessages.unreadable,
    customPath,
  });

  let cfg;
  try {
    const ownerCheck = checkRegularNoSymlink(ownerDir);
    if (!ownerCheck.ok || !ownerCheck.stat.isDirectory()) return failFallback('symlink');
    const cfgCheck = checkRegularNoSymlink(configPath, ownerDir);
    if (!cfgCheck.ok || !cfgCheck.stat.isFile() || cfgCheck.stat.size > 4096) return failFallback(cfgCheck.ok ? 'unreadable' : 'symlink');
    cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return failFallback('unreadable');
  }

  if (!cfg || typeof cfg !== 'object' || cfg.mode !== 'custom') {
    return { ...base, customExists: existsSync(customPath), customPath };
  }

  if (!existsSync(templatesDir) || !existsSync(customPath)) return failFallback('missing');

  try {
    const dirCheck = checkRegularNoSymlink(templatesDir, ownerDir);
    if (!dirCheck.ok || !dirCheck.stat.isDirectory()) return failFallback('symlink');
    const fileCheck = checkRegularNoSymlink(customPath, templatesDir);
    if (!fileCheck.ok) return failFallback('symlink');
    if (!fileCheck.stat.isFile()) return failFallback('unreadable');
    if (fileCheck.stat.size === 0) return failFallback('empty');
    if (fileCheck.stat.size > maxReportTemplateBytes) return failFallback('too-large');
    const bytes = readFileSync(customPath);
    const validated = validateReportTemplateBytes(bytes);
    if (!validated.ok) return failFallback(validated.reason);
    return {
      mode: 'custom',
      source: 'custom',
      markdown: validated.markdown,
      bytes: validated.bytes,
      sha256: validated.sha256,
      largeTemplate: validated.largeTemplate,
      ...(validated.sizeWarning && { sizeWarning: validated.sizeWarning }),
      customPath,
      customExists: true,
      fallback: false,
    };
  } catch {
    return failFallback('unreadable');
  }
}
