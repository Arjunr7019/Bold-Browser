# Supplied adblock-rust source

`adblock-rs-0.13.3.tgz` was packed from the user's
`adblock-rust-master.zip` using its upstream `.npmignore` and `npm pack
--ignore-scripts`. Rust and JavaScript source files are unmodified. The package
includes the upstream MPL-2.0 license and Cargo lockfile. It is pinned as a local
optional dependency so installation does not substitute a different npm release.

Updated from the archive supplied on 2026-10-27 (the upstream package version
remains 0.13.3). Archive SHA-256:
`29383ed872f19ffe73b04b36f55f471a3067f72a98393121917704251a9eb267`.
Package SHA-256:
`6f9c3ea0cf8a0ec8c10ab9999fea3db934a251d73e93a29c287a477d64121578`.

Upstream: https://github.com/brave/adblock-rust

The supplied source pins Rust 1.98 in `rust-toolchain.toml`. On Windows x64,
`npm run build:adblock` uses the GNU toolchain's bundled linker, so Visual Studio
is not required. See `FILTERS.md`.

EasyList and EasyPrivacy from the same archive are shipped separately in
`resources/filterlists`, with their original headers and attribution retained.
