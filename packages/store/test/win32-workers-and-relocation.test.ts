import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveExportWorkerUrl } from '../src/export-worker.ts';
import { resolveSearchWorkerUrl } from '../src/gateway-search/search-worker.ts';
import { isReleaseReadOnlyDir, resolveReadOnlyReleaseRoots } from '../src/host-deliverables.ts';
import { normalizeWorkspaceRootKey, relativeReport } from '../src/workspace-export.ts';

describe('win32 export worker URLs, release-root guards, and report_workspace relocation', () => {
  it('resolveExportWorkerUrl returns encoded file: URLs for Windows paths with spaces, hashes, and bundled chunks', () => {
    const srcUrl = resolveExportWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/src/export-worker.TS',
      {
        platform: 'win32',
        existsSync: (p) => p.toLowerCase().endsWith('export-worker.ts'),
      },
    );
    assert.ok(srcUrl instanceof URL);
    assert.equal(srcUrl.protocol, 'file:');
    assert.equal(
      srcUrl.href,
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/src/export-worker.ts',
    );

    const bundledUrl = resolveExportWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/cli/dist/_chunks/chunk-abc.js',
      {
        platform: 'win32',
        runtimeRoot: 'C:\\Program Files\\Leaf Agent #1',
        existsSync: (p) => p === 'C:\\Program Files\\Leaf Agent #1\\packages\\store\\dist\\export-worker.js',
      },
    );
    assert.ok(bundledUrl instanceof URL);
    assert.equal(bundledUrl.protocol, 'file:');
    assert.equal(
      bundledUrl.href,
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/dist/export-worker.js',
    );
  });

  it('resolveSearchWorkerUrl returns encoded file: URLs for Windows source and bundled chunks', () => {
    const srcUrl = resolveSearchWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/src/gateway-search/search-worker.TS',
      {
        platform: 'win32',
        existsSync: (p) => p.toLowerCase().endsWith('search-worker.ts'),
      },
    );
    assert.equal(
      srcUrl.href,
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/src/gateway-search/search-worker.ts',
    );

    const bundledUrl = resolveSearchWorkerUrl(
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/gateway/dist/_chunks/chunk-abc.js',
      {
        platform: 'win32',
        runtimeRoot: 'C:\\Program Files\\Leaf Agent #1',
        existsSync: (p) =>
          p === 'C:\\Program Files\\Leaf Agent #1\\packages\\store\\dist\\gateway-search\\search-worker.js',
      },
    );
    assert.equal(
      bundledUrl.href,
      'file:///C:/Program%20Files/Leaf%20Agent%20%231/packages/store/dist/gateway-search/search-worker.js',
    );
  });

  it('host-deliverables release root checks preserve Windows drive colons and compare case-insensitively', () => {
    const roots = resolveReadOnlyReleaseRoots(
      {
        leaf_releases_dir: 'C:\\Program Files\\Leaf\\releases',
        LEAF_CURRENT_DIR: 'D:\\Leaf\\current',
        LEAF_FORBIDDEN_WORKTREE_ROOTS: 'E:\\,\\\\Server\\Share\\Immutable;F:\\Locked\\App',
      },
      'win32',
    );
    assert.ok(roots.includes('c:/program files/leaf/releases'));
    assert.ok(roots.includes('d:/leaf/current'));
    assert.ok(roots.includes('e:/'));
    assert.ok(roots.includes('//server/share/immutable'));
    assert.ok(roots.includes('f:/locked/app'));

    assert.equal(
      isReleaseReadOnlyDir('c:\\program files\\leaf\\RELEASES\\v2\\app', roots, 'win32'),
      true,
    );
    assert.equal(
      isReleaseReadOnlyDir('\\\\?\\C:\\Program Files\\Leaf\\releases\\v2', roots, 'win32'),
      true,
    );
    assert.equal(isReleaseReadOnlyDir('e:\\any\\subdir', roots, 'win32'), true);
    assert.equal(isReleaseReadOnlyDir('\\\\server\\share\\immutable\\sub', roots, 'win32'), true);
    assert.equal(
      isReleaseReadOnlyDir('C:\\Program Files\\Leaf\\releases-user\\ws', roots, 'win32'),
      false,
    );
    assert.equal(isReleaseReadOnlyDir('C:\\Users\\Alice\\LeafAgent', roots, 'win32'), false);
  });

  it('workspace-export normalizes and relocates deliverables across Windows drives, UNC shares, extended prefixes, and NTFS casing', () => {
    const registeredRoots = new Set<string>([
      normalizeWorkspaceRootKey('C:\\Users\\Alice\\LeafAgent', 'win32'),
      normalizeWorkspaceRootKey('D:\\Reports\\Workspace', 'win32'),
      normalizeWorkspaceRootKey('\\\\FileServer\\TeamShare\\LeafWS', 'win32'),
      normalizeWorkspaceRootKey('E:\\', 'win32'),
    ]);
    const matches = (root: string) => registeredRoots.has(normalizeWorkspaceRootKey(root, 'win32'));

    // Case-insensitive drive + path + backslashes
    assert.equal(
      relativeReport('c:\\users\\alice\\leafagent\\deliverables\\I42\\report.html', matches, 'win32'),
      'deliverables/I42/report.html',
    );
    // Forward-slash Windows path + capitalized Deliverables segment on NTFS
    assert.equal(
      relativeReport('C:/Users/Alice/LeafAgent/Deliverables/I42/summary.md', matches, 'win32'),
      'deliverables/I42/summary.md',
    );
    // Extended-length \\?\ prefix
    assert.equal(
      relativeReport('\\\\?\\C:\\Users\\Alice\\LeafAgent\\deliverables\\I42\\long.html', matches, 'win32'),
      'deliverables/I42/long.html',
    );
    // Cross-drive relocation (D: alongside C:)
    assert.equal(
      relativeReport('d:\\reports\\workspace\\deliverables\\I99\\plan.md', matches, 'win32'),
      'deliverables/I99/plan.md',
    );
    // UNC and \\?\UNC\ shares
    assert.equal(
      relativeReport('\\\\fileserver\\teamshare\\leafws\\deliverables\\I7\\share.html', matches, 'win32'),
      'deliverables/I7/share.html',
    );
    assert.equal(
      relativeReport('\\\\?\\UNC\\FileServer\\TeamShare\\LeafWS\\deliverables\\I7\\share2.html', matches, 'win32'),
      'deliverables/I7/share2.html',
    );
    // Drive root workspace (E:\)
    assert.equal(
      relativeReport('E:\\deliverables\\I5\\root.md', matches, 'win32'),
      'deliverables/I5/root.md',
    );
    // Mismatched drive or traversal must be rejected
    assert.equal(
      relativeReport('F:\\Users\\Alice\\LeafAgent\\deliverables\\I42\\report.html', matches, 'win32'),
      undefined,
    );
    assert.equal(
      relativeReport('C:\\Users\\Alice\\LeafAgent\\deliverables\\..\\secret.txt', matches, 'win32'),
      undefined,
    );
  });
});
