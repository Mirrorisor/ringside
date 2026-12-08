// @arcium-hq/client does `import anchor from "@anchor-lang/core"`, but Anchor's browser build has no default export.
// Only for that importer (vite.config.ts), hand it the namespace as the default.
import * as anchor from "@anchor-lang/core";
export * from "@anchor-lang/core";
export default anchor;
