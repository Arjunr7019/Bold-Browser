# Supplied adblock-rust source

`adblock-rs-0.13.3.tgz` was packed from the user's
`adblock-rust-master.zip` using its upstream `.npmignore` and `npm pack
--ignore-scripts`. Rust and JavaScript source files are unmodified. The package
includes the upstream MPL-2.0 license and Cargo lockfile. It is pinned as a local
optional dependency so installation does not substitute a different npm release.

Upstream: https://github.com/brave/adblock-rust

The supplied source pins Rust 1.98 in `rust-toolchain.toml`. Building its Neon
Node-API addon also requires a platform C/C++ linker. See `FILTERS.md`.

EasyList and EasyPrivacy from the same archive are shipped separately in
`resources/filterlists`, with their original headers and attribution retained.
