/**
 * The domain the unlock text (v2) and the view-key text name. Production builds pin it (`VITE_RINGSIDE_DOMAIN`, for example app.ringsideperps.com) so the keys
 * never depend on where the page happens to be served from; without it (dev only) it is the page's own host. When the page is served from another host
 * than the pinned one, `ok` is false and the page signs nothing.
 */
export function resolveDomain(pinned: string, host: string): { domain: string; ok: boolean } {
  const p = pinned.trim().toLowerCase();
  const h = host.trim().toLowerCase();
  if (!p) return { domain: h, ok: h !== "" };
  return { domain: p, ok: h === p };
}
