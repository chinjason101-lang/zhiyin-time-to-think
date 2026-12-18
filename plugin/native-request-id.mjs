const desktopRequestId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const remoteRequestId = /^aa\.[A-Fa-f0-9]{16}\.[A-Za-z0-9_-]{2,236}$/u;

// Native Desktop emits lowercase UUIDs. The verified mobile owner client
// emits the ASCII Remote form above. Its suffix is opaque and the full
// identifier is bounded to the ordinary owner's existing 256-character
// limit. Match the original accepted event without normalizing the ID.
export function isNativeVideoRequestId(value) {
  return typeof value === 'string' && (desktopRequestId.test(value) || remoteRequestId.test(value));
}
