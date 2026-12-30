export * from './desktop-update/types.ts';
export { parseSemver, compareSemver, isNewerVersion, sanitizeHttpUrl, normalizeSha256Digest, isDebianFamilyOsRelease, resolveLinuxPackagePreference, parseUpdateManifestWithReason } from './desktop-update/manifest.ts';
export { checkDesktopUpdate, resolveCurrentBuildSeq } from './desktop-update/check.ts';
export { handleDesktopUpdateRoute } from './desktop-update/route.ts';
