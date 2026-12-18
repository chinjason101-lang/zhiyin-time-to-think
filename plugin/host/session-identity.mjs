// Lexical native identifiers only, never a grant of owner authority.
// AA bridge constructs aa_<namespace digest>_<platform ID>.
const desktop = /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const aa = /^aa_[a-f0-9]{16}_[A-Za-z0-9_-]{1,128}$/u;
export const isAgentsAnywhereSessionId = id => typeof id === 'string' && aa.test(id);
export const isNativeSessionId = id => typeof id === 'string' && (desktop.test(id) || aa.test(id));
