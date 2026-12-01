import { captureRef, parseRefCode } from "../../src/growth/refcode";

const KEY = "ringside.ref";
const read = (): string | null => { try { return sessionStorage.getItem(KEY); } catch { return null; } };

/** On load: remembers a `?ref=` invite code for the next sign-in and removes `ref` from the address bar. Never reports validity. */
export function captureRefFromUrl() {
  const r = captureRef(location.search, read());
  if (r.code) { try { sessionStorage.setItem(KEY, r.code); } catch { /* memory-less: the link still works once, on this load */ } }
  if (r.hadRef) { try { history.replaceState(history.state, "", `${location.pathname}${r.search}${location.hash}`); } catch { /* ignore */ } }
}
/** The code to send with the next sign-in, if any. */
export const pendingRef = (): string | null => parseRefCode(read());
export function forgetRef() { try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } }
