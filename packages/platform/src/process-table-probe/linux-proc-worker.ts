// Inline worker_threads script for off-main-thread coalesced Linux `/proc` envelope scans.

export const LINUX_PROC_WORKER_CODE = `'use strict';
const fs = require('node:fs');
const { parentPort } = require('node:worker_threads');

const DIGITS_RE = /^\\d+$/;
const ENV_PREFIX = Buffer.from('LEAF_ENVELOPE_ID=', 'utf8');
const STAT_BUF = Buffer.allocUnsafe(4096);
const ENVIRON_BUF = Buffer.allocUnsafe(256 * 1024);

function isZombie(state) {
  return Boolean(state && state.startsWith('Z'));
}

function readProcStat(pid) {
  let fd = null;
  try {
    fd = fs.openSync('/proc/' + pid + '/stat', 'r');
    const n = fs.readSync(fd, STAT_BUF, 0, STAT_BUF.length, 0);
    if (n <= 0) return null;
    const statContent = STAT_BUF.subarray(0, n).toString('utf8');
    const rparen = statContent.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = statContent.slice(rparen + 1).trim().split(/\\s+/);
    if (fields.length <= 19) return null;
    const state = fields[0];
    const ppid = Number.parseInt(fields[1] || '', 10);
    const pgid = Number.parseInt(fields[2] || '', 10);
    const startTime = fields[19];
    if (!state || !Number.isFinite(ppid) || !Number.isFinite(pgid) || !startTime) return null;
    const cpuTicks = Number(fields[11]) + Number(fields[12]) + Number(fields[13]) + Number(fields[14]);
    const out = { pid, startTime, ppid, pgid, state };
    if (Number.isSafeInteger(cpuTicks)) out.cpuTicks = cpuTicks;
    return out;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readProcEnvelopeIds(pid) {
  let fd = null;
  try {
    fd = fs.openSync('/proc/' + pid + '/environ', 'r');
    let offset = 0;
    while (offset < ENVIRON_BUF.length) {
      const n = fs.readSync(fd, ENVIRON_BUF, offset, ENVIRON_BUF.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const raw = ENVIRON_BUF.subarray(0, offset);
    let values = null;
    for (let start = 0; start < raw.length; ) {
      let end = raw.indexOf(0, start);
      if (end === -1) end = raw.length;
      const len = end - start;
      if (len > ENV_PREFIX.length && raw.subarray(start, start + ENV_PREFIX.length).equals(ENV_PREFIX)) {
        const val = raw.subarray(start + ENV_PREFIX.length, end).toString('utf8');
        if (values === null) values = [val];
        else values.push(val);
      }
      start = end + 1;
    }
    return values;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

parentPort.on('message', (msg) => {
  const myEuid = msg.myEuid;
  const queries = msg.queries;
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    parentPort.postMessage({
      batchId: msg.batchId,
      procScans: 0,
      environReads: 0,
      results: queries.map((q) => ({ queryId: q.queryId, targets: [], exemptPids: [], skippedRecycledPids: [] })),
    });
    return;
  }

  const all = new Map();
  const startBigByPid = new Map();
  for (let i = 0; i < entries.length; i += 1) {
    const name = entries[i];
    if (!DIGITS_RE.test(name)) continue;
    const pid = Number.parseInt(name, 10);
    if (pid <= 2) continue;
    const ident = readProcStat(pid);
    if (ident && !isZombie(ident.state) && ident.ppid !== 2) {
      all.set(pid, ident);
      if (DIGITS_RE.test(ident.startTime)) {
        startBigByPid.set(pid, BigInt(ident.startTime));
      }
    }
  }

  let environReads = 0;
  const uidByPid = new Map();
  const envIdsByPid = new Map();

  function getUid(pid) {
    if (uidByPid.has(pid)) return uidByPid.get(pid);
    let uid = -1;
    try {
      uid = fs.statSync('/proc/' + pid).uid;
    } catch {
      uid = -1;
    }
    uidByPid.set(pid, uid);
    return uid;
  }

  function hasEnvelopeTag(pid, envelopeId) {
    if (myEuid > 0 && getUid(pid) !== myEuid) return false;
    let vals;
    if (envIdsByPid.has(pid)) {
      vals = envIdsByPid.get(pid);
    } else {
      environReads += 1;
      vals = readProcEnvelopeIds(pid);
      envIdsByPid.set(pid, vals);
    }
    return Boolean(vals && vals.includes(envelopeId));
  }

  const results = [];
  for (let qi = 0; qi < queries.length; qi += 1) {
    const q = queries[qi];
    const selfPid = q.selfPid;
    const rootPid = q.rootPid;
    const rootPgid = q.rootPgid !== undefined ? q.rootPgid : rootPid;
    const expectedRoot = q.rootIdentity || null;
    const envelopeId = q.envelopeId;
    const leaderKnownExited = Boolean(q.leaderKnownExited);
    const minStartBig = q.minStartTime && DIGITS_RE.test(q.minStartTime) ? BigInt(q.minStartTime) : null;

    const skippedRecycledPids = [];
    let rootRecycled = false;
    const candidateLeaderPid = expectedRoot ? expectedRoot.pid : (rootPid !== undefined ? rootPid : (leaderKnownExited ? rootPgid : undefined));
    const taggedPids = new Set();

    if (expectedRoot) {
      const liveExpected = expectedRoot.pid !== selfPid ? all.get(expectedRoot.pid) : undefined;
      if (liveExpected && liveExpected.startTime !== expectedRoot.startTime) {
        skippedRecycledPids.push(expectedRoot.pid);
        if (rootPid === undefined || rootPid === expectedRoot.pid) {
          rootRecycled = true;
        }
      }
    } else if (leaderKnownExited && candidateLeaderPid !== undefined && candidateLeaderPid !== selfPid && all.has(candidateLeaderPid)) {
      if (envelopeId && hasEnvelopeTag(candidateLeaderPid, envelopeId)) {
        taggedPids.add(candidateLeaderPid);
      } else {
        skippedRecycledPids.push(candidateLeaderPid);
        rootRecycled = true;
      }
    }

    const recycledRootPid = rootRecycled ? candidateLeaderPid : undefined;
    const allowRootTree = !rootRecycled;
    const allowPgid = !rootRecycled || (rootPgid !== undefined && rootPgid !== candidateLeaderPid);

    const matched = new Set();
    for (const [pid, ident] of all) {
      if (pid === selfPid) continue;
      if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
      if (
        (allowRootTree && rootPid !== undefined && (pid === rootPid || ident.ppid === rootPid)) ||
        (allowPgid && rootPgid !== undefined && ident.pgid === rootPgid) ||
        taggedPids.has(pid)
      ) {
        matched.add(pid);
      }
    }

    let grew = true;
    while (grew) {
      grew = false;
      for (const [pid, ident] of all) {
        if (pid === selfPid || matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
        if (ident.ppid !== undefined && matched.has(ident.ppid)) {
          matched.add(pid);
          grew = true;
        }
      }
    }

    if (envelopeId) {
      let addedTag = false;
      for (const [pid] of all) {
        if (pid === selfPid || matched.has(pid)) continue;
        if (recycledRootPid !== undefined && pid === recycledRootPid) continue;
        if (minStartBig !== null) {
          const pStart = startBigByPid.get(pid);
          if (pStart !== undefined && pStart < minStartBig) continue;
        }
        if (hasEnvelopeTag(pid, envelopeId)) {
          matched.add(pid);
          addedTag = true;
        }
      }
      if (addedTag) {
        let grewAfterTag = true;
        while (grewAfterTag) {
          grewAfterTag = false;
          for (const [pid, ident] of all) {
            if (pid === selfPid || matched.has(pid) || (recycledRootPid !== undefined && pid === recycledRootPid)) continue;
            if (ident.ppid !== undefined && matched.has(ident.ppid)) {
              matched.add(pid);
              grewAfterTag = true;
            }
          }
        }
      }
    }

    const targets = [];
    for (const pid of matched) {
      const ident = all.get(pid);
      if (ident) targets.push(ident);
    }
    results.push({ queryId: q.queryId, targets, exemptPids: [], skippedRecycledPids });
  }

  parentPort.postMessage({
    batchId: msg.batchId,
    procScans: 1,
    environReads,
    results,
  });
});
`;
