// Read-only systemd unit drift detection:
// Compares SHA-256 digests of deployed release unit templates (`leaf-*.{service,target}`)
// against installed host systemd units without mutating host state or failing on non-Linux / missing dirs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SYSTEMD_RELEASE_DIR = '';
export const DEFAULT_SYSTEMD_INSTALLED_DIR = '/etc/systemd/system';

const SYSTEMD_UNIT_FILE_RE = /^leaf-.*\.(?:service|target)$/;
const CORE_SYSTEMD_UNIT_RE =
  /^(?:leaf\.service|leaf-(?:kernel|execd|gateway|runner@)\.service)$/;

export type SystemdUnitDriftState = 'matched' | 'drifted' | 'broken_symlink' | 'missing_installed';

export interface SystemdUnitDriftEntry {
  unit: string;
  state: SystemdUnitDriftState;
  isCore: boolean;
  releasePath: string;
  installedPath: string;
  releaseSha256: string;
  releaseShort: string;
  installedSha256: string | null;
  installedShort: string | null;
}

export interface SystemdDriftReport {
  status: 'ok' | 'drifted' | 'unavailable';
  reason?: string;
  releaseDir: string;
  installedDir: string;
  checked: number;
  matchedCount: number;
  driftedCount: number;
  missingCoreCount: number;
  matched: string[];
  drifted: SystemdUnitDriftEntry[];
  missingInstalled: SystemdUnitDriftEntry[];
  missingCore: string[];
  units: SystemdUnitDriftEntry[];
}

export interface CheckSystemdDriftOptions {
  releaseDir?: string;
  installedDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Optional custom SHA-256 file hasher (e.g. stat-fingerprint memoized hasher); throws ErrnoException on error. */
  hashFileHex?: (filePath: string) => string;
}

type FileHashResult =
  | { ok: true; sha256: string }
  | { ok: false; code: string };

function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code ? code : 'UNKNOWN';
}

function sha256FileHex(filePath: string): FileHashResult {
  try {
    const data = fs.readFileSync(filePath);
    return { ok: true, sha256: crypto.createHash('sha256').update(data).digest('hex') };
  } catch (err) {
    return { ok: false, code: errnoCode(err) };
  }
}

function makeUnavailableReport(
  reason: string,
  releaseDir: string,
  installedDir: string,
): SystemdDriftReport {
  return {
    status: 'unavailable',
    reason,
    releaseDir,
    installedDir,
    checked: 0,
    matchedCount: 0,
    driftedCount: 0,
    missingCoreCount: 0,
    matched: [],
    drifted: [],
    missingInstalled: [],
    missingCore: [],
    units: [],
  };
}

export function isCoreSystemdUnit(unitName: string): boolean {
  return CORE_SYSTEMD_UNIT_RE.test(unitName);
}

