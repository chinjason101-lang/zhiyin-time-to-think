import { isNativeVideoRequestId } from '../native-request-id.mjs';

const cancelCommand = 'cancel-video-task';
const cancellationReason = 'owner-cancelled';
const result = status => ({ status });

export function parseOwnerVideoCommand(content) {
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' ||
      typeof content[0].text !== 'string') return;
  const text = content[0].text.trim();
  const match = /^取消视频任务 ([0-9a-f]{64})$/iu.exec(text);
  if (match) return { type: cancelCommand, taskId: match[1].toLowerCase() };
  // An explicit Beijing date prevents a delayed event from authorizing tomorrow.
  const renewal=/^授权 (\d{4}-\d{2}-\d{2}) Cloud 继续视频任务 ([0-9a-f]{64})$/u.exec(content[0].text.trim());
  if(renewal)return {type:'resume-video-task',taskId:renewal[2],renewDay:renewal[1]};
  const switchLocal = /^(?:请|帮我)?\s*(?:改用|切换(?:到|为)?)\s*本地(?:\s*ASR)?\s*(?:继续|完成)?(?:处理|分析|转写)?\s*(?:(?:刚才(?:的)?|上一个|这个|原来(?:的)?)\s*)?视频(?:任务)?(?:\s+([0-9a-f]{64}))?[。.!！]?$/iu.exec(text);
  if (switchLocal) return { type: 'switch-local-video-task', ...(switchLocal[1] && { taskId: switchLocal[1].toLowerCase() }) };
  const resume = /^(?:请|帮我)?\s*继续(?:处理|分析|转写)?\s*(?:(?:刚才(?:的)?|上一个|这个|原来(?:的)?)\s*)?视频(?:任务)?(?:\s+([0-9a-f]{64}))?[。.!！]?$/iu.exec(text);
  if (resume) return { type: 'resume-video-task', ...(resume[1] && { taskId: resume[1].toLowerCase() }) };
}

function owns(scope, owner) {
  if (!scope?.sessionId || !scope.workspaceId || owner?.sessionId !== scope.sessionId ||
      owner.workspaceId !== scope.workspaceId) return false;
  if (scope.kind === 'ordinary') return owner.kind === 'ordinary' && owner.role === undefined && scope.role === undefined;
  return scope.kind === 'role' && owner.kind === undefined &&
    typeof scope.role === 'string' && scope.role.length > 0 && owner.role === scope.role;
}

function deliveryStatus(delivery) {
  if (delivery.state === 'delivered') return 'delivered';
  if (delivery.state === 'sending' || delivery.state === 'uncertain') return 'delivery-pending';
  if (delivery.state === 'failed' && delivery.reason !== cancellationReason) return 'finished';
}

export function createOwnerVideoCommandHandler({ db, queue, rows, abortActive, canAccess }) {
  db.exec('CREATE TABLE IF NOT EXISTS video_stop(task TEXT PRIMARY KEY, reason TEXT)');
  const mark = db.prepare('INSERT OR IGNORE INTO video_stop(task,reason) VALUES(?,?)');

  // Accept only a payload already verified by native ingress. Some native
  // owner events omit the stored principal after gateway authorization.
  return async ({ scope, event, requestId, plan }) => {
    const source = event?.data?.source;
    const command = parseOwnerVideoCommand(event?.data?.content);
    if (!command || plan?.type !== cancelCommand || plan.taskId !== command.taskId || event?.type !== 'user/message' ||
        source?.kind !== 'user' || !isNativeVideoRequestId(requestId) || source.rpcId !== requestId ||
        (source.principal !== undefined && source.principal?.kind !== 'owner')) return result('unavailable');

    const { taskId } = command;
    const matches = rows().filter(batch => owns(scope, batch.owner) &&
      (canAccess === undefined || canAccess(scope,batch)) && batch.tasks.some(task => task.id === taskId));
    if (matches.length !== 1) return result('unavailable');
    const [batch] = matches;
    const read = () => queue.read(batch.id, batch.owner).tasks.find(task => task.id === taskId);
    let task = read();
    if (!task) return result('unavailable');
    const settled = deliveryStatus(task.delivery);
    if (settled) return result(settled);

    if (task.delivery.state !== 'failed') await queue.cancel(batch.id, taskId, batch.owner, cancellationReason);
    task = read();
    if (!task) return result('unavailable');
    const latest = deliveryStatus(task.delivery);
    if (latest) return result(latest);
    if (task.delivery.state !== 'failed' || task.delivery.reason !== cancellationReason) return result('unavailable');

    if (!mark.run(taskId, cancellationReason).changes) return result('already-cancelled');
    await abortActive(taskId);
    return result('cancelled');
  };
}
