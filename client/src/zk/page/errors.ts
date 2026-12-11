/** Turns the program's stale-price errors into plain copy. The open proof fixes the band and range from the mark, so a mark that moved in between fails on chain. */
import { COPY } from "./copy.js";

/** Anchor custom error numbers (6000 + index) of BadBand and BadRange, from the program's IDL `errors`. */
export function priceErrorCodes(idl: { errors?: { code: number; name: string }[] }): number[] {
  return (idl.errors ?? []).filter((e) => e.name === "BadBand" || e.name === "BadRange").map((e) => e.code);
}

/** True when the error is BadBand or BadRange (by name, by `custom program error: 0x..` or by `{"Custom":n}`). */
export function isPriceMoved(message: string, codes: number[]): boolean {
  if (/\bBad(Band|Range)\b/.test(message)) return true;
  for (const c of codes) {
    if (message.toLowerCase().includes(`custom program error: 0x${c.toString(16)}`)) return true;
    if (new RegExp(`"Custom"\\s*:\\s*${c}\\b`).test(message)) return true;
  }
  return false;
}

/** What to show for a failed action: plain copy for a moved price, otherwise the message unchanged. */
export const friendlyError = (message: string, codes: number[]): string => (isPriceMoved(message, codes) ? COPY.priceMoved : message);
