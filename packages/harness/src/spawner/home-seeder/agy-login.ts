import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../../../platform/src/index.ts';
import { AGY_LEAF_RULES_OVERRIDE_BLOCK, AGY_LOGIN_FILES, mergeAgyAgentsRulesContent } from '../agy-home-policy.ts';
import { extractFsErrnoCode } from '../credential-errors.ts';
import { ensureOwnedPrivateDir, isStrictlyInsideRoot } from '../persistent-home-gc.ts';
import { copyFileAtomically } from './seed-directory.ts';

const AGY_LOCAL_SYNC_MAX_BYTES = 256 * 1024;

/**
 * One-way local agy profile sync. Copies login files + `mcp_config.json` and merges host
 * `config/AGENTS.md` with Leaf's override block via `mergeAgyAgentsRulesContent`, without ever
 * enumerating arbitrary personal state, hooks, or conversation history.
 */
export async function syncLocalAgyLogin(profile: string, homeDir: string): Promise<number> {
  const source = path.join(profile, 'antigravity-cli');
  const target = await ensureOwnedPrivateDir(path.join(homeDir, '.gemini', 'antigravity-cli'));
  if (!isStrictlyInsideRoot(target, homeDir, 2)) throw new Error('Invalid isolated agy login directory');
  const stat = async (file: string) => fsp.lstat(file).catch((err) => {
    if (extractFsErrnoCode(err) !== 'ENOENT') throw err;
    return null;
  });
  for (const dir of [profile, source]) {
    const st = await stat(dir);
    if (st && !st.isDirectory()) throw new Error('Refusing linked or invalid agy login directory');
  }
  let copied = 0;
  for (const name of [...AGY_LOGIN_FILES, 'mcp_config.json']) {
    const src = path.join(source, name);
    const dst = path.join(target, name);
    const srcStat = await stat(src);
    const dstStat = await stat(dst);
    if (dstStat && (!dstStat.isFile() || dstStat.nlink !== 1)) throw new Error('Invalid isolated agy login file');
    if (!srcStat) {
      // Honor host logout / MCP config removal. A keyring-only login can legitimately have no files.
      if (dstStat) await fsp.unlink(dst);
      continue;
    }
    if (!srcStat.isFile() || srcStat.nlink !== 1 || srcStat.size > AGY_LOCAL_SYNC_MAX_BYTES) {
      throw new Error('Refusing linked or invalid agy login file');
    }
    if (await copyFileAtomically(profile, src, dst, name, true, true, fsp.lstat, fsp.readFile)) copied++;
  }

  // Merge host global `config/AGENTS.md` with Leaf's override block (never syncing host `hooks.json`).
  const srcConfigDir = path.join(profile, 'config');
  const srcConfigStat = await stat(srcConfigDir);
  if (srcConfigStat && !srcConfigStat.isDirectory()) {
    throw new Error('Refusing linked or invalid agy config directory');
  }
  const dstConfigDir = await ensureOwnedPrivateDir(path.join(homeDir, '.gemini', 'config'));
  if (!isStrictlyInsideRoot(dstConfigDir, homeDir, 2)) {
    throw new Error('Invalid isolated agy config directory');
  }
  const srcAgents = path.join(srcConfigDir, 'AGENTS.md');
  const dstAgents = path.join(dstConfigDir, 'AGENTS.md');
  const srcAgentsStat = srcConfigStat ? await stat(srcAgents) : null;
  const dstAgentsStat = await stat(dstAgents);
  if (dstAgentsStat && (!dstAgentsStat.isFile() || dstAgentsStat.nlink !== 1)) {
    throw new Error('Invalid isolated agy rules file');
  }
  let nextAgentsContent = `${AGY_LEAF_RULES_OVERRIDE_BLOCK}\n`;
  if (srcAgentsStat) {
    if (!srcAgentsStat.isFile() || srcAgentsStat.nlink !== 1 || srcAgentsStat.size > AGY_LOCAL_SYNC_MAX_BYTES) {
      throw new Error('Refusing linked or invalid agy rules file');
    }
    const rawBuf = await fsp.readFile(srcAgents);
    if (rawBuf.includes(0)) {
      throw new Error('Refusing linked or invalid agy rules file');
    }
    nextAgentsContent = mergeAgyAgentsRulesContent(rawBuf.toString('utf8'));
  }
  let existingAgentsContent: string | null = null;
  if (dstAgentsStat) {
    existingAgentsContent = await fsp.readFile(dstAgents, 'utf8').catch(() => null);
  }
  if (existingAgentsContent !== nextAgentsContent) {
    const tmpAgents = path.join(
      dstConfigDir,
      `.AGENTS.md.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
    );
    await fsp.writeFile(tmpAgents, nextAgentsContent, { encoding: 'utf8', mode: 0o600 });
    try {
      await renameWithRetry(tmpAgents, dstAgents);
    } catch (err) {
      await fsp.unlink(tmpAgents).catch(() => {});
      throw err;
    }
    if (srcAgentsStat) copied++;
  }
  return copied;
}
