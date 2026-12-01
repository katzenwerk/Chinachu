# Chinachu thorn

`thorn` is an unofficial maintenance branch of Chinachu `gamma`, updated for modern Linux environments with a focus on stability and long-term maintainability.

See [CHANGELOG.md](CHANGELOG.md) for features and release history. Some features are experimental.

## Requirements

- Linux
- Access to a Mirakurun server (4.1.3 or later recommended)
- FFmpeg / ffprobe
- `libatomic` runtime library (package name varies by Linux distribution)

For Chinachu itself, Node.js and npm do not need to be installed separately. Chinachu internally uses Node.js 26.13.0, automatically managed through Nave without modifying the system-wide Node.js installation.

## Installation

Chinachu requires access to a Mirakurun server, which can run on a separate machine.

```sh
git clone -b thorn https://github.com/katzenwerk/Chinachu.git
cd Chinachu
```

The defaults use the local Mirakurun socket at `/var/run/mirakurun.sock` and record to `./recorded/`. For a different setup, copy `config.sample.json` to `config.json` on a fresh checkout, set `mirakurunPath` and `recordedDir` as needed, and make the configured recording volume writable by the service user **before** running Full. For an existing installation, edit its current `config.json`.

```sh
./chinachu installer full
```

Full prepares Chinachu’s dedicated Node.js, npm, dependencies, configuration and runtime data, and verifies the installation. It does not install PM2 or register services. Existing configuration and recording data are preserved.

To register Operator and WUI, open `./chinachu installer` and select option 6 (PM2 service management), then choose Setup / Repair. Service registration is optional. Make a compatible external Node.js and npm available in the PM2 account’s Bash environment. Setup / Repair reuses external PM2 or installs it with `npm install --global --prefix "$HOME/.local" pm2` for Local PM2 when needed. Open a new terminal afterward so it picks up `~/.local/bin`.

