# Chinachu thorn

Chinachu thorn is a TV recording and management application for Linux using Mirakurun.

`thorn` is an unofficial maintenance branch of Chinachu `gamma`, updated for modern Linux environments with a redesigned web interface and improvements focused on recording stability, ease of use, and long-term maintainability.

See [CHANGELOG.md](CHANGELOG.md) for release history. Some features are experimental.

## Key improvements over gamma

### Recording and scheduling

- Reservation and recording timelines with tuner usage visualization
- Configurable recording boundary priorities
- Improved recording stability and recovery
- Automatic and manual MPEG-TS quality analysis
- Detailed recording results and monthly CSV reports
- Notifications via Slack, Pushover, email, and external commands

### Recording and series management

- Series-based recording and reservation management (Beta)
- Programme and episode information from Syoboi Calendar, Bangumi, and Japanese Wikipedia
- Optional recording filenames based on confirmed series titles, episode numbers, and subtitles
- Series-based filename cleanup and bulk renaming
- Multiple recording destinations with free-space and mount protection
- Automatic recording file organization into existing subfolders
- Recording database cleanup and file path repair (Cleaner)

### Web interface and playback

- Redesigned web interface for desktop and mobile devices
- Customizable color themes and UI scaling
- Series identification and direct navigation from programme lists and recording cards
- Browser-based MPEG-2 TS playback and Safari-compatible HLS playback
- Improved chase playback for ongoing recordings
- ARIB subtitle display and playback speed controls
- Historical log viewing and post-processing task monitoring
- Service restart controls from the web interface (Local PM2)
- Administrator login authentication and optional TOTP-based two-factor authentication (2FA)

### Runtime and maintenance

- Updated runtime environment based on Node.js 26
- System-provided FFmpeg and ffprobe
- Integrated installation, upgrade, and service management tools
- Standard PM2 service management and automatic startup

## Requirements

- Linux
- Git
- Mirakurun (4.1.3 or later recommended)
- FFmpeg / ffprobe
- `libatomic` runtime library

On supported APT-based Linux distributions, the Installer can install missing FFmpeg and `libatomic` packages.

The `libatomic` package name varies by Linux distribution:

- Debian / Ubuntu / Linux Mint: `libatomic1`
- RHEL / CentOS Stream / Rocky Linux / AlmaLinux: `libatomic`

Mirakurun may run on the same machine or on a separate server.

Node.js and npm required by Chinachu are provided by the Installer through Nave and do not need to be installed beforehand.

PM2 service management is optional. If you plan to use PM2, make an independent Node.js and npm environment available to the PM2 user. The Installer can install PM2 if needed.

### Browsers

The web interface needs a browser from 2022 or later: Safari 15.4 or later (including iOS / iPadOS 15.4 or later), or Chrome, Edge or Firefox 98 or later.

Playback in the browser (LoTSumi) also uses WebAssembly, WebGL2 and Web Audio, which these browsers provide. Where LoTSumi cannot play, for example with WebGL2 turned off by disabled hardware acceleration, in some virtual machines or over remote desktop, playback switches to the server transcode. TVs such as Fire TV use the transcode by default.

