export const DEFAULT_UPDATE_MANIFEST_URL = 'https://github.com/jailbreak07/leaf-agent/releases/latest/download/latest.json';
export const DEFAULT_UPDATE_DOWNLOAD_URL = 'https://github.com/jailbreak07/leaf-agent/releases/latest';
export const DEFAULT_UPDATE_CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_UPDATE_ERROR_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 3_500;
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_RELEASE_NOTES_CHARS = 600;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly string[];
  readonly build: string | null;
  readonly normalized: string;
}

export interface ParsedUpdateManifest {
  readonly version: string;
  readonly downloadUrl: string | null;
  readonly releaseNotes: string | null;
  readonly publishedAt: string | null;
  readonly builtAt?: string | null;
  readonly buildSeq?: number | null;
  readonly buildSha: string | null;
  readonly sha256: string | null;
  readonly sizeBytes?: number | null;
  readonly platformSupported?: boolean;
}

export type LinuxPackageFormat = 'appimage' | 'deb';

export interface LinuxPackageProbeOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly isAppImage?: boolean;
  readonly linuxPackageFormat?: LinuxPackageFormat;
  readonly execPath?: string;
  readonly osReleaseContent?: string | null;
  readonly debianVersionExists?: boolean;
  readonly dpkgExists?: boolean;
}

export type DesktopUpdateCheckStatus =
  | 'update_available'
  | 'up_to_date'
  | 'disabled'
  | 'offline'
  | 'error';

export interface DesktopUpdateCheckResult {
  readonly ok: true;
  readonly status: DesktopUpdateCheckStatus;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly latestBuildSha: string | null;
  readonly sha256: string | null;
  readonly sizeBytes?: number | null;
  readonly updateAvailable: boolean;
  readonly downloadUrl: string | null;
  readonly releaseNotes: string | null;
  readonly publishedAt: string | null;
  readonly checkedAt: string;
  readonly cached: boolean;
  readonly message?: string;
}

export interface CheckDesktopUpdateOptions extends Omit<LinuxPackageProbeOptions, 'env'> {
  readonly force?: boolean;
  readonly currentVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}