Operator and WUI use `processes.json` and run with `.nave/node`. For a dedicated PM2 account, setup saves the registrations and enables boot restoration with PM2’s standard startup command. Root PM2 is also supported and uses the root account’s external PM2; it requires a non-root `uid` and a valid `gid` in `config.json`. [PM2 startup documentation](https://pm2.keymetrics.io/docs/usage/startup/)

### Managing services

Run these commands as the Local PM2 account. Check recordings and upcoming reservations before restarting Operator, or use the WUI’s guarded restart.

```sh
pm2 status
pm2 restart chinachu-wui
pm2 restart chinachu-operator
pm2 logs chinachu-operator
```

Installer option 6 (`./chinachu installer service` or `./chinachu installer pm2`) offers **Setup / Repair**, **Status**, **Remove / Cleanup**, and optional log rotation. Status uses standard `pm2 status`. Repairs preserve intentionally stopped services and restart errored registrations. For Root PM2, use `sudo -i pm2 status` or `./chinachu installer service root`. Local PM2 also supports status and protected restart from the WUI.

Use `./chinachu installer service cleanup` to remove only Chinachu from PM2. For a dedicated legacy account, it also removes Chinachu from the saved list, stops the old daemon, removes its startup configuration, and cleans up the internal package. On a shared account, cleanup can remove live-only Chinachu registrations. If Chinachu is in the shared saved list or its fallback, the administrator must review the account before changing its boot list. Shared PM2 managers require the administrator to manage the saved list and startup policy. Cleanup checks for remaining Chinachu registrations and legacy files and reports the result. External PM2, its current startup configuration, recording files, settings, ledgers, logs, and logrotate configuration are kept.

#### Moving an existing PM2 daemon off `.nave`

For an old internal PM2 installation or a failed migration, use Installer option 6 **Remove / Cleanup**, then Full, then option 6 **Setup / Repair**. Do this during a gap between recordings. The Installer requests confirmation before stopping a legacy setup and checks for recordings, pending resumes and imminent reservations. This procedure recreates Chinachu’s PM2 registrations from `processes.json`; review any custom PM2 settings before cleanup. Old Node.js versions are kept while the current runtime is not ready or another process or startup configuration still references them. Full switches the current runtime; the next Setup / Repair removes unused old versions.

If the Installer reports a shared account, a custom startup configuration or an unverified legacy reference, have the PM2 administrator review that environment before switching it. Review the active and saved app lists, including stopped and saved-only apps, and confirm any planned downtime with the other owners. Standard PM2 startup commands apply to the account’s whole process list. [PM2 startup documentation](https://pm2.keymetrics.io/docs/usage/startup/)

## Updating

### From thorn.31 onward

```sh
./chinachu upgrade
```

Upgrade prepares the target runtime before any required service stop, preserves local Git changes and untracked files, and applies a fast-forward update. It asks before stopping running Chinachu services and restores those that were online after verifying the updated runtime. Documentation-only updates leave running services in place. Upgrade uses the current external Local or Root PM2, and an unregistered checkout stays unregistered. If the daemon or startup configuration still points to the old internal PM2, use the cleanup, Full and Setup / Repair procedure above before retrying.

If an incomplete update leaves services stopped, verify the checkout and run `./chinachu installer full` to repair the runtime and verify its configuration. Then resume each service listed by Upgrade that should be online.

```sh
pm2 restart chinachu-operator
pm2 restart chinachu-wui
```

For a Root PM2 setup, open a root login shell with `sudo -i`, change to the Chinachu directory, and run the applicable command there. Restart only the services listed by Upgrade as previously online.

### From gamma or thorn.30 and earlier

Back up your configuration and data before updating.

```sh
git fetch origin &&
git switch thorn &&
git merge --ff-only origin/thorn &&
./chinachu installer full
```

Compatibility with older configurations is not guaranteed. Some settings and recording history may require migration.

For advanced runtime management, see [Node.js 26 migration and technical details](docs/node26-performance.md).

## Series dictionaries

Use **Settings → Series** to choose [しょぼいカレンダー](https://cal.syoboi.jp/) (`seriesUseSyobocal`, on by default), Bangumi (`bangumiEnabled`, off), and Wikipedia (`wikipediaEnabled`, off). Changes to these switches take effect after restarting the WUI. The Wikipedia collection start year (`wikipediaStartYear`, default 2000) takes effect in the acquisition worker after saving.

Turning off a dictionary stops its acquisition, automatic matching, supplementation, and searches for new manual links. Turning it back on resumes from the saved dictionary and progress, and the saved dictionary is also available offline. Bangumi and Wikipedia supplement each other when both are enabled. Existing manual corrections and original series remain available independently of these switches. Recording, reservations, and recording rules are unaffected.

- **Bangumi**. Work and episode data come from [Bangumi Archive](https://github.com/bangumi/Archive) and are used under Bangumi's [copyright statement and developer platform terms](https://bgm.tv/about/copyright). Entry data are covered by [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/deed.ja).
- **Japanese Wikipedia**. The dictionary uses the official Action and REST APIs of [Japanese Wikipedia](https://ja.wikipedia.org/). Its text is generally available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.ja), subject to the [Wikimedia Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use/ja). The work dictionary links to the source article revision. When reusing, adapting, or redistributing copyrighted content, follow the applicable attribution, change-notice, and share-alike requirements.

Chinachu fetches and builds the dictionary locally. Chinachu Releases exclude the generated database, downloaded Archive, and HTML cache. External data licenses are separate from [Chinachu's MIT software license](LICENSE).

## Network access and authentication

Chinachu is intended for private or access-controlled networks. Direct Internet exposure is not recommended.

Optional administrator authentication and TOTP-based two-factor authentication (2FA) are available.

To configure authentication:

```sh
./chinachu auth setup
```

Then enable authentication under **設定 → ログイン認証**.

To disable authentication:

```sh
./chinachu auth disable-totp
./chinachu auth disable-auth
```