On iOS / iPadOS 27 or later, LoTSumi may not play smoothly; use the server transcode. See [Known issues](#lotsumi-on-ios--ipados-27-or-later).

## Installation

```sh
git clone -b thorn https://github.com/katzenwerk/Chinachu.git
cd Chinachu
./chinachu installer full
```

The Installer prepares Node.js, npm, dependencies, configuration files, and runtime data, and verifies the installation.

Existing configuration and recording data are preserved. The same Installer can also be used to repair an existing runtime environment.

When prompted to set up PM2 after an interactive Full installation, press **Enter** or answer **y** and follow the Installer's instructions. Local PM2 is recommended for most installations.

If you use systemd or another service manager, answer **n**, then configure and start Operator and WUI yourself.

### Web interface

Once Chinachu is running, open the following address in your browser:

```text
http://<server-ip>:20772/
```

Configure the Mirakurun connection, recording directories, recording rules, and other preferences through the web interface.

Ensure that your recording directories are correctly mounted and writable before starting regular recording operations.

## Updating

Avoid updating while recordings are in progress or about to start. If you use a service manager other than PM2, stop Chinachu services before updating.

The following update procedures assume an existing Git checkout of the `thorn` branch with a configured upstream branch.

### From thorn.46 onward

```sh
./chinachu upgrade
```

Upgrade updates the source code, runtime environment, and dependencies.

A manual `git pull` is not required.

### From thorn.45 and earlier

```sh
git pull --ff-only &&
./chinachu installer full
```

In thorn.34 through thorn.44, PM2 was inadvertently managed within Chinachu's internal Node.js environment, making service management through standard PM2 commands difficult. thorn.45 restored the use of external PM2, but issues remained in the migration process.

**PM2 users are advised to repair their PM2 environment by following the Installer's instructions when running Full.**

This issue does not affect Chinachu installations managed by other service managers (such as systemd).

### Migrating from gamma

When migrating from `gamma` to `thorn`, back up your configuration and data beforehand.

Full compatibility with older configurations is not guaranteed. Some settings and recording history may require migration.

## Service management

### PM2 setup and repair

PM2 setup and repair are available through Installer option 6.

```sh
./chinachu installer 6
```

The following operations are available:

1. PM2 setup (Local / Root)
2. Status
3. Remove / Cleanup Chinachu registrations
4. Log rotation (optional)
5. Legacy PM2 repair (thorn.34–44)

An existing external PM2 installation is reused when available.

Root PM2 requires a non-root `uid` and a valid `gid` in `config.json`. PM2 commands must also be run under the root account.

For a PM2 account dedicated to Chinachu, the Installer also configures automatic startup. If PM2 is shared with other applications, review the existing saved registrations and automatic startup settings.

When repairing a legacy PM2 environment, services such as Mirakurun that depend on Chinachu's internal Node.js environment may be restarted as part of the migration.

### PM2 commands

Check service status:

```sh
pm2 status
```

Restart services:

```sh
pm2 restart chinachu-wui
pm2 restart chinachu-operator
```

View service logs:

```sh
pm2 logs chinachu-operator
pm2 logs chinachu-wui
```

Service status and logs are also available directly from the web interface. When using Local PM2, Operator and WUI can be restarted from the web interface.

Check active recordings and upcoming reservations before restarting Operator.

For further runtime information, see [Node.js 26 migration and technical details](docs/node26-performance.md).

To use Chinachu from other apps or scripts, see the [API reference](docs/api.md) (in Japanese).

## Series management

Series management associates recordings and reservations with television series and individual episodes.

Confirmed series information can be used for programme titles, episode numbers, subtitles, and recording filenames.

Series identifiers are displayed in reservation and recorded-result lists. Associated series and episodes can also be opened directly from recording cards.

Automatic series and episode associations can be corrected manually.

### Recording filenames

Enable series-based recording filenames in Settings to use confirmed series titles, episode numbers, and subtitles when recording starts.

This feature is disabled by default.

Existing recordings can also be renamed using confirmed series information:

- Rename recordings belonging to an individual series from Series details.
- Preview and apply bulk renaming across all series through Cleaner.

### Series dictionaries

The following external programme dictionaries are available under **Settings → Series**:

| Source | Default |
|---|---|
| [しょぼいカレンダー (Syoboi Calendar)](https://cal.syoboi.jp/) | Enabled |
| [Bangumi](https://bgm.tv/) | Disabled |
| [Japanese Wikipedia](https://ja.wikipedia.org/) | Disabled |

Restart the WUI after enabling or disabling a dictionary.

Bangumi and Wikipedia complement each other when both are enabled, providing additional programme and episode information for live-action television series.

The starting year for Wikipedia data collection can be configured in Settings. The default is 2000.

Disabling a dictionary stops its data acquisition, automatic matching, information supplementation, and searches for new manual associations.

Existing dictionary data and update progress are preserved and reused when the dictionary is enabled again. Previously acquired dictionary data can also be used offline.

Existing manual corrections and custom series remain available independently of these settings. Recording, reservations, and recording rules are unaffected.

## Network access and authentication

Chinachu is intended for use on private or access-controlled networks. Direct Internet exposure is not recommended.

Optional administrator login authentication and TOTP-based two-factor authentication are available.

To configure authentication:

```sh
./chinachu auth setup
```

Then enable authentication under **設定 → ログイン認証** (Settings → Login Authentication) in the web interface.

To disable two-factor authentication:

```sh
./chinachu auth disable-totp
```

To disable login authentication:

```sh
./chinachu auth disable-auth
```

## Known issues

### LoTSumi on iOS / iPadOS 27 or later

On iPhones and iPads running version 27 or later, LoTSumi can stutter or freeze while the sound continues. **Set the playback method for iPhone and iPad to the server transcode** (設定 → 再生 → 再生方式).

If the server has an Intel or AMD GPU, including one built into the CPU, try setting the conversion method (設定 → 再生 → 動画処理 → トランスコードの変換方式) to VA-API. It greatly reduces the CPU load and usually gives a better picture. Use この方式を試す on the same page to check that it works. A driver may need to be installed first; for 5th-generation Intel Core or later, `intel-media-va-driver-non-free` is recommended.

Safari turns off its fast code execution (JIT) on pages opened over plain `http://`, even on a home network, and Chinachu is served over HTTP. WebKit describes this as [intended behaviour](https://bugs.webkit.org/show_bug.cgi?id=324968), and it applies to other iOS browsers that use the same engine. LoTSumi on its own, tested outside Chinachu, played normally over HTTPS on an iPhone 16 Plus with iOS 27.3.1.

WebKit has since [restored part of the JIT](https://github.com/WebKit/WebKit/pull/83654) for these pages. It is not yet known which iOS version will include the change, or whether it will be enough, so we are waiting to see how it turns out.

There are currently no plans to add HTTPS to Chinachu: each user would have to prepare a certificate and keep it renewed, which is a lot of trouble for home use.

## External data sources and licenses

### Syoboi Calendar

Programme and episode information is obtained from [しょぼいカレンダー](https://cal.syoboi.jp/).

### Bangumi

Work and episode data are obtained from [Bangumi Archive](https://github.com/bangumi/Archive) under Bangumi's [copyright statement and developer platform terms](https://bgm.tv/about/copyright).

Entry data are covered by [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).

### Japanese Wikipedia

The dictionary uses the official Action and REST APIs of [Japanese Wikipedia](https://ja.wikipedia.org/).

Wikipedia text is generally available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), subject to the [Wikimedia Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use).

The work dictionary includes links to the source article revisions.

When reusing, adapting, or redistributing copyrighted content, follow the applicable attribution, change-notice, and share-alike requirements.

Chinachu fetches and builds external dictionaries locally. Generated databases, downloaded archives, and HTML caches are not included in Chinachu releases.

## License

Chinachu thorn inherits the [MIT License](LICENSE) from the original Chinachu project.

External data are subject to their respective licenses.
