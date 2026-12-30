// Pure-Node POSIX USTAR (`ustar\0`) / PAX (`x`/`g`) / GNU LongLink (`L`/`K`) tar archive
// security validator & base64 chunk codecs for @leaf/node.
// Fail-closed against gzip bombs, tar-slip (`..`, absolute, drive, `~`, `\`, NUL), disallowed
// special-file typeflags, hardlink escapes, and 1-hop/2-hop/N-hop or Unicode/case-folded APFS
// symlink-chain escapes. Zero dependency on macOS `taskpolicy` or Cargo.

export {
  DEFAULT_DESKTOP_BUILD_CHUNK_BYTES,
  DEFAULT_MAX_TAR_ENTRIES,
  DesktopBuildGuardrailError,
  MAX_TAR_METADATA_HEADER_BYTES,
  MAX_UNCOMPRESSED_TAR_BYTES,
  reassembleBase64Chunks,
  type AssertSafeTarArchiveAsyncOptions,
  type AssertSafeTarArchiveOptions,
  type DesktopBuildGuardrailErrorCode,
  type ValidatedTarArchiveInfo,
} from './tar-archive-validator/contract.ts';

export {
  assertSafeTarArchiveAsync,
  assertSafeTarArchiveSync,
} from './tar-archive-validator/io-runners.ts';
