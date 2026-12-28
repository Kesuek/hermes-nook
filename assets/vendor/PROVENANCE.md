# Bundled Three.js — provenance

`three.iife.min.js` is a reproducible build of **Three.js 0.170.0** with its
`GLTFLoader` addon, wrapped as a single IIFE that exposes
`globalThis.__THREE = { THREE, GLTFLoader }`.

| | |
|---|---|
| Source package | `three@0.170.0` (npm, https://www.npmjs.com/package/three) |
| Bundler | `esbuild@0.28.2` (npm) |
| Entry module | `export * as THREE from 'three'; export { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';` |
| esbuild flags | `--bundle --minify --format=iife --global-name=__THREE --legal-comments=eof` |
| Output | `three.iife.min.js`, 730,319 bytes |
| SHA-256 | `7541c66b8eee78dde5077c7ba7668a9432cd3b566de12af6f482768849abca62` |
| License | MIT — `Copyright 2010-2024 Three.js Authors` (the notice is preserved in the bundle's `Bundled license information` footer) |

Rebuild and verify with `tools/build_vendor.sh` (needs npm + network for the two
pinned packages; the script fails if the output hash differs).

Runtime use: `dashboard/plugin_api.py` (`_scene_document()`) inlines this file
server-side into the packaged `scene.html` (placeholder `<!--THREE_VENDOR-->`);
the desktop half mounts the complete document as a `data:` URL in the SDK's
`<SandboxedFrame>` (opaque origin, `allow-scripts`) — no `srcdoc`, no script
assembly in `plugin.js`, and no CDN/network request for it.
