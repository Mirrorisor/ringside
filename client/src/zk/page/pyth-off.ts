/**
 * What vite.config.ts puts in place of the Pyth receiver SDK when the build has no Hermes proxy (VITE_ZK_HERMES_PROXY is not "1"): the page then
 * never fills on a Pyth market, so the SDK and what it pulls in stay out of the bundle.
 */
export class PythSolanaReceiver {
  constructor() { throw new Error("This build does not fill on Pyth markets."); }
}
