import { isNativeVideoRequestId } from '../native-request-id.mjs';
import { isNativeSessionId } from '../host/session-identity.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
const ordinaryKeys = ['kind', 'workspaceId', 'sessionId', 'messageId', 'requestId'];
const roleKeys = ['role', 'workspaceId', 'sessionId', 'messageId'];

export function selectedReportMatch(ownerMatches, input, phase, isStopped) {
  if(phase!=='result'||sha.test(input)||ownerMatches.length<2)return;
  const available=ownerMatches.filter(task=>task.delivery.state==='delivered'&&task.phases.result.status==='ready'&&!isStopped(task));
  if(available.length===1)return available[0];
}

export function videoBatchOwner(input) {
  const ordinary = input?.kind === 'ordinary';
  const keys = ordinary ? ordinaryKeys : roleKeys;
  if (!input || keys.some(key => typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 256) ||
      (ordinary ? Object.hasOwn(input, 'role') || !uuid.test(input.workspaceId) || !uuid.test(input.messageId) ||
        !isNativeVideoRequestId(input.requestId) || !isNativeSessionId(input.sessionId) :
        Object.hasOwn(input, 'kind') || Object.hasOwn(input, 'requestId'))) throw Error('Invalid video owner');
  return Object.fromEntries(keys.map(key => [key, input[key]]));
}

export function videoPieceOwner(input) {
  const owner = videoBatchOwner(input);
  if (typeof input.assetId !== 'string' || !input.assetId.trim() || input.assetId.length > 256 ||
      typeof input.taskId !== 'string' || !input.taskId.trim() || input.taskId.length > 256 ||
      !Number.isSafeInteger(input.linkIndex) || input.linkIndex < 0 ||
      (owner.kind === 'ordinary' && (!sha.test(input.assetId) || !sha.test(input.taskId)))) throw Error('Invalid video task identity');
  return { taskId: input.taskId, assetId: input.assetId, ...owner, linkIndex: input.linkIndex };
}

export function isStrictOrdinaryPiece(input) {
  if (input?.kind !== 'ordinary') return false;
  try { return Object.keys(input).length === Object.keys(videoPieceOwner(input)).length; }
  catch { return false; }
}

export function videoOwnerSchema(z) {
  const nonempty = z.string().min(1).max(256);
  const fields = { workspaceId: nonempty, sessionId: nonempty, messageId: nonempty };
  return z.union([
    z.object({ role: nonempty, ...fields }).strict(),
    z.object({ kind: z.literal('ordinary'), workspaceId: z.string().regex(uuid), sessionId: z.string().refine(
      isNativeSessionId), messageId: z.string().regex(uuid),
      requestId: z.string().refine(isNativeVideoRequestId) }).strict(),
  ]);
}
