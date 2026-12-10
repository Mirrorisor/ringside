/** The faucet claim message and the UTC day it names. No Node imports: the browser page and the faucet server both build the message from here, so they cannot differ. */
export const claimMessage = (wallet: string, day: string) => `Ringside devnet faucet v1\nwallet: ${wallet}\nday: ${day}`;
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
