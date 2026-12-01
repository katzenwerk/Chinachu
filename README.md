# Chinachu thorn

`thorn` is an unofficial maintenance branch of Chinachu `gamma`, updated for modern Linux environments with a focus on stability and long-term maintainability.

See [CHANGELOG.md](CHANGELOG.md) for release history. Some features are experimental.

## Requirements

- Linux
- Access to a Mirakurun server (4.1.3 or later recommended)
- FFmpeg / ffprobe
- `libatomic` runtime library (package name varies by Linux distribution)

The Installer provides the Node.js and npm used by Chinachu.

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

Full installs Chinachu and verifies the installation. Existing configuration and recording data are preserved. Set up PM2 separately if you want Chinachu to start automatically.

To register Operator and WUI, make Node.js and npm available in the PM2 account’s Bash environment, run `./chinachu installer 6`, and choose **Setup / Repair**. For Local PM2, setup can install PM2 under `~/.local` if needed. Open a new terminal afterward to pick up `~/.local/bin`.

For Root PM2, set a non-root `uid` and a valid `gid` in `config.json` before setup. On a shared PM2 account, ask its administrator to manage automatic startup. [PM2 startup documentation](https://pm2.keymetrics.io/docs/usage/startup/)

### Managing services

Run these commands as the Local PM2 account. Check recordings and upcoming reservations before restarting Operator, or use the WUI’s guarded restart.

```sh
pm2 status
pm2 restart chinachu-wui
pm2 restart chinachu-operator
pm2 logs chinachu-operator
```

Use `./chinachu installer 6` for setup, repair, cleanup, or optional log rotation. For Root PM2 status, run `sudo -i pm2 status`.

To remove Chinachu’s PM2 registrations, choose **Remove / Cleanup**. Recordings, settings, and logs are kept. If Chinachu is in a shared account’s saved app list, ask the PM2 administrator to review that list before cleanup.

#### Moving an existing PM2 daemon off `.nave`

During a gap between recordings, run `./chinachu installer 6`. Choose **3. Remove / Cleanup**, then **1. Setup / Repair** in the same menu. If the Installer asks for `./chinachu installer full`, exit the menu, run that command, and return to option 6 to complete **Setup / Repair**. Review any custom Chinachu PM2 settings before cleanup, since setup recreates the registrations from `processes.json`.

If the Installer reports a shared account, a custom startup configuration or an unverified legacy reference, have the PM2 administrator review that environment before switching it. Review the active and saved app lists, including stopped and saved-only apps, and confirm any planned downtime with the other owners. Standard PM2 startup commands apply to the account’s whole process list. [PM2 startup documentation](https://pm2.keymetrics.io/docs/usage/startup/)

## Updating

### From thorn.31 onward

```sh
./chinachu upgrade
```

If Upgrade asks to stop Chinachu services, check active recordings and upcoming reservations before confirming. If Upgrade reports an old PM2 setup, follow the [PM2 migration procedure](#moving-an-existing-pm2-daemon-off-nave) before retrying.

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
