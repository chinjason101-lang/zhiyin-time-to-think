export const cloudTimeouts = Object.freeze({
  responseHeadersMs: 240000,
  socketIdleMs: 240000,
  progressIdleMs: 240000,
  requestMs: 600000,
  hostSliceMs: 720000,
  deliveryAllowanceMs: 60000,
});

export function cloudDeliveryTimeout(pieceCount) {
  if (!Number.isSafeInteger(pieceCount) || pieceCount < 1 || pieceCount > 512) {
    throw Error('Invalid approved ASR piece count');
  }
  return cloudTimeouts.deliveryAllowanceMs + pieceCount * cloudTimeouts.hostSliceMs;
}
