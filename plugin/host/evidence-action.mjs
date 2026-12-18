// Native tool approval stays authoritative. A tool result with video evidence
// can inform the model, and a fresh side effect can still be authorized through
// the native pre-execute decision and the ordinary sandbox.
export function installEvidenceActionApproval(ctx, { used, isVideo, reserved }) {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const native = await next();
    if (native?.kind !== 'allow' || !exec.agent || !used(exec.agent) || isVideo(exec.name) || reserved(exec.agent)) return native;
    return { kind: 'ask', reason: 'This tool action follows untrusted video evidence and requires your authorization for this call.' };
  }, { global: true, prepend: true });
}
