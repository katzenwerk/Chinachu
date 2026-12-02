# Chinachu thorn

Chinachu thorn is a TV recording and management application for Linux using Mirakurun.

`thorn` is an unofficial maintenance branch of Chinachu `gamma`, updated for modern Linux environments with a redesigned web interface and improvements focused on recording stability, ease of use, and long-term maintainability.

See [CHANGELOG.md](CHANGELOG.md) for release history. Some features are experimental.

## Key improvements over gamma

### Recording and scheduling

- Reservation and recording timelines with tuner usage visualization
- Configurable recording boundary priorities
- Improved recording recovery and reliability
- Automatic and manual MPEG-TS quality analysis
- Detailed recording results and monthly CSV reports
- Configurable notifications via Slack, Pushover, email, and external commands

### Recording and series management

- Series-based recording and reservation management (Beta)
- Programme and episode information from Syoboi Calendar, Bangumi, and Japanese Wikipedia
- Optional recording filenames based on confirmed series titles, episode numbers, and subtitles
- Series-based filename cleanup and bulk renaming
- Multiple recording destinations with storage and mount protection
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
- Access to a Mirakurun server (4.1.3 or later recommended)
- FFmpeg / ffprobe
- `libatomic` runtime library
- PM2 (optional, for service management and automatic startup)

On supported APT-based distributions, the Installer can install missing FFmpeg and `libatomic` packages.

The `libatomic` package name varies by Linux distribution:

- Debian / Ubuntu / Linux Mint: `libatomic1`
- RHEL / CentOS Stream / Rocky Linux / AlmaLinux: `libatomic`

Mirakurun may run on the same machine or on a separate server.

Node.js and npm for Chinachu are provided by the Installer through Nave without modifying the system-wide Node.js installation.

PM2 uses an external Node.js environment. If you plan to use PM2, make Node.js and npm available in the PM2 user's shell. The Installer reuses an existing external PM2 installation or installs PM2 if needed.

## Installation

```sh
git clone -b thorn https://github.com/katzenwerk/Chinachu.git
cd Chinachu
./chinachu installer full
```

The Installer prepares Node.js, npm, dependencies, configuration files, and runtime data, and verifies the installation.

Existing configuration and recording data are preserved.

When Full finishes in a terminal, press **Enter** or answer **y** to set up PM2 for Operator and WUI. Choose **Local PM2** for the recommended setup. If you use systemd or another service manager, answer **n**, then configure and start both services yourself.

### Web interface

Once Chinachu is running, open the following address in your browser:

```text
http://<server-ip>:20772/
```

Configure the Mirakurun connection, recording directories, recording rules, and other preferences through the web interface.

Ensure that your recording directories are mounted and writable before starting regular recording operations.

## Service management

### Local PM2 (recommended)

After installing Local PM2, open a new terminal to use the `pm2` command.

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

### Root PM2

Root PM2 requires a non-root `uid` and a valid `gid` in `config.json`. Full sets these when it creates the configuration for a new installation.

Run PM2 commands from the root PM2 account.

```sh
sudo -i
pm2 status
```

### PM2 setup, repair, and removal

To manage PM2 registrations after installation, run:

```sh
./chinachu installer 6
```

The Installer provides the following operations:

- Setup / Repair
- Status refresh
- Remove / Cleanup
- Log rotation (optional)

Remove / Cleanup removes Chinachu registrations from the selected PM2 account and cleans up obsolete Chinachu-managed runtime files when they are no longer in use. Existing configuration, recordings, logs, external PM2, and log rotation settings are preserved.

For a dedicated PM2 account, Setup / Repair saves the registrations and configures automatic startup. If the account is shared with other applications, consult its administrator before changing saved registrations or automatic startup settings.

## Updating

Check active recordings and upcoming reservations before stopping or restarting services.

Starting with thorn.34, Chinachu uses Node.js 26 and requires the `libatomic` runtime library. Ensure it is available before updating from an earlier version.

### From thorn.31 onward

```sh
./chinachu upgrade
```

