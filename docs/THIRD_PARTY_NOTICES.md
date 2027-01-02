# Third-Party Notices

This inventory covers bundled third-party material (including the bundled
Node.js runtime shipped in desktop installers), direct JavaScript runtime
dependencies (including optional packages and the bundled Web Console / Desktop
UI assets), transitive JavaScript packages bundled directly into
`apps/console/dist/`, and direct Rust crate dependencies declared in this
repository. It excludes development-only tooling and unbundled server-side
transitive dependencies shipped with their own `LICENSE` files inside
`node_modules/`. Each component retains its own license. See
[LICENSE](../LICENSE) for the Apache License, Version 2.0, and the license
texts below for MIT and ISC.

## Bundled Material

- **Bundled Node.js Runtime (Desktop Installers)** — Desktop installers bundle
  an official [Node.js](https://nodejs.org/) runtime (`>= 24.15.0`) under
  `resources/runtime/node/` (`node/bin/node` on macOS/Linux, `node/node.exe` on
  Windows) together with its verbatim upstream license file at
  `resources/runtime/node/LICENSE`. Licensed under the MIT License
  (`Copyright Node.js contributors. All rights reserved.`; portions originating
  from `https://github.com/joyent/node` are
  `Copyright Joyent, Inc. and other Node contributors. All rights reserved.`).
  See the bundled `resources/runtime/node/LICENSE` file for the full license
  texts of Node.js and its embedded components (V8, libuv, OpenSSL, ICU, zlib,
  llhttp, nghttp2, undici, SQLite, etc.).

- [`skills/skill-creator`](../skills/skill-creator/) — Unmodified official
  Anthropic `skill-creator` skill bundle (`SKILL.md`, `agents/*.md`, `assets/*`,
  `eval-viewer/*`, `references/schemas.md`, `scripts/*`, and `LICENSE.txt`)
  distributed with `leaf-agent`. Licensed under Apache-2.0.
  Copyright 2026 Anthropic, PBC. See the bundled
  [Apache License 2.0](../skills/skill-creator/LICENSE.txt).
- `packages/gateway/assets/chart.umd.js` — Offline UMD chart bundle served for
  local HTML report deliverables:
  - [`chart.js`](https://github.com/chartjs/Chart.js) `4.5.0` — MIT.
    `(c) 2025 Chart.js Contributors`.
  - [`@kurkle/color`](https://github.com/kurkle/color) `0.3.2` (bundled inside
    `chart.umd.js`) — MIT. `(c) 2023 Jukka Kurkela`.

## JavaScript Runtime Dependencies

Declared version ranges come from [`package.json`](../package.json),
`packages/*/package.json`, [`apps/console/package.json`](../apps/console/package.json),
and [`apps/desktop/package.json`](../apps/desktop/package.json). Locked versions
come from the root `package-lock.json`. The desktop inline runtime and IPC
worker package in [`apps/desktop/package.json`](../apps/desktop/package.json)
declares no separate external npm runtime dependencies.

### Core Runtime (`package.json`, `packages/gateway`, `packages/harness`, `packages/platform`)

| Package | Declared | Locked | License | Copyright / Attribution |
| --- | --- | --- | --- | --- |
| [`@botiverse/oar`](https://github.com/botiverse/oar) | `^0.153.0` | `0.153.0` | Apache-2.0 | Copyright 2026 Botiverse |
| [`@earendil-works/pi-ai`](https://github.com/earendil-works/pi) *(optional)* | `^1.4.0` | `1.10.0` | MIT | Author: Mario Zechner (`package.json`) |
| [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi) *(optional)* | `~1.9.0` | `1.9.1` | MIT | Author: Mario Zechner (`package.json`) |
| [`@imagemagick/magick-wasm`](https://github.com/dlemstra/magick-wasm) | `0.0.47` | `0.0.47` | Apache-2.0 | Dirk Lemstra, ImageMagick Studio LLC. See the package's NOTICE for ImageMagick and codec licenses. |
| [`@jsquash/webp`](https://github.com/jamsinclair/jSquash) | `1.5.0` | `1.5.0` | Apache-2.0 | Copyright [2023] jamsinclair |
| [`@silvia-odwyer/photon-node`](https://github.com/silvia-odwyer/photon) | `0.3.4` | `0.3.4` | Apache-2.0 | Copyright 2023, Silvia O'Dwyer |
| [`marked`](https://github.com/markedjs/marked) | `18.0.11` | `18.0.11` | MIT | Copyright (c) 2018+, MarkedJS; Copyright (c) 2011-2018, Christopher Jeffrey |
| [`undici`](https://github.com/nodejs/undici) | `8.14.1` | `8.14.1` | MIT | Copyright (c) Matteo Collina and Undici contributors |

`package.json` and `@leaf/gateway` declare `marked` as a direct runtime
dependency (Markdown parser). `@leaf/harness` uses `@botiverse/oar` to drive
persistent external CLI sessions. The desktop runtime includes
`@earendil-works/pi-coding-agent` for Pi RPC host lookups. `@leaf/runner` uses the optional
`@earendil-works/pi-ai` package for direct model API execution. `@leaf/platform`
uses `@silvia-odwyer/photon-node` and `@jsquash/webp` for local image resizing
and WebP encoding, and `undici` for HTTP proxy dispatch and verified DNS
pinning. The image worker loads `@imagemagick/magick-wasm` for offline format
conversion.

#### Upstream OAR NOTICE

> OAR (Open Agent Runtime)
> Copyright 2026 Botiverse
>
> This product is licensed under the Apache License, Version 2.0 (see LICENSE).
> Third-party brand asset attributions bundled in node_modules/@botiverse/oar/assets/brands/
> are documented in node_modules/@botiverse/oar/assets/brands/NOTICE.md.

### Web Console & Desktop UI (`apps/console`)

`apps/console/dist/` is a compiled browser bundle shipped in the npm package,
Docker image, and Desktop installers. The tables below list both its direct
runtime dependencies and the transitive third-party packages whose code is
bundled directly into `apps/console/dist/assets/`.

#### Direct Dependencies

| Package | Declared | Locked | License | Copyright / Attribution |
| --- | --- | --- | --- | --- |
| [`@tanstack/react-virtual`](https://github.com/TanStack/virtual) | `^3.13.0` | `3.14.32` | MIT | Copyright (c) 2021-present Tanner Linsley |
| [`beautiful-mermaid`](https://github.com/lukilabs/beautiful-mermaid) | `0.1.3` | `0.1.3` | MIT | Copyright (c) 2026 Luki Labs |
| [`lucide-react`](https://github.com/lucide-icons/lucide) | `^0.511.0` | `0.511.0` | ISC | Cole Bemis 2013-2022 (Feather, MIT); Lucide Contributors 2022 — see [Lucide Notice](#lucide-notice) |
| [`mdast-util-gfm`](https://github.com/syntax-tree/mdast-util-gfm) | `^3.0.0` | `3.1.0` | MIT | Copyright (c) Titus Wormer |
| [`micromark-extension-gfm`](https://github.com/micromark/micromark-extension-gfm) | `^3.0.0` | `3.0.0` | MIT | Copyright (c) 2020 Titus Wormer |
| [`qrcode-generator`](https://github.com/kazuhikoarase/qrcode-generator) | `^2.0.4` | `2.0.4` | MIT | Copyright (c) 2009 Kazuhiko Arase |
| [`react`](https://github.com/react/react) | `^19.1.0` | `19.3.1` | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| [`react-dom`](https://github.com/react/react) | `^19.1.0` | `19.3.1` | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| [`react-markdown`](https://github.com/remarkjs/react-markdown) | `^10.1.0` | `10.1.0` | MIT | Copyright (c) Espen Hovlandsdal |
| [`remend`](https://github.com/vercel/streamdown) | `^1.0.0` | `1.5.1` | Apache-2.0 | Copyright 2023 Vercel, Inc. |

Compiled stylesheets in `apps/console/dist/assets/*.css` also incorporate
preflight and utility CSS generated by [`tailwindcss`](https://github.com/tailwindlabs/tailwindcss)
`4.3.5` (MIT, `Copyright (c) Tailwind Labs, Inc.`).

#### Transitive Packages Bundled into `apps/console/dist/`

| Package | Locked | License | Copyright / Attribution |
| --- | --- | --- | --- |
| [`@dagrejs/dagre`](https://github.com/dagrejs/dagre) *(via `beautiful-mermaid`)* | `1.1.8` | MIT | Copyright (c) 2012-2014 Chris Pettitt |
| [`@dagrejs/graphlib`](https://github.com/dagrejs/graphlib) *(embedded in `@dagrejs/dagre/dist/dagre.js`)* | `2.2.4` | MIT | Copyright (c) 2012-2014 Chris Pettitt |
| [`@tanstack/virtual-core`](https://github.com/TanStack/virtual) *(via `@tanstack/react-virtual`)* | `3.19.17` | MIT | Copyright (c) 2021-present Tanner Linsley |
| [`@ungap/structured-clone`](https://github.com/ungap/structured-clone) *(via `react-markdown` / `hast-util-to-jsx-runtime`)* | `1.4.1` | ISC | Copyright (c) 2021, Andrea Giammarchi, @WebReflection — see [ISC License](#isc-license) |
| [`escape-string-regexp`](https://github.com/sindresorhus/escape-string-regexp) *(via `mdast-util-find-and-replace`)* | `5.0.0` | MIT | Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com) |
| [`extend`](https://github.com/justmoon/node-extend) *(via `unified`)* | `3.0.2` | MIT | Copyright (c) 2014 Stefan Thomas |
| [`inline-style-parser`](https://github.com/remarkablemark/inline-style-parser) *(via `style-to-object`)* | `0.2.10` | MIT | Copyright (c) 2012 TJ Holowaychuk <tj@vision-media.ca> |
| [`is-plain-obj`](https://github.com/sindresorhus/is-plain-obj) *(via `unified`)* | `4.1.0` | MIT | Copyright (c) Sindre Sorhus <sindresorhus@gmail.com> (https://sindresorhus.com) |
| [`scheduler`](https://github.com/react/react) *(via `react-dom`)* | `0.28.0` | MIT | Copyright (c) Meta Platforms, Inc. and affiliates. |
| [`style-to-object`](https://github.com/remarkablemark/style-to-object) *(via `hast-util-to-jsx-runtime`)* | `2.0.3` | MIT | Copyright (c) 2017 Menglin "Mark" Xu <mark@remarkablemark.org> |

In addition, the following `unified` / `remark` / `micromark` / `mdast` /
`hast` / `unist` / `vfile` transitive packages are bundled into
`apps/console/dist/` via `react-markdown`, `mdast-util-gfm` and `micromark-extension-gfm`. Each is licensed
under the **MIT License**, `Copyright (c) Titus Wormer <tituswormer@gmail.com>`:

`bail@2.0.2`, `ccount@2.0.1`, `comma-separated-tokens@2.0.3`,
`decode-named-character-reference@1.3.0`, `devlop@1.1.0`,
`estree-util-is-identifier-name@3.0.0`, `hast-util-to-jsx-runtime@2.3.7`,
`hast-util-whitespace@3.0.0`, `html-url-attributes@3.0.1`,
`mdast-util-find-and-replace@3.0.5`, `mdast-util-from-markdown@2.1.0`,
`mdast-util-gfm-autolink-literal@2.1.2`,
`mdast-util-gfm-footnote@2.1.0`, `mdast-util-gfm-strikethrough@2.0.1`,
`mdast-util-gfm-table@2.0.1`, `mdast-util-gfm-task-list-item@2.0.1`,
`mdast-util-phrasing@4.1.0`, `mdast-util-to-hast@13.2.2`,
`mdast-util-to-string@4.0.0`,
`micromark@4.0.3`, `micromark-core-commonmark@2.0.4`,
`micromark-extension-gfm-autolink-literal@2.1.0`,
`micromark-extension-gfm-footnote@2.1.0`,
`micromark-extension-gfm-strikethrough@2.1.0`,
`micromark-extension-gfm-table@2.1.2`,
`micromark-extension-gfm-task-list-item@2.1.0`,
`micromark-factory-destination@2.0.1`, `micromark-factory-label@2.0.1`,
`micromark-factory-space@2.1.0`, `micromark-factory-title@2.0.1`,
`micromark-factory-whitespace@2.0.1`, `micromark-util-character@2.1.1`,
`micromark-util-chunked@2.0.1`, `micromark-util-classify-character@2.0.1`,
`micromark-util-combine-extensions@2.0.1`,
`micromark-util-decode-numeric-character-reference@2.0.2`,
`micromark-util-decode-string@2.0.1`, `micromark-util-edit-map@1.0.0`,
`micromark-util-html-tag-name@2.0.1`,
`micromark-util-normalize-identifier@2.0.1`,
`micromark-util-resolve-all@2.0.1`, `micromark-util-sanitize-uri@2.0.1`,
`micromark-util-subtokenize@2.1.0`, `property-information@7.2.0`,
`remark-parse@11.0.0`, `remark-rehype@11.1.2`,
`space-separated-tokens@2.0.2`, `trim-lines@3.0.1`, `trough@2.2.0`,
`unified@11.0.5`, `unist-util-is@6.0.1`, `unist-util-position@5.0.0`,
`unist-util-stringify-position@4.0.0`, `unist-util-visit@5.2.0`,
`unist-util-visit-parents@6.1.0`, `vfile@6.0.3`, `vfile-message@4.0.4`.

## Native Rust Crate Dependencies

Requirements below come directly from
[`apps/desktop/src-tauri/Cargo.toml`](../apps/desktop/src-tauri/Cargo.toml) and
[`crates/leaf-proc/Cargo.toml`](../crates/leaf-proc/Cargo.toml). Exact resolved
crate versions are pinned in the committed
[`apps/desktop/src-tauri/Cargo.lock`](../apps/desktop/src-tauri/Cargo.lock) and
[`crates/leaf-proc/Cargo.lock`](../crates/leaf-proc/Cargo.lock) lockfiles.

| Manifest & Target Scope | Crate | Requirement | Upstream License |
| --- | --- | --- | --- |
| `apps/desktop/src-tauri` | [`rfd`](https://crates.io/crates/rfd) | `0.15` | MIT |
| `apps/desktop/src-tauri` | [`serde`](https://crates.io/crates/serde) | `1` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` | [`serde_json`](https://crates.io/crates/serde_json) | `1` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` | [`sha2`](https://crates.io/crates/sha2) | `0.10` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` | [`socket2`](https://crates.io/crates/socket2) | `0.6.7` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` | [`tauri`](https://crates.io/crates/tauri) | `2` | Apache-2.0 OR MIT |
| `apps/desktop/src-tauri` | [`tauri-plugin-global-shortcut`](https://crates.io/crates/tauri-plugin-global-shortcut) | `2` | Apache-2.0 OR MIT |
| `apps/desktop/src-tauri` | [`tauri-plugin-single-instance`](https://crates.io/crates/tauri-plugin-single-instance) | `2` | Apache-2.0 OR MIT |
| `apps/desktop/src-tauri` | [`tempfile`](https://crates.io/crates/tempfile) | `3` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` | [`tokio`](https://crates.io/crates/tokio) | `1` | MIT |
| `apps/desktop/src-tauri` (`linux`) | [`futures-lite`](https://crates.io/crates/futures-lite) | `2` | Apache-2.0 OR MIT |
| `apps/desktop/src-tauri` (`linux`) | [`gtk`](https://crates.io/crates/gtk) | `0.19` | MIT *(Rust bindings; dynamically links system GTK 3 under LGPL-2.1-or-later)* |
| `apps/desktop/src-tauri` (`linux`) | [`webkit2gtk`](https://crates.io/crates/webkit2gtk) | `3` | MIT *(Rust bindings; dynamically links system WebKitGTK under LGPL-2.1-or-later / BSD-2-Clause)* |
| `apps/desktop/src-tauri` (`linux`) | [`zbus`](https://crates.io/crates/zbus) | `5` | MIT |
| `apps/desktop/src-tauri` (`macos`) | [`block2`](https://crates.io/crates/block2) | `0.6` | MIT |
| `apps/desktop/src-tauri` (`macos`) | [`objc2`](https://crates.io/crates/objc2) | `0.6` | MIT |
| `apps/desktop/src-tauri` (`macos`) | [`objc2-foundation`](https://crates.io/crates/objc2-foundation) | `0.3` | MIT |
| `apps/desktop/src-tauri` (`macos`) | [`objc2-user-notifications`](https://crates.io/crates/objc2-user-notifications) | `0.3` | Zlib OR Apache-2.0 OR MIT |
| `apps/desktop/src-tauri` (`macos`) | [`plist`](https://crates.io/crates/plist) | `1` | MIT |
| `apps/desktop/src-tauri` (`macos`) | [`semver`](https://crates.io/crates/semver) | `1` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` (`windows`) | [`tauri-winrt-notification`](https://crates.io/crates/tauri-winrt-notification) | `0.8` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` & `crates/leaf-proc` (`windows`) | [`windows-sys`](https://crates.io/crates/windows-sys) | `0.59` | MIT OR Apache-2.0 |
| `crates/leaf-proc` (`unix`) | [`libc`](https://crates.io/crates/libc) | `0.2` | MIT OR Apache-2.0 |
| `apps/desktop/src-tauri` (`build-dependencies`) | [`tauri-build`](https://crates.io/crates/tauri-build) | `2` | Apache-2.0 OR MIT |

## MIT License

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## ISC License

> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted, provided that the above
> copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
> WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
> MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
> ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
> WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
> ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

## Lucide Notice

> ISC License
>
> Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT). All other copyright (c) for Lucide are held by Lucide Contributors 2022.
>
> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted, provided that the above
> copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
> WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
> MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
> ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
> WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
> ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
> OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
