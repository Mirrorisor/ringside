# App polish (branch `polish-app`, off `harden-and-run`)

Local only: nothing was pushed or deployed. The app is the paper-only client (`client/app`, built with `VITE_PAPER_ONLY=1`).

## What changed

| Area | Change | Where |
|---|---|---|
| First load | A **"Top markets to try"** strip with real prices, 24 h change and a plain leverage line ("Tier 0 · up to 2x", "Major · up to 20x"). It picks the biggest priced, tradable markets and always mixes one major and one memecoin when both exist. Placeholders (skeleton cards and rows) show while loading, so the screen is never blank. | `help.ts` `pickFeatured`, `helpui.ts`, `ui.ts` `drawFeatured` |
| Dashes | A list row with no 24 h history says "no 24h data" (with a tooltip) instead of a bare dash. | `ui.ts` `chgNode` |
| Walkthrough | Three steps (pick a market, size and leverage, open and manage). Dismissible with **Hide**, remembered in `localStorage` (`ringside.paper.onboarded.v1`), and brought back by a **How it works** link. Storage errors (private mode) are tolerated. | `help.ts`, `helpui.ts` |
| Tooltips | An (i) button on: leverage, risk tier, mark / spot / worse-of fill / TWAP ±15% (market header), open fee, liquidation price, slippage / price limit, ADL (positions, vault), bonding-curve graduation (about card), vault / LP risk. Tap, click or keyboard; Esc or a tap elsewhere closes; the popover stays on screen on phones. The (i) buttons still work on the locked signed-out ticket. | `helpui.ts` `tip` |
| Glossary | All 13 terms in one collapsible card on the home screen. Numbers in it are checked against `src/perps/math.ts` and `src/paper/tiers.ts` by a test. | `help.ts` `GLOSSARY`, `test/polish.test.mjs` |
| Paper vs devnet | The header badge tooltip and a footer say: paper mode, simulated fills, no devnet or mainnet transactions; the on-chain program is only being tested on devnet. | `help.ts` `NETWORK_LABEL`, `PAPER_FOOTER` |
| Risk | The vault card opens with a "Risk" box: depositors can lose money, because the vault pays traders when they win. | `help.ts` `VAULT_RISK` |
| Errors and empty states | "Failed to fetch" and timeouts become plain sentences; list failures get a **Try again** button; "no match" explains what to do next. | `help.ts` `friendlyError` |
| Layout | Top-market cards scroll sideways on phones; focus rings on the new controls; skeleton animation respects `prefers-reduced-motion`. | `index.html` (end of the style block) |

## Behaviour changes to existing tests

- The signed-out ticket used to set `inert` on the whole `.tk` card. Now its inputs and buttons are `inert` one by one so the (i) help stays usable. The e2e test checks `#pCol` instead.
- The row text for "no history" is "no 24h data" (was "—"); "No paper market matches." now carries the query.

## Tests and commands (Ubuntu, same toolchain as HARDENING.md)

```bash
cd client
npx tsc --noEmit                        # server and shared code
npx tsc --noEmit -p tsconfig.app.json   # browser app
npm test                                # unit tests, now including test/polish.test.mjs
npm run test:e2e                        # Playwright against the real paper server (needs google-chrome)
node test/e2e/shots.mjs ../screenshots-polish/after both   # desktop 1280x800 and phone 390x844 tour
```

Screenshots: `screenshots-polish/before/` (original) and `screenshots-polish/after/`, files prefixed `d-` (desktop) and `m-` (phone); `*-viewport.png` is the first screen only.

## Not done / caveats

- No market is auto-opened on load. The app is a market list first, and the e2e flows depend on that; the Top markets strip gives populated numbers on the first screen instead.
- The slippage tip lives inside the collapsed "Slippage" section, which is locked while signed out; it is in the glossary too.
- Colour contrast was checked by eye against the existing dark tokens, not with an automated audit.
- Not deployed: the live site shows none of this until the maintainer builds and deploys it.
