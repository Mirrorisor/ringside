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

/** Anchor custom error numbers of StaleMark and BadPriceAccount: the price the program read was too old or unusable (on a Pyth market, the feed). */
export function priceUnavailableCodes(idl: { errors?: { code: number; name: string }[] }): number[] {
  return (idl.errors ?? []).filter((e) => e.name === "StaleMark" || e.name === "BadPriceAccount").map((e) => e.code);
}

const hasCode = (message: string, codes: number[]): boolean =>
  codes.some((c) => message.toLowerCase().includes(`custom program error: 0x${c.toString(16)}`) || new RegExp(`"Custom"\\s*:\\s*${c}\\b`).test(message));

/** True when the error is StaleMark or BadPriceAccount (by name or by number). */
export const isPriceUnavailable = (message: string, codes: number[]): boolean => /\b(StaleMark|BadPriceAccount)\b/.test(message) || hasCode(message, codes);

/** Anchor custom error number of BadProof: what a tab left open across a program upgrade gets. */
export function proofRefusedCodes(idl: { errors?: { code: number; name: string }[] }): number[] {
  return (idl.errors ?? []).filter((e) => e.name === "BadProof").map((e) => e.code);
}

/** Anchor custom error number of ProofOutdated: an action on a position that an upgrade has since retired. */
export function outdatedCodes(idl: { errors?: { code: number; name: string }[] }): number[] {
  return (idl.errors ?? []).filter((e) => e.name === "ProofOutdated").map((e) => e.code);
}

/** What to show for a failed action: plain copy for a moved or unavailable price or a refused proof, otherwise the message unchanged. */
export const friendlyError = (message: string, codes: number[], unavailableCodes: number[] = [], refusedCodes: number[] = [], retiredCodes: number[] = []): string =>
  /\bProofOutdated\b/.test(message) || hasCode(message, retiredCodes) ? COPY.proofOutdated
    : isPriceMoved(message, codes) ? COPY.priceMoved
    : isPriceUnavailable(message, unavailableCodes) ? COPY.priceUnavailable
    : /\bBadProof\b/.test(message) || hasCode(message, refusedCodes) ? COPY.proofRefused
    : message;
