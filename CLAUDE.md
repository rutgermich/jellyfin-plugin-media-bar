# Notes for working on this fork

Fork of IAmParadox27/jellyfin-plugin-media-bar, owned by rutgermich. There is
no write access to upstream.

## Branches

| Branch | What it is |
|---|---|
| `main` | Mirror of upstream. Keep clean so "Sync fork" never conflicts. |
| `custom` | What the Jellyfin server runs. A push builds the plugin in Actions, publishes a release and updates `manifest.json` (versions `3.0.0.<run>`). |
| `fix/layoutsync-hidden-page` | Only the scroll fix, for an upstream PR (not opened yet). |
| `tizen-build` | `custom` + `tizen/`: the Samsung TV app with the bar built in. Not merged into `custom`, on purpose. |

A push to `tizen-build` that touches `tizen/` (except `*.md`), `slideshowpure.js`
or `slideshowpure.css` runs `.github/workflows/tizen.yml`: tests, builds both
packages, checks their signatures and publishes a release "Tizen build <n>"
(n = newest `tizen-<n>` release + 1). So do test builds on a `test/...`
branch: the same workflow runs there, but only keeps the packages as a
14-day artifact of the run (`gh run download <id>`), without a release. Only
push to `tizen-build` what may be released.

## The TV build (`tizen/`)

Read `tizen/README.md` first: what the build changes and why.

```
cd tizen
npm ci
npm test                      # CHROMIUM_PATH=<chrome> to use another Chromium
node build.mjs [--debug] Jellyfin-12.z-OblongIcon.wgt [out.wgt]
node test/signature.mjs <original.wgt> <built.wgt>...
```

The base package is `Jellyfin-12.z-OblongIcon.wgt` from the newest
jeppevinkel/jellyfin-tizen-builds release. `--debug` adds an on-screen overlay
(errors, requests, frame rate, sign-in timings); ask for a photo of it when
something misbehaves on a TV.

Rules that bit before:
- Targets Chromium 63 (Tizen 5.0). `tizen-config.js`, `quick-login.js`,
  `switch-user.js`, `tv-tuning.js` and `debug.js` are shipped as written and
  must stay ES5 (the build checks with acorn). `slideshowpure.js` is
  transpiled; CSS is lowered by `lower-css.mjs`. No flex `gap`, `:has()`,
  `padding-inline-*`, container units.
- The TV renders at 1920x1080 with a 27px root font.
- jellyfin-web's router changes the address without `hashchange` events.
- Packages are signed by `sign.mjs` with the public jellyfin-tizen-builds
  certificates (byte-identical to `tizen package`). Apps2Samsung 2.8.2+ no
  longer re-signs a .wgt it did not download, so unsigned packages fail with
  `install failed[118, -12] Check certificate error`.
- The server's custom CSS (JellyTheme + NeutralFin) loads in the TV app too;
  `tv-overrides.css` keeps the bar intact under it.
- The playwright tests run a modern Chromium, not the TV's engine. They prove
  logic and layout, not speed or Chromium 63 quirks.

## The household setup

- Two Samsung TVs: living room (Tizen 5.5) and bedroom QE65Q65R (Tizen 5.0).
  Installs go through Apps2Samsung on the Windows PC; TVs are in developer
  mode.
- Jellyfin 12.2 on the NAS at 192.168.68.161:8096. Its users have no password;
  recent Jellyfin reports `HasPassword` as always true, hence `quick-login.js`.
- The jellyfin MCP connector runs with `--disable-destructive`: plugin
  repositories, plugin config and restarts are done by hand in the dashboard.

## Open

- Upstream PR for the scroll fix.
- Trailers on the TV (off now; `cqw`/`cqh` sizing would need resolving at
  build time, YouTube embeds untested).
- In the browser plugin (`custom`) the bar most likely also keeps the previous
  user's titles after switching user (same missing `hashchange`); the TV build
  works around it in `tizen-config.js`.
