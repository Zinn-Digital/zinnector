/**
 * The published version.
 *
 * Declared rather than imported from package.json: `resolveJsonModule` would
 * inline the WHOLE manifest into the bundle, and a `--version` that disagrees
 * with the registry is worse than one that is a constant. `version.test.ts`
 * asserts this equals `package.json`, so the two cannot drift silently.
 */
export const VERSION = "0.1.13";
