import { resolveBase } from "../../src/appcheck";
import { parseFeeAccounts } from "../../src/trade/jupiter";
import { assertTransactionsAllowed, paperOnly } from "../../src/modes";

// Base URLs of the social-layer services. Production builds always use same-origin paths.
// Dev builds (import.meta.env.DEV) accept a query override (?indexer=, ?social=, ?sponsor=, ?copy=, ?relayer=, ...)
// only for origins on a build-time allowlist: env VITE_ALLOWED_BACKENDS (comma-separated origins),
// plus this page's origin and localhost. A link can never point a production app at another backend.
// Read `import.meta.env` literally: Vite only substitutes that exact expression at build time. Through an
// alias (`const m = import.meta; m.env`) a production build leaves it undefined and the page throws.
type ViteEnv = { DEV?: boolean; VITE_PAPER_ONLY?: string; VITE_ALLOWED_BACKENDS?: string; VITE_FEE_WALLET?: string; VITE_JUPITER_FEE_ACCOUNTS?: string; VITE_SPONSOR_ADDRESS?: string };
const meta: { env: ViteEnv } = { env: ((import.meta as unknown as { env?: ViteEnv }).env ?? {}) };
const params = new URLSearchParams(location.search);

export const backendBase = (param: string, path: string): string =>
  resolveBase(params.get(param), `${location.origin}${path}`, { dev: meta.env.DEV === true, allowedCsv: meta.env.VITE_ALLOWED_BACKENDS, pageOrigin: location.origin });

/** The query override for `param`, or null (always null outside dev builds or off the allowlist). */
export const devOverride = (param: string): string | null => {
  const v = resolveBase(params.get(param), "", { dev: meta.env.DEV === true, allowedCsv: meta.env.VITE_ALLOWED_BACKENDS, pageOrigin: location.origin });
  return v || null;
};

export const INDEXER = backendBase("indexer", "/indexer");
export const SOCIAL = backendBase("social", "/social");
export const SPONSOR = backendBase("sponsor", "/sponsor");
export const COPY = backendBase("copy", "/copy");
/** Ringside fee wallet: the only recipient a copy transaction may pay from the user's SOL. */
export const FEE_WALLET = meta.env.VITE_FEE_WALLET ?? "";
/** Our Jupiter fee token accounts (VITE_JUPITER_FEE_ACCOUNTS, same format as the copy service's JUPITER_FEE_ACCOUNTS); the only accounts a swap's platform fee may go to. Empty: not checked. */
export const JUPITER_FEE_ACCOUNTS: string[] = Object.values(parseFeeAccounts(meta.env.VITE_JUPITER_FEE_ACCOUNTS));
/** Expected gas sponsor (fee payer). When unset, the sponsor's own /health is asked. */
export const SPONSOR_ADDRESS = meta.env.VITE_SPONSOR_ADDRESS ?? "";

/** Paper-only build (VITE_PAPER_ONLY=1): no launch, spot, real perps or transactions. Fixed at build time; a link cannot change it. */
export const PAPER_ONLY = paperOnly(meta.env.VITE_PAPER_ONLY);
/** Throws in a paper-only build. Call before building, signing or sending any transaction. */
export const guardTx = (what: string) => assertTransactionsAllowed(PAPER_ONLY, what);