export function checkSystemdUnitDrift(opts: CheckSystemdDriftOptions = {}): SystemdDriftReport {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const explicitRelease = opts.releaseDir?.trim() || env.LEAF_SYSTEMD_RELEASE_DIR?.trim();
  const explicitInstalled = opts.installedDir?.trim() || env.LEAF_SYSTEMD_INSTALLED_DIR?.trim();
  const releaseDir = explicitRelease || DEFAULT_SYSTEMD_RELEASE_DIR;
  const installedDir = explicitInstalled || DEFAULT_SYSTEMD_INSTALLED_DIR;

  if (platform !== 'linux' && !explicitRelease && !explicitInstalled) {
    return makeUnavailableReport(`unsupported_platform:${platform}`, releaseDir, installedDir);
  }

  if (!releaseDir) {
    return makeUnavailableReport('release_dir_not_configured', releaseDir, installedDir);
  }

  let releaseEntries: string[];
  try {
    const st = fs.statSync(releaseDir);
    if (!st.isDirectory()) {
      return makeUnavailableReport('release_dir_not_directory', releaseDir, installedDir);
    }
    fs.accessSync(releaseDir, fs.constants.R_OK | fs.constants.X_OK);
    releaseEntries = fs
      .readdirSync(releaseDir)
      .filter((name) => SYSTEMD_UNIT_FILE_RE.test(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    const code = errnoCode(err);
    const reason =
      code === 'ENOENT'
        ? 'release_dir_missing'
        : code === 'EACCES' || code === 'EPERM'
          ? 'release_dir_unreadable'
          : `release_dir_error:${code}`;
    return makeUnavailableReport(reason, releaseDir, installedDir);
  }

  try {
    const st = fs.statSync(installedDir);
    if (!st.isDirectory()) {
      return makeUnavailableReport('installed_dir_not_directory', releaseDir, installedDir);
    }
    fs.accessSync(installedDir, fs.constants.R_OK | fs.constants.X_OK);
  } catch (err) {
    const code = errnoCode(err);
    const reason =
      code === 'ENOENT'
        ? 'installed_dir_missing'
        : code === 'EACCES' || code === 'EPERM'
          ? 'installed_dir_unreadable'
          : `installed_dir_error:${code}`;
    return makeUnavailableReport(reason, releaseDir, installedDir);
  }

  const units: SystemdUnitDriftEntry[] = [];
  const matched: string[] = [];
  const drifted: SystemdUnitDriftEntry[] = [];
  const missingInstalled: SystemdUnitDriftEntry[] = [];
  const missingCore: string[] = [];
  const unreadableErrors: string[] = [];

  const hashFile = (filePath: string): FileHashResult => {
    if (!opts.hashFileHex) return sha256FileHex(filePath);
    try {
      return { ok: true, sha256: opts.hashFileHex(filePath) };
    } catch (err) {
      return { ok: false, code: errnoCode(err) };
    }
  };

  for (const unit of releaseEntries) {
    const releasePath = path.join(releaseDir, unit);
    const installedPath = path.join(installedDir, unit);
    const releaseHash = hashFile(releasePath);
    if (!releaseHash.ok) {
      unreadableErrors.push(`release:${unit}:${releaseHash.code}`);
      continue;
    }

    const releaseSha256 = releaseHash.sha256;
    const isCore = isCoreSystemdUnit(unit);
    const releaseShort = releaseSha256.slice(0, 8);

    let installedLstat: fs.Stats | null = null;
    try {
      installedLstat = fs.lstatSync(installedPath);
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'ENOENT') {
        unreadableErrors.push(`installed:${unit}:${code}`);
        continue;
      }
    }

    if (installedLstat === null) {
      const entry: SystemdUnitDriftEntry = {
        unit,
        state: 'missing_installed',
        isCore,
        releasePath,
        installedPath,
        releaseSha256,
        releaseShort,
        installedSha256: null,
        installedShort: null,
      };
      units.push(entry);
      missingInstalled.push(entry);
      if (isCore) missingCore.push(unit);
      continue;
    }

    const installedHash = hashFile(installedPath);
    if (!installedHash.ok) {
      if (
        installedLstat.isSymbolicLink() &&
        (installedHash.code === 'ENOENT' || installedHash.code === 'ELOOP' || installedHash.code === 'ENOTDIR')
      ) {
        const entry: SystemdUnitDriftEntry = {
          unit,
          state: 'broken_symlink',
          isCore,
          releasePath,
          installedPath,
          releaseSha256,
          releaseShort,
          installedSha256: null,
          installedShort: null,
        };
        units.push(entry);
        drifted.push(entry);
        continue;
      }
      if (installedHash.code === 'ENOENT') {
        const entry: SystemdUnitDriftEntry = {
          unit,
          state: 'missing_installed',
          isCore,
          releasePath,
          installedPath,
          releaseSha256,
          releaseShort,
          installedSha256: null,
          installedShort: null,
        };
        units.push(entry);
        missingInstalled.push(entry);
        if (isCore) missingCore.push(unit);
        continue;
      }
      unreadableErrors.push(`installed:${unit}:${installedHash.code}`);
      continue;
    }

    const installedSha256 = installedHash.sha256;
    const installedShort = installedSha256.slice(0, 8);
    const isMatch = installedSha256 === releaseSha256;
    const entry: SystemdUnitDriftEntry = {
      unit,
      state: isMatch ? 'matched' : 'drifted',
      isCore,
      releasePath,
      installedPath,
      releaseSha256,
      releaseShort,
      installedSha256,
      installedShort,
    };
    units.push(entry);
    if (isMatch) {
      matched.push(unit);
    } else {
      drifted.push(entry);
    }
  }

  if (unreadableErrors.length === 0 && releaseEntries.length > 0 && units.length === 0) {
    return makeUnavailableReport('release_units_unreadable', releaseDir, installedDir);
  }

  return {
    ...(unreadableErrors.length > 0
      ? { status: 'unavailable' as const, reason: `unreadable_units:${unreadableErrors.slice(0, 4).join(',')}` }
      : { status: (drifted.length > 0 ? 'drifted' : 'ok') as 'drifted' | 'ok' }),
    releaseDir,
    installedDir,
    checked: units.length,
    matchedCount: matched.length,
    driftedCount: drifted.length,
    missingCoreCount: missingCore.length,
    matched,
    drifted,
    missingInstalled,
    missingCore,
    units,
  };
}

export function formatSystemdDriftLines(report: SystemdDriftReport): string[] {
  if (report.status === 'unavailable') {
    return [`systemd: UNAVAILABLE (${report.reason ?? 'unavailable'})`];
  }
  if (report.drifted.length > 0) {
    const lines = [
      `systemd: DRIFT DETECTED (drifted=${report.driftedCount}, matched=${report.matchedCount}, checked=${report.checked})`,
    ];
    for (const d of report.drifted) {
      const instLabel = d.installedShort ?? (d.state === 'broken_symlink' ? 'broken_symlink' : 'missing');
      lines.push(
        `  [WARN] systemd unit drift: ${d.unit} (installed=${instLabel} != release=${d.releaseShort})`,
      );
    }
    if (report.missingCore.length > 0) {
      lines.push(`  [INFO] systemd core units not installed: ${report.missingCore.join(', ')}`);
    }
    return lines;
  }
  const lines = [`systemd: OK (matched=${report.matchedCount}, checked=${report.checked})`];
  if (report.missingCore.length > 0) {
    lines.push(`  [INFO] systemd core units not installed: ${report.missingCore.join(', ')}`);
  }
  return lines;
}

export function formatSystemdDriftSummaryLine(rawDrift: unknown): string | null {
  if (!rawDrift || typeof rawDrift !== 'object' || Array.isArray(rawDrift)) return null;
  const r = rawDrift as Partial<SystemdDriftReport>;
  if (r.status === 'unavailable' && typeof r.reason === 'string' && /unreadable/.test(r.reason)) {
    return `[WARN] systemd drift check unavailable: ${r.reason}`;
  }
  if (r.status !== 'drifted' || !Array.isArray(r.drifted) || r.drifted.length === 0) return null;
  const items = r.drifted
    .slice(0, 4)
    .map((d) => `${d.unit}(${d.installedShort ?? (d.state === 'broken_symlink' ? 'broken_symlink' : 'missing')}!=${d.releaseShort})`)
    .join(', ');
  const suffix = r.drifted.length > 4 ? ` +${r.drifted.length - 4} more` : '';
  return `[WARN] systemd unit drift (${r.drifted.length}): ${items}${suffix}`;
}
