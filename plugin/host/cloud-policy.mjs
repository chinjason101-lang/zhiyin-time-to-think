// Copyright (c) 2026 chinjason101-lang
// SPDX-License-Identifier: SUL-1.0

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dailyBeijingWindow, dailyIntentAllowed, dailySourceAllowed, readDailyPolicy, releasedScopePath, dailyAdmissionState } from './daily-policy.mjs';
import { cloudDefaultWindowSeconds, cloudPlannerVersion } from '../audio/cloud/limits.mjs';

export async function cloudConfig(settings, settingsRoot, config, { mode = 'daily', dataRoot, windowId, now = Date.now() } = {}) {
  if (mode !== 'daily' || config.cloudReleased !== true) return;
  const releasePolicyPath = releasedScopePath(dataRoot);
  const cloudDaily = readDailyPolicy(releasePolicyPath);
  const window = dailyBeijingWindow(cloudDaily?.estimateCeilingNanoCny, now);
  if (!window) return;
  const windowSeconds = cloudDaily?.windowSeconds ?? cloudDefaultWindowSeconds;
  cloudPlannerVersion(windowSeconds);
  const policy = { mode, enabled: true, window, releasePolicyPath, windowSeconds };
  if (windowId !== undefined && policy.window.id !== windowId) return;

  const status = await settings.status();
  if (status.bailian !== 'configured') return;
  let workspace;
  try {
    ({ workspace } = JSON.parse(await readFile(join(settingsRoot, 'beijing-workspace.json'), 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (workspace?.startsWith('sk-') || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workspace)) {
    throw Error('Invalid Beijing workspace');
  }
  return { workspace, credentialDirectory: settings.stores.bailianDirectory, credentialPowerShell: config.pwshPath, ...policy };
}

export function allowedGrant(cloud, intent, sources, _session, config) {
  if (!cloud || intent?.preferred !== 'Cloud' || intent.explicitLocal || intent.privacy === 'local_only' ||
      intent.forbidEgress || intent.policyError) return;
  if (cloud.mode === 'daily') {
    if (config.cloudReleased === true && cloud.enabled === true && cloud.window?.id &&
       dailyIntentAllowed(intent) && sources.length === 1 && dailySourceAllowed(sources[0])) {
      return { mode: 'daily', fullSource: true, windowId: cloud.window.id };
    }
  }
}

export async function describeAsrCapability({ settings, settingsRoot, config, dataRoot, localAsr, pwshAvailable } = {}) {
  const localBlocked = !!dataRoot && existsSync(join(dataRoot,'local-gateway','admission-blocked.json'));
  const localReady = !localBlocked && localAsr?.ready === true;
  const base = {
    targetDefault: 'Cloud',
    localSupported: localReady,
    ...(localBlocked && {localNote:'上次本地识别未正常退出，请先关闭宿主并检查本地诊断。'}),
    ...(localAsr && { localAsr: { ready: localReady, mode: localAsr.mode, missing: localAsr.missing } }),
    ...(pwshAvailable !== undefined && { pwshAvailable }),
    explicitLocalAutomaticCloud: false,
    note: 'Actual task routing depends on source, owner instructions, reusable evidence, local ASR installation, and budget; no ASR request is made by this check.',
  };
  if (!config) return { ...base, cloudDaily: 'unverified' };
  if (pwshAvailable === false) return { ...base, cloudReleased: config.cloudReleased === true, cloudDaily: 'pwsh-required' };
  if (config.cloudReleased !== true) return { ...base, cloudReleased: false, cloudDaily: 'not-enabled' };
  try {
    const cloud = await cloudConfig(settings, settingsRoot, config, { mode: 'daily', dataRoot });
    const cloudDaily=cloud ? dailyAdmissionState(dataRoot, cloud) : 'not-ready';
    const cloudNote=({ready:'云端可按任务授权和预算申请。',
      'amount-limit':'当日估算预算不足，不能继续云端派发。',
      expired:'授权已过期，需本人按当前北京日期重新授权。',
      pending:'云端仍有未确认请求或账本异常，需人工核查。',
      'not-ready':'云端暂不可用，请核对配置和授权。'})[cloudDaily];
    return { ...base, cloudReleased:true, cloudDaily, cloudNote };
  } catch {
    return { ...base, cloudReleased: true, cloudDaily: 'unverified' };
  }
}