Upgrade handles source updates, runtime dependencies, and PM2 service management. A Git checkout with a configured upstream branch is required. Manual `git pull` is not needed.

### From thorn.30 and earlier

Back up your configuration and data, and stop Chinachu services before updating.

For an existing checkout of the `thorn` branch with its upstream configured:

```sh
git pull --ff-only &&
./chinachu installer full
```

Follow the service setup instructions after Full. An intermediate upgrade to thorn.31 is not required.

When migrating from `gamma`, back up your configuration and data before switching to `thorn`. Compatibility with older configurations is not guaranteed. Some settings and recording history may require migration.

### PM2 migration

thorn.45 replaces the internal PM2 environment with standard, externally installed PM2, resolving management issues introduced with the move to Node.js 26 in thorn.34.

When updating from thorn.44 or earlier, existing PM2 users should re-register their services once after updating, even if they appear to be working normally.

```sh
./chinachu installer 6
```

1. Select **Remove / Cleanup** for the existing PM2 account.
2. Select **Setup / Repair** to register the services again.

If prompted to run `./chinachu installer full`, follow the Installer's instructions, including PM2 setup at the end.

Existing configuration, recordings, logs, and log rotation settings are preserved. Once migrated, subsequent upgrades do not normally require PM2 re-registration.

### Repairing an existing installation

To repair and verify the runtime environment:

```sh
./chinachu installer full
```

For runtime-only repair, skip the optional PM2 setup. To repair only PM2 registrations, use [Installer option 6](#pm2-setup-repair-and-removal).

If an incomplete update leaves services stopped, repair the installation and restart only the services that were previously running.

See [CHANGELOG.md](CHANGELOG.md) for release-specific instructions and [Node.js 26 migration and technical details](docs/node26-performance.md) for advanced runtime management.

## Series management

Series management associates recordings and reservations with television series and individual episodes.

Confirmed series information can be used for programme titles, episode numbers, subtitles, and recording filenames.

Series identifiers are displayed in reservation and recorded-result lists. Associated series and episodes can also be opened directly from recording cards.

Automatic associations can be corrected manually.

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

Bangumi and Wikipedia supplement each other when both are enabled, providing additional programme and episode information for live-action television series.

The starting year for Wikipedia data collection can be configured in Settings. The default is 2000.

Disabling a dictionary stops its acquisition, automatic matching, supplementation, and searches for new manual links.

Existing dictionary data and update progress are preserved and reused when the dictionary is enabled again. Saved dictionary data are also available offline.

Existing manual corrections and original series remain available independently of these settings. Recording, reservations, and recording rules are unaffected.

## Network access and authentication

Chinachu is intended for private or access-controlled networks. Direct Internet exposure is not recommended.

Optional administrator authentication and TOTP-based two-factor authentication are available.

To configure authentication:

```sh
./chinachu auth setup
```

Then enable authentication under **設定 → ログイン認証** in the web interface.

To disable two-factor authentication:

```sh
./chinachu auth disable-totp
```

To disable authentication:

```sh
./chinachu auth disable-auth
```

## External data sources and licenses

### Syoboi Calendar

Programme and episode information is obtained from [しょぼいカレンダー](https://cal.syoboi.jp/).

### Bangumi

Work and episode data are obtained from [Bangumi Archive](https://github.com/bangumi/Archive) under Bangumi's [copyright statement and developer platform terms](https://bgm.tv/about/copyright).

Entry data are covered by [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/).

### Japanese Wikipedia

The dictionary uses the official Action and REST APIs of [Japanese Wikipedia](https://ja.wikipedia.org/).

Wikipedia text is generally available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/), subject to the [Wikimedia Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use).

The work dictionary links to the source article revision.

When reusing, adapting, or redistributing copyrighted content, follow the applicable attribution, change-notice, and share-alike requirements.

Chinachu fetches and builds external dictionaries locally. Generated databases, downloaded archives, and HTML caches are not included in Chinachu releases.

## License

Chinachu thorn inherits the [MIT License](LICENSE) from the original Chinachu project.

External data are subject to their respective licenses.
