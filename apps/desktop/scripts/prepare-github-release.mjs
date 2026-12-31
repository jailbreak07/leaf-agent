#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { desktopBuildTime, isDesktopBuiltAt } from './desktop-build-time.mjs';
import { buildImmutableInstallerFilename, PLATFORM_SPECS } from '../../../scripts/ci-desktop-remote.mjs';
import { formatSha256Sums } from './generate-release-manifest.mjs';
import { parseReleaseTagVersion } from './verify-desktop-version.mjs';

const [input, output] = process.argv.slice(2);
const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository, GITHUB_SHA: sha } = process.env;
const version = parseReleaseTagVersion(tag);
if (!input || !output || !/^[\w.-]+\/[\w.-]+$/.test(repository ?? '') || !/^[a-f0-9]{40}$/.test(sha ?? '')) {
  throw new Error('Expected input and output directories, GITHUB_REPOSITORY and GITHUB_SHA');
}
const buildSha = sha.slice(0, 8);
const releases = `https://github.com/${repository}/releases`;
const installers = {
  macos: { '.dmg': 'macos-arm64' },
  windows: { '-setup.exe': 'windows-x64' },
  linux: { '.AppImage': 'linux-x64-appimage', '.deb': 'linux-x64-deb' },
};

const files = [];
const platforms = {};
let build;
for (const [platform, formats] of Object.entries(installers)) {
  const dir = path.join(input, `leaf-desktop-${platform}-${PLATFORM_SPECS[platform].targetTriple}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest.platform !== platform || manifest.version !== version || manifest.buildSha !== buildSha) {
    throw new Error(`Expected ${platform} build for ${tag} at ${buildSha}`);
  }
  const { builtAt, buildSeq } = manifest;
  if (!isDesktopBuiltAt(builtAt) || (build && builtAt !== build.builtAt) ||
      buildSeq !== desktopBuildTime(new Date(builtAt)).buildSeq) {
    throw new Error(`Invalid or inconsistent build time for ${platform}`);
  }
  build ??= { buildSha, builtAt, buildSeq };

  // Only use regular files from this download. Manifest paths refer to other runners.
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const [suffix, kind] of Object.entries(formats)) {
    const matches = entries.filter(entry => entry.isFile() && entry.name.endsWith(suffix));
    if (matches.length !== 1) throw new Error(`Expected exactly one ${platform} *${suffix}`);
    const original = matches[0].name;
    const source = path.join(dir, original);
    const sizeBytes = fs.statSync(source).size;
    if (!sizeBytes) throw new Error(`Empty installer: ${original}`);
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(source)) hash.update(chunk);
    const sha256 = hash.digest('hex');
    const expected = manifest.artifacts.find(entry => entry.kind === 'file' && entry.name === original);
    if (expected?.sizeBytes !== sizeBytes || expected.sha256 !== sha256) {
      throw new Error(`Installer does not match manifest: ${original}`);
    }

    const name = buildImmutableInstallerFilename(kind, version, buildSha);
    files.push({ kind: 'file', name, source, sha256 });
    platforms[kind] = {
      url: `${releases}/download/${tag}/${name}`,
      ...build, sha256, sizeBytes,
    };
  }
}

const latest = {
  version, ...build,
  publishedAt: build.builtAt,
  downloadUrl: `${releases}/tag/${tag}`,
  platforms,
};
// Require a new directory so a retry cannot pick up stale assets.
fs.mkdirSync(output);
for (const file of files) fs.copyFileSync(file.source, path.join(output, file.name));
fs.writeFileSync(path.join(output, 'SHA256SUMS.txt'), formatSha256Sums(files));
fs.writeFileSync(path.join(output, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);

// Keep the guide out of the uploaded assets and use the exact names in this tag's checksum list.
const dmg = path.basename(platforms['macos-arm64'].url);
const exe = path.basename(platforms['windows-x64'].url);
const deb = path.basename(platforms['linux-x64-deb'].url);
const appImage = path.basename(platforms['linux-x64-appimage'].url);
const guide = `## 首次打开说明 / First-Launch Unsigned App Guide

请把安装包和 [SHA256SUMS.txt](${releases}/download/${tag}/SHA256SUMS.txt) 下载到同一目录，在该目录中执行对应的校验命令。仅在信任来源且校验通过后继续。

Download the installer and checksum file to the same folder. Run the command for your system there. Continue only if you trust the source and the checksum matches.

### macOS · 未经 Apple 公证 / Not notarized

\`\`\`bash
grep -F '  ${dmg}' SHA256SUMS.txt | shasum -a 256 -c -
\`\`\`

校验显示 \`OK\` 后，将 \`Leaf Agent.app\` 拖入「应用程序（/Applications）」。若提示「已损坏，无法打开」或「无法验证开发者」，在终端执行以下命令，然后重新双击打开。

After you see \`OK\`, drag \`Leaf Agent.app\` into \`/Applications\`. If macOS says the app “is damaged and can't be opened” or the developer cannot be verified, run this in Terminal to clear the app's extended attributes, then reopen it.

\`\`\`bash
xattr -cr "/Applications/Leaf Agent.app"
\`\`\`

### Windows · 未签名 / Unsigned

\`\`\`powershell
$file = '${exe}'
(Get-Content .\\SHA256SUMS.txt) -contains "$((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash)  $file"
\`\`\`

校验显示 \`True\` 后，打开安装包。如弹出 Microsoft Defender SmartScreen 提示，点击 **「更多信息（More info）」** → **「仍要运行（Run anyway）」**。

If PowerShell returns \`True\`, open the installer. If SmartScreen appears, choose **More info** → **Run anyway**.

### Linux x64 · \`.deb\` / \`.AppImage\`

Ubuntu / Debian 优先使用 \`.deb\`；其他发行版可使用 \`.AppImage\`。下载对应安装包和 \`SHA256SUMS.txt\` 后在同一目录执行校验：

Prefer \`.deb\` on Ubuntu / Debian, or use \`.AppImage\` on other distributions. Verify the downloaded file against \`SHA256SUMS.txt\`:

\`\`\`bash
# .deb (Ubuntu / Debian)
grep -F '  ${deb}' SHA256SUMS.txt | sha256sum -c -

# .AppImage (other Linux distros)
grep -F '  ${appImage}' SHA256SUMS.txt | sha256sum -c -
\`\`\`

校验显示 \`OK\` 后安装或启动：

After you see \`OK\`, install or launch:

\`\`\`bash
# .deb
sudo apt install "./${deb}"

# .AppImage
chmod +x "${appImage}"
"./${appImage}"
\`\`\`

若在 Ubuntu 24.04 等未预装 FUSE 2 的系统上运行 \`.AppImage\` 提示缺少 \`libfuse.so.2\`，可安装 \`libfuse2t64\`，或使用 \`"./${appImage}" --appimage-extract-and-run\` 启动。

If \`.AppImage\` reports missing \`libfuse.so.2\` on Ubuntu 24.04 or similar systems without FUSE 2, install \`libfuse2t64\` or run \`"./${appImage}" --appimage-extract-and-run\`.

---

`;
fs.writeFileSync(path.join(output, 'release-notes.md'), guide);
