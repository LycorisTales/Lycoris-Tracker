# LycorisTracker

A standalone desktop recruit tracker for Lycoris Tales. Tracker reads the game's Data Feed. The game and Tracker are separate downloads.

## Connect

1. Open a game in Lycoris Tales. Choose **Settings → Game → Data Feed → This Device**.
2. Start **LycorisTracker** and leave the connection on **Auto**.
3. For a game on another computer, choose **Local Network** in the game and enter the displayed address under **Manual** in Tracker.

You can also launch with `--address HOST[:PORT]` or set `LYCORIS_FEED`. Without a port, Tracker tries ports 47100 through 47109.

## Downloads

| Platform | Package |
| --- | --- |
| Windows x64 | Extract the ZIP and open `LycorisTracker.exe`. Requires WebView2. |
| macOS 13 or later, Apple Silicon | Extract the ZIP and open `LycorisTracker.app`. The app is ad-hoc signed and has no Apple notarization. |
| Linux x64 | On Debian-based systems with WebKitGTK 4.1, install the downloaded package with `sudo apt install ./LycorisTracker-*-linux-x64.deb`. Launch from the desktop menu or run `LycorisTracker`. |

## Build locally

Install [Rust and the Tauri system prerequisites](https://v2.tauri.app/start/prerequisites/). From the repository root, run

```sh
cargo build --release --locked --manifest-path app/Cargo.toml
```

The executable is `app/target/release/LycorisTracker` (`.exe` on Windows) unless you override Cargo's target directory. The build embeds `web/`, compacting its data files. No Node installation or separate web server is required to run the app.

Run `node --test tests/*.test.js` from the repository root to check recruitment steps, route updates and feed reconnections. The tests use Node's built-in test runner and simulated game data. Each platform build runs them before compiling Tracker.

## GitHub Actions

Neither workflow runs on a push or pull request. Both use the same cached Cargo build.

- **Build** — Select the platforms you want. All start unchecked. Downloads remain available for seven days. The local version comes from `app/Cargo.toml`.
- **Release** — Run on `main` with a new tag such as `v0.1.0` or `v0.1.0-rc.1`. This builds all three platforms once, stamps the packages with the requested version and publishes the downloads and `SHA256SUMS.txt` at that commit. Clear **Pre-release** for a stable release. Numbered `alpha`, `beta` and `rc` tags are always prereleases.

The release tag supplies the full app version without its initial `v`. The macOS bundle uses the numeric part. Debian package versions use `~` before prerelease suffixes so upgrades to the final version sort correctly.
