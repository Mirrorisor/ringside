/**
 * Devnet faucet client for the pilot page. The claim message is built by the faucet's own `claimMessage` (faucet-claim.ts, re-exported by faucet.ts; not re-typed here), so the page
 * and the server cannot drift. The wallet signs it (`sign`), and the body is exactly what faucet-server.ts reads: {wallet, day, signature (base64)}.
 * Imported only by the pilot entry (app/private/main.ts), never by the paper-only app.
 */
import { claimMessage, utcDay } from "../faucet-claim.js";

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;
export interface FaucetStatus { remainingToday: number; faucetUsdc: number; faucetSol: number }
export class FaucetClientError extends Error {
  constructor(readonly code: string) { super(faucetErrorText(code)); }
}

/** Plain-language text for each faucet error code (faucet.ts FaucetError codes, the server's http errors, and a dead network). */
export function faucetErrorText(code: string): string {
  switch (code) {
    case "already_claimed": return "This wallet has already claimed today. Come back tomorrow (UTC).";
    case "ip_limit": return "Two claims have already come from your network today. Try again tomorrow.";
    case "global_limit": return "The faucet has given out all of today's claims. Try again tomorrow.";
    case "faucet_empty": return "The faucet is out of funds right now. Try again later.";
    case "wrong_day": return "Your clock and the faucet disagree about today's date (UTC). Check your device's date and try again.";
    case "bad_signature": return "The faucet did not accept your signature. Sign the message again with the wallet you connected.";
    case "bad_request": return "The faucet could not read that request. Reload the page and try again.";
    case "pending": return "A claim for this wallet is already being sent. Wait a minute and check your balance.";
    case "send_failed": return "The faucet could not send the payout. Nothing was taken from your daily claim; try again in a minute.";
    case "too_large": case "unsupported_media_type": case "method_not_allowed": return "The faucet could not read that request. Reload the page and try again.";
    case "not_found": return "The faucet is not available on this server.";
    case "network": return "Could not reach the faucet. Check your connection and try again.";
    default: return "The faucet had a problem. Try again in a minute.";
  }
}

const b64 = (u: Uint8Array) => { let s = ""; for (const b of u) s += String.fromCharCode(b); return btoa(s); };

export function createFaucetClient(o: { base: string; fetch?: Fetch; now?: () => number; sign(message: string): Promise<Uint8Array> }) {
  const f: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const now = o.now ?? Date.now;
  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    let r;
    try { r = await f(`${o.base}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch { throw new FaucetClientError("network"); }
    let json: unknown = null;
    try { json = await r.json(); } catch { /* no body */ }
    return { status: r.status, json };
  }
  return {
    /** Remaining claims today, or null when the faucet is off or unreachable (the page then hides the button's count, not the page). */
    async status(): Promise<FaucetStatus | null> {
      try {
        const r = await call("GET", "/status");
        const j = r.json as Partial<FaucetStatus> | null;
        return r.status === 200 && j && typeof j.remainingToday === "number" ? { remainingToday: j.remainingToday, faucetUsdc: Number(j.faucetUsdc ?? 0), faucetSol: Number(j.faucetSol ?? 0) } : null;
      } catch { return null; }
    },
    /** Signs today's claim message and posts it. Throws a FaucetClientError whose message is plain text for the user. */
    async claim(wallet: string): Promise<void> {
      const day = utcDay(now());
      const signature = b64(await o.sign(claimMessage(wallet, day)));
      const r = await call("POST", "/claim", { wallet, day, signature });
      if (r.status !== 200) {
        const code = (r.json as { error?: unknown } | null)?.error;
        throw new FaucetClientError(typeof code === "string" ? code : "internal");
      }
    },
  };
}
export type FaucetClient = ReturnType<typeof createFaucetClient>;
