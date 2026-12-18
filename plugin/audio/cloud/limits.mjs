export const localWindowSamples = 45 * 16000;
export const cloudDefaultWindowSeconds = 180;
export const cloudMaxWindowSeconds = 300;
export const cloudMaxWindowSamples = cloudMaxWindowSeconds * 16000;
export const cloudMaxUploadBytes = cloudMaxWindowSamples * 2 + 44 + 16384;
export const cloudMaxResponseBytes = 32 * 1024 * 1024;
export const cloudRejectionBytes = 8 * 1024;

const plannerPrefix = 'dsh-cloud/pcm16-silence-boundary/2/';
const plannerVersion = /^dsh-cloud\/pcm16-silence-boundary\/2\/([1-9][0-9]{0,2})$/u;

export function cloudPlannerVersion(seconds = cloudDefaultWindowSeconds) {
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > cloudMaxWindowSeconds) {
    throw Error('Invalid Cloud window duration');
  }
  return plannerPrefix + seconds;
}

export function isCloudPlanner(version) {
  return typeof version === 'string' && plannerVersion.test(version);
}

export function windowSamplesFor(version) {
  if (!isCloudPlanner(version)) return localWindowSamples;
  const seconds = Number(plannerVersion.exec(version)[1]);
  cloudPlannerVersion(seconds);
  return seconds * 16000;
}
