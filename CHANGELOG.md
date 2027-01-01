# Chinachu 0.10.7-thorn.59

## Rules

- The recording folder of several rules can now be changed together from the rules page. Reservations follow; files already recorded are not moved.
- Fixed the rules page showing old settings after a rule was changed in another tab or on another device.

## Web UI

- The Gerbera log can now be viewed under Services and Logs, when the Gerbera integration is on.
- Added a button to the Mirakurun and Gerbera tabs that opens their own web pages.

## Miscellaneous

- Fixed garbled text when an automatically saved recording history CSV was opened in Excel by double-clicking. Files from past months can be downloaded again from Services and Logs.

# Chinachu 0.10.7-thorn.58

## API Reference

- Added an [API reference](https://github.com/katzenwerk/Chinachu/blob/thorn/docs/api.md) (in Japanese) for using Chinachu from other apps and scripts. It can also be opened from the help.

## Recording

- Fixed recordings being cut off about five minutes after the scheduled end when a programme ran over and the new end time was not yet known.
- When the connection to Mirakurun is lost during a recording, it is now restored and the recording goes on in the same file. Before, the rest of the programme was often lost.

## Series

- The screen for gathering a series into one folder now shows the full paths, from where to where the files are moved.

## Library and Import

- Recordings on an unplugged HDD can now be selected and deleted together, and are included when filtering by missing files. Only their records are removed; the files on the HDD stay.
- (BETA) Chinachu now writes a template of the settings file (XML) for Gerbera, a DLNA server. With Gerbera set up from it, you can choose what to watch from Live, Folders or Series. Confirmed on a PS3 and VLC for iPhone. For the steps, see the Gerbera page in the help, linked from "Gerbera の連携（BETA）" in the settings.
- If you already use the Gerbera integration, do the following once after updating Chinachu to get the new list with live TV:
  1. Stop Gerbera: `sudo systemctl stop gerbera`
  2. Copy the new settings file: `sudo cp ~/Chinachu/data/gerbera/config.xml /etc/gerbera/config.xml` (change `~/Chinachu` if it is elsewhere). Lines you added to the old file are lost, so add them again.
  3. Move the old list away: `sudo sh -c 'mkdir -p /var/lib/gerbera/old && mv /var/lib/gerbera/gerbera.db* /var/lib/gerbera/old/'`. Recordings are not affected.
  4. Start Gerbera: `sudo systemctl start gerbera`. The list is built again, which can take tens of minutes or more with many recordings.

## Playback

- Added the next episode to the player for recordings and library MP4s, at the end and from the control bar. Other episodes of the work can be chosen from a list. The volume, speed and full screen are kept.
- Recordings of several episodes now show where each episode starts on the seek bar, and playback can go to any of them, also from the episode before. The positions are estimates from the schedule.
- The seek bar now shows the time under the pointer, and on a PC a picture of the scene when the mouse rests.
- Places with drops found by the TS analysis are now marked in red on the seek bar.
- Fixed playback not starting again after watching a transcoded video to the end.

# Chinachu 0.10.7-thorn.57

## Recording

- (BETA) A recording of several episodes can now be split into one file per episode from maintenance, on a PC. The original is kept, and cannot be deleted until the split is done.
- Rules can now skip episodes already recorded without problems on the same channel. A notice is shown when one is skipped.
- Reserving, cancelling and skipping now show a notice when done.
- Fixed the series title and subtitle often being left out of the file name when a recording starts.
- Removed the old drop detection that checked packets while recording (`dropDetectionMode` "ts" and "both"). These now use Mirakurun's drop counts; choose another method in the settings if needed.

## Series

- The files of a series can now be tidied up from its page: delete selected recordings together, or gather the recordings and MP4s into one folder, also on another disk (BETA). Recordings whose file is missing are marked, and can be deleted the same way.
- Later seasons are now found when the broadcast uses only the name of the series, or a title such as "Season 3" that the dictionary does not have.
- Episodes are also found by their subtitle when the broadcast gives no episode number.
- Recordings in the unconfirmed list now have the same context menu as elsewhere.
- Fixed titles starting with marks such as 🅊 not being recognised.
- Fixed recordings of several episodes, such as "#1-2" or "#01-#12", being counted as only their first episode.

## Library and Import

- Importing files from all recording folders now first updates the location of recordings that were moved, and marks those that cannot be found as missing.
- Files split from one broadcast are now imported as separate recordings.
- A finished import no longer stays in the task list. The files it left out can be opened from the finished tasks or when starting an import.
- Recordings on a disconnected disk are now shown as missing until it is connected again.
- The ledger cleanup now continues when a recording folder cannot be read, and leaves its recordings unchanged.
- (BETA) Reworked how thumbnails are provided to Gerbera. If you already use this, set up Gerbera again as described in the help.
- Fixed the thumbnails of MP4s being made again after the files were renamed.

## Web UI

- When adding or editing a rule, matching programs that another rule already reserves are now marked with that rule's number.
- A rule that matches 100 or more programs, or every program in the guide, now shows a warning and asks before it is saved.
- "Delete" now says whether it deletes the recording file or only removes the entry from the ledger.
- Skipping and cancelling a reservation moved to the end of the menu and the details.
- Added a help page about using Chinachu offline.
- Fixed notices appearing behind an open dialog.
- Fixed the guide showing old programs when it was updated while another screen was open.
- Fixed deleted recordings staying in the task list as waiting for a retry.

## Performance

- The Operator uses less memory, and no longer keeps old copies of the recording ledgers after maintenance.
- Fixed the Web UI keeping old copies of the ledgers in memory during long playback and downloads, and after checking file names to rename.

## API

- Added `GET`/`POST recorded-deletion.json` to delete the files of many recordings at once.
- `DELETE recorded/:id` and `recorded/:id/file` now return 409 while the recording is being split. `DELETE recorded/:id` no longer fails when the recording has no history.

# Chinachu 0.10.7-thorn.56

## Recording

- (BETA) Organizing recordings can now create a folder named after the series when no existing one fits. Off by default.
- The recording destination is now shown in the rule list, and in the tooltips and details of reservations and recordings.
- Storage warnings now say why they appear, with the forecast and when the free space was last checked.
- Tuners that Mirakurun reports as faulty no longer count when conflicts are worked out.
- Fixed automatic organizing sometimes choosing the wrong folder after the Operator was restarted.

## Library and Import

- Thumbnails for MP4s are now made automatically. You can also make one again from maintenance.
- Recordings and MP4s whose file is gone are marked as missing in more cases, and automatic tasks leave them alone.
- The details of an MP4 show its full path, with a copy button.
- Fixed imported recordings waiting for a retry forever after they were renamed or their file was gone.
- Fixed pictures blinking while scrolling.

## Series

- The lists of missing episodes and complete series now count every episode you have, even if the recording has problems. The option for recordings that are too short is gone.
- The list of duplicates shows every episode with more than one recording. It no longer suggests which one to keep.
- Recordings that hold several episodes are now marked, and so are episodes you only have in one of them. Deleting such a recording tells you which episodes you would lose.
- The series list now shows how many episodes are missing.
- Episode numbers are also read from MP4 names like "S01E05".
- Manual corrections no longer have to be started over when other programmes update the series.
- Fixed missing episodes and complete series counting MP4s whose file is gone, and not counting broadcasts of several episodes that were split into one MP4 per episode.

## Web UI

- Tabs and buttons now look the same across pages.
- A finished TS analysis is now listed as complete in the task monitor. Problems it found are shown in the TS results below.
- Fixed text and buttons that were hard to read in some color themes, and tooltips that were cut off.
- Fixed some recordings being left out when filtering by destination, and from the count on the storage page.
- Fixed notices and the task monitor reporting a problem when the only errors were at the very end of a recording, where the programme changes.
- The confirmation for deleting a recording now appears right away, even with many recordings.

## Performance

- The WUI and the Operator use less memory, and pages load less data when there are many recordings.
- Context menus open at once on every screen, and recording details and playback open faster when there are many recordings.
- Fixed the WUI using more and more memory while a page was open.

## Updating

- `./chinachu upgrade` shows the running and the new version. After a manual `git pull`, it now restarts the services when needed.
- `./chinachu upgrade` now stops and says why when it cannot read the recordings or reservations. Skipped reservations are no longer shown as the next recording.

## API

- Added `GET`/`POST library/:id/maintenance`, `start` and `end` for `recorded.json`, and `attention`, `channelId` and `storage` for `match.json?mode=page`.
- In the series API, only the response for a single event now includes `correctionToken`.

# Chinachu 0.10.7-thorn.55

## Recording

- Back-to-back recordings hand over tuners more reliably when there are not enough of them.
- Programmes on the same channel now share one tuner when conflicts are worked out.
- Removed the separate priority for conflicting recordings, which could stop another recording midway. The normal recording priority is used instead.
- A recording cut off at the very end no longer counts as a failed TS analysis. If one is already marked as failed, run the analysis again.
- When a TS analysis fails, the reason is shown in plain words.

## Storage

- The Storage page shows about how many days each disk will last. Home and notifications also tell you when one is expected to run low.
- Get a warning a set number of days before that (7 by default). You can change the number of days in the settings, or set it to 0 to turn it off.
- Recording now stops at 10 GB of free space by default (was 3 GB). This also goes by the forecast: a recording that would go below that is not started, and you are notified. Protected programmes go first. You can change the level in the settings.
- If Chinachu is set to delete old recordings to make room, that stays at 3 GB by default and does not use the forecast.
- Fixed false alarms for NVMe drives, and disks that failed to mount at startup going unnoticed.

## Ledger Cleanup and Library

- Ledger cleanup now takes one button. It finds moved recordings and marks missing ones; removing old records and renaming files are optional.
- Remove a missing recording or a Library MP4 from the list, one at a time. Files are not deleted.
- A recording is marked as missing when you try to play or download it and the file is gone.
- Importing MP4 files also updates the ones that were moved or deleted. MP4s on disconnected disks are kept.
- MP4s keep their programme details after the TS is deleted.
- Renaming many files is faster.

## Series

- New lists show series with missing episodes, duplicate recordings, or every episode recorded.
- Search also covers subtitles, cast, staff, channels and years.

## Playback and Web UI

- Captions and on-screen text no longer flicker with LoTSumi.
- "FFmpeg compatible playback" is now called "transcode" (トランスコード).
- Fixed an empty search page opening by itself, and tooltip errors in older browsers.

## Miscellaneous

- DLNA thumbnails: one failure no longer stops the rest, and updates are lighter with many recordings.
- API: added `GET`/`DELETE recorded/:id/ledger` and `DELETE library/:id/ledger`. Notification commands also receive `metadata.forecast`.

# Chinachu 0.10.7-thorn.54

## Recording

- Cut-off head and tail warnings no longer appear on recordings that start a little early. They were judged by the time Chinachu started recording, which can differ from where the file really begins (Mirakurun's buffer, server clock); they are now judged by the broadcast clock in the file. The programme details show the recording's start and end on that clock. For older recordings, run ffprobe again from maintenance.
- A recording whose TS analysis has not finished yet is shown as waiting for it, not as incomplete.
- Fix recordings that started right after the Operator started being requested with the wrong priority.

## Storage and Notifications

- Chinachu now checks every minute that each recording destination is ready to record to, even with no reservations, in a way designed not to wake sleeping HDDs. Problems are notified. This is separate from the smartd notifications, which report the health of the disk itself.
- The storage item in the side menu shows a dot for storage warnings: amber at the warning threshold, red for low space, unavailable storage or SMART errors not yet marked as checked. The dot does not follow the smartd notification settings.

## Series

- Renaming a series right after saving a correction waits for the series to be rebuilt instead of failing.
- Small display fixes in the episode cards: the recording row counts only recordings that still exist, logos stay on one line, MP4s are listed like recordings, and TS findings marked OK no longer put a mark on the logo.

## Library

- MP4s show an "MP4" tag instead of the broadcaster logo, in the library, the series and the player.

## Web UI

- The side menu shows counts for series, the library and rules, and each count opens its list.
- The header filter fields look and behave alike. On the guide, typing moves to programme search. On Home, typing lists where to look (series, recorded results, reservations, rules or the guide).
- Settings are regrouped into clearer tabs, and their descriptions say what you will see. Config keys are unchanged. The save notice says only whether the Operator or the WUI needs a restart.
- The rule editor names the rule being edited. The hour range help explains empty ends and ranges that cross midnight.
- On TVs such as Fire TV, buttons at the bottom right scroll every page, and arrow keys move the guide.
- Fix a regenerated thumbnail that kept showing the old image.
- Tooltips now match the WUI's design and colour palette.
- New colour themes: Dusty Rose, Dusty Blue and Blush Mauve.
- Small display fixes: the menu dots and header icons line up, and the phone header is lower.

## Miscellaneous

- A DLNA server such as Gerbera can show Chinachu's thumbnails instead of its own. The author added this to use Chinachu's thumbnails in Gerbera. It needs detailed changes on the DLNA server, so it is set only in `config.json` (`dlnaThumbnailLinkEnabled`) and not shown in the settings; see the help.
- Lighter operation: the guide's data is downloaded again only when it has changed (`/api/schedule.json` answers with 304; the response is unchanged), the Operator reads and writes its ledgers less often, and drama dictionary changes rebuild the series at most every six hours. An unused font (5.7MB) is removed.
- Restarting the WUI no longer waits 10 seconds when the log screen or playback is open.
- Status polling no longer fills the WUI access log. Uncaught WUI errors are logged with their stack.

# Chinachu 0.10.7-thorn.53

## Installing and Updating Chinachu

- The WUI tells you when a new version is available. A notice appears once per version in each browser, and a dot stays beside the version in the side menu until you update (on phones, on the menu button and on Settings). Open either one to read the changes. Updating is still done with `./chinachu upgrade`.
- Choose which releases to be told about in Settings → Services → Chinachu updates: all releases, including pre-releases (the default), or stable releases only.
- `./chinachu upgrade` no longer asks for sudo when Chinachu runs only under your own PM2. In other setups it asks as before.
- Fix a regression from thorn.45: `./chinachu upgrade` can again go ahead while recording, after asking (as in thorn.34).

## Miscellaneous

- The title's copy icon in the detail dialog is a size smaller, so it no longer reads like part of the title.
- Node.js is updated to 26.15.1, and nodemailer, dateformat and semver are updated. `./chinachu upgrade` installs them.

# Chinachu 0.10.7-thorn.52

## Playback

- mpeg2toh264 is removed. LoTSumi now plays correctly on the devices where its picture used to break up. Playback tries the chosen method and then the other one (LoTSumi or transcoding), and a device set to mpeg2toh264 uses its default.
- Transcoding can now use VA-API. Choose standard (CPU, as before), VA-API, or VA-API at 60p in Settings → Basic → Video processing. VA-API also works with the graphics built into Intel CPUs. Before use, a short sample is converted; when the GPU cannot deinterlace, only that step runs on the CPU, and when it cannot convert at all, the standard method is used. "Try this method" runs the check before saving. This is still being tried out; the help lists the drivers to install.

## Programme Actions

- The detail dialog and the right-click menus offer one series item: "Link to series" or "Fix series and episode".
- Wikipedia search is removed. Google search uses the title without episode numbers, subtitles, enclosed characters and leading brackets, or the series name when the programme is linked to one.
- Copy the title with an icon beside it in the detail dialog. Copy the file path from the dialog and the right-click menus (on computers only). Copying from the dialog now works over plain HTTP.
- Downloads are saved under the recording's file name instead of the same name every time. `recorded/:id/file` adds `filename*` with the file name to `Content-Disposition`; the former `filename` stays for older clients.

## Series

- Renaming a series also renames the MP4 files placed on its confirmed episodes, in the same format. An MP4 with the same name as a recording takes the recording's new name, so they stay linked.

## Notifications

- smartmontools' smartd can report disk problems (SMART warnings) through the routes set up in the WUI, as a new "disk problem" event. Register `tools/smartd-notify` with smartd once; the notification tab and the help explain how. It sends directly, so the WUI and the Operator need not be running.
- Disk problems also appear as a notice, on the home page and on the storage page, which keeps them until they are marked as checked.

## Miscellaneous

- A rule with only a minimum or only a maximum duration now applies that limit. Before, a duration was checked only when both were set. The rule editor takes minutes.
- The side menu's series count is shown in a neutral colour and opens the series that need a check. The recorded counts explain themselves and open the list narrowed to what they count. The menu item opens the recorded list unfiltered; the result-kind filter is no longer kept in the browser.
- The `test` CLI command and the `operTweeter` and `storageLowSpaceNotifyTo` warnings are removed; they no longer did anything.

# Chinachu 0.10.7-thorn.51

## Playback

- Choose the playback speed for recordings played with LoTSumi, as with mpeg2toh264 and transcoding. The pitch stays the same. Live and chase playback keep a fixed speed.
- With LoTSumi 0.5.0, seeking reaches every part of a recording, including where reception was lost.

## Post-processing and Tasks

- Moving recordings into folders now waits in the post-processing queue, as renames do, ahead of automatic file reads. A queued move or rename can be cancelled from the post-processing panel.
- Series renames also wait in the queue; the rename dialog says why it is waiting and can cancel a rename that has not started.
- The ledger check lists recordings that automatic post-processing will not pick up (a failed or missing TS analysis, a missing thumbnail) and can request them all at once. They run one at a time while nothing else needs the disks, and a request not yet started can be cancelled.
- A folder import can be started for the destinations on one disk, leaving the other disks idle.

## Notifications

- Recording failures, aborts and TS analysis findings appear as notices in the WUI as they happen, whether or not external notifications are set up.
- Dialogs tell you what they added to post-processing, and a finished folder import says how many recordings it added.

## Installing and Updating Chinachu

- `./chinachu installer verify` checks the notification and login settings files, which the WUI reads only when no other user can access them. A wrong owner, permission or content is reported with the command that fixes it, and files in `data` and `log` owned by another user are listed as a warning.
- When the notification settings cannot be read, the rest of the settings page still works, and the notification tab asks you to run `./chinachu installer verify`.

## Miscellaneous

- Right-click menus usually open already filled in, and only one menu is open at a time.
- The library keeps the pages already loaded when it refreshes.
- Series are no longer rebuilt every few seconds while the drama dictionary is being built; they are rebuilt once when it finishes.
- After storage thresholds are saved, the storage page judges capacity by the new thresholds and says when the Operator has not restarted yet.

# Chinachu 0.10.7-thorn.50

## Library

- List TS and MP4 files together, without a format choice. The page is still being developed.
- The list no longer repeats where each file is stored, and the header keeps the tabs and the search box on one line.

## Series

- Show a series' future skipped reservations beside its episodes (off by default; choose it in the page header). They are not counted as episodes, and their menu offers to cancel the skip.
- Remove the card size choice. Automatic columns keep the former medium width.
- Take filename marks from the programme's EPG flags as well, when the title shows them away from its edges or not at all. A final-episode flag that arrives later now reaches the rename candidates.

## Playback

- When LoTSumi stops with an error during playback, play, skip, the timeline and the retry button open it again at the same point. A stop after playback has begun no longer switches to another playback method on its own.
- Show damaged data that LoTSumi skipped in the status line for a few seconds.
- After a player control is used with the mouse or a tap, the arrow keys keep skipping.

## Post-processing and Tasks

- The task panel in the header lists each kind of work on its own row, with the TS file being analysed and its progress. Cumulative counts are left to the post-processing page, and the panel uses the same hold button as that page.
- The post-processing page can list the files the last import did not register, grouped by reason. A finished import no longer counts them as waiting work.

## Timeline

- Switch between reservations and recordings to match the time range: recordings when the current time is beyond the range, reservations when it is before it. A tab chosen by hand stays until the range moves again, and a short note says why the tab changed.

## Miscellaneous

- Live and chase playback buttons on recording cards become icons over the thumbnail.
- On phones, reservation and search rows keep their second line on one line.
- Reservation menus open without reading the programme again, unless the reservation is about to start.
- The header stays within the window at narrow widths instead of pushing the notification button out.

# Chinachu 0.10.7-thorn.49

thorn.48 was tagged but not released. If you are updating from thorn.47, read the thorn.48 notes below as well.

## Library

- Add a Library page. Imported MP4 files are listed with TS recordings and can be played in the browser. The page is still being developed, and its layout and operations will change.
- Library MP4 files can also be played through the server transcode (experimental). Choose it from the playback method control in the player. If the browser cannot play the file's format (such as HEVC), playback switches to the transcode automatically.

## File Import

- Rename TS Recording Import to File Import, and add MP4 as a file type. MP4 files are registered in a separate ledger for the Library and are never added to Recorded Results. TS files are imported as before.

## Series

- Keep remakes and later seasons apart from an earlier work with the same title, using the production year (制作:YYYY年) and a quoted subtitle in the programme description.
- Place an episode numbered on from an earlier season in the later season that has that episode number.

## Playback

- Update LoTSumi to 0.4.0 and turn on its automatic inverse telecine (experimental) for all programmes. Film material converted to 29.97i is shown at its original 24 frames per second when the 2:3 pattern is detected; otherwise it is deinterlaced as before.
- For anime and cinema programmes, tell LoTSumi that the programme is likely film, so that inverse telecine starts on less evidence. Other genres keep the standard rules, since applying this to video material causes false detections. Live playback follows the genre of the programme on air.
- After dragging the seek bar, the arrow keys and the space key work again without clicking the picture.

## Miscellaneous

- Right-click menus offer the same items as the detail dialog on every screen.
- Update LoTSumi to 0.4.0. `./chinachu upgrade` installs it; see [README.md](README.md#updating).

# Chinachu 0.10.7-thorn.48

## Playback

- Add LoTSumi, a playback method that plays TS recordings with FFmpeg running inside the device's browser. It draws the video itself and deinterlaces interlaced broadcasts (bob). The server does not transcode, so server load stays low, and ARIB captions and superimposed text are displayed. Uses LoTSumi 0.2.0.
- Choose the playback method (LoTSumi, mpeg2toh264, or transcoding) for each device type (PC, iPhone/iPad, Android, TV) in Settings. LoTSumi is the default on every device type except TV, which defaults to transcoding.
- If the selected method fails, playback automatically falls back to the others. The method can also be switched from the player controls.
- Support chase playback of recordings in progress with every playback method.
- Add an option to resume recorded programmes from where playback last stopped. Positions are saved in each browser.
- Allow seeking anywhere in a recording during transcoded playback.
- Improve transcoded playback on Android Chrome and Fire TV.
- Show only the mute button on iPhone and iPad, where volume is controlled with the hardware buttons.

## TS Recording Import

- Run TS imports as background jobs, with candidate scanning on the task screen.
- Register bulk imports without a separate approval step.

## Post-processing and Tasks

- Add a setting to pause all automatic post-processing. Running tasks finish, and queued tasks wait until it is resumed. The pause persists across restarts.
- Show the task status as an icon in the header, with the task count and a link to the task screen.

## Recorded Results

- Filter by result type (recorded, deleted, missing, missed, skipped) and status (attention, DROP/TS issues) independently.
- Treat CC errors confined to the last few seconds of a file as a programme-boundary artefact, and allow other TS findings to be marked as reviewed after playback.
- Simplify status display and tags in the list.

## WUI

- Adjust styles and design tokens.

## Miscellaneous

- Add LoTSumi as a dependency. `./chinachu upgrade` installs it; see [README.md](README.md#updating).

# Chinachu 0.10.7-thorn.47

## TS Recording Import

- Add support for importing existing TS files (`.ts` / `.m2ts`) into Recorded Results.
- Support batch imports by recording folder.
- Extract programme information from TS files, with support for series management, thumbnail generation, and TS analysis.
- Support import candidate review, duplicate checks, and pausing and resuming imports.

## Series Management

- Add settings to display series-based titles, episode numbers, and subtitles in programme details, hover previews, reservations, and recorded results.
- Display both the series-based title and the original EPG title in programme details.
- Simplify the series list layout and improve title readability.
- Speed up series-based filename cleanup.
- Prevent recording filename collisions.

## Programme Guide

- Adjust selected programme colors.
- Make date selection controls more compact.

## Timeline

- Improve the accuracy of tuner identification during recording.
- Standardize recording history timelines on EPG broadcast times.
- Improve channel logos, programme title presentation, and keyboard navigation.

## WUI

- Slim down the desktop header.
- Improve display density in reservation and recorded-result lists.
- Improve layouts on tablets and smartphones.
- Improve scroll position restoration when navigating between pages.

## Settings and Help

- Reorganize series-related settings.
- Update recording filename recommendations to focus on `<fulltitle2>` and `<fulltitle3>`.
- Update help descriptions, filename format examples, and usage notes.

## Miscellaneous

- Display PM2 service status after restarting services.
- Update Chinachu’s bundled Mirakurun client to 4.3.0 and update DOMPurify and ws to address dependency security advisories. This does not update a separately installed Mirakurun server.

# Chinachu 0.10.7-thorn.46

## Installing and Updating Chinachu

- Fix Installer and Upgrade regressions related to PM2 management and migration.
- Detect and repair legacy PM2 references in running processes, saved registrations, and systemd startup configurations.
- Preserve existing Local or Root PM2 management, service registrations, and running states during migration.
- Repair dependencies on Chinachu's internal Node.js environment, including those used by other services such as Mirakurun, and restart affected services when necessary.
- Add a dedicated legacy PM2 repair option to the Installer's PM2 management menu.

**Users updating from thorn.45 or earlier are advised to run the latest `./chinachu installer full`. If using PM2, follow the Installer's instructions to repair the PM2 environment.**

These PM2 issues do not affect installations managed by other service managers (such as systemd).

See [README.md](README.md#updating) for update instructions.

## Performance Improvements

### MATCH

- Optimize MATCH ledger construction by reducing redundant normalization and comparison operations.
- Improve recording presence checks through indexed lookups, reducing processing overhead when handling large recording histories.

### Series Management

- Introduce incremental updates to series information, updating affected series instead of rebuilding the entire projection whenever recording or reservation data changes.
- Reduce unnecessary full rebuilds when external programme information or dictionary data changes without affecting matching results.
- Schedule full series refreshes twice daily, taking recording activity and upcoming reservations into account.
- Avoid redundant full refreshes when a full rebuild has recently completed.
- Improve the recovery of series information following incomplete updates.

## Series Management

- Improve the freshness of upcoming reservation information and series associations.
- Prevent unchanged recording and reservation data from unnecessarily invalidating manual correction operations.
- Refresh recording thumbnails and representative series images without rebuilding series associations.
- Improve thumbnail update handling in series lists, series details, and recording notifications.

## Security and Dependencies

- Update `fast-xml-parser` from 5.11.1 to 5.12.1.
- Update `glob` (Mirakurun dependency) from 14.0.3 to 14.0.6.
- Update related transitive dependencies to address known vulnerabilities.

## Tests

- Update Installer, Upgrade, and PM2 management tests to cover legacy environment repair and service migration.
- Update MATCH and series management tests to cover optimized ledger construction, incremental updates, and data consistency.


# Chinachu 0.10.7-thorn.45

## Installing and Updating Chinachu

Fixed PM2 management issues introduced with the move to Node.js 26 in thorn.34 and affecting releases through thorn.44.

**If you are already running Chinachu with PM2, we recommend re-registering the services after updating, even if everything appears to be working normally.**

When no recordings are in progress or about to start:

1. Run `./chinachu installer 6`.
2. Select **3. Remove / Cleanup**.
3. Select **1. Setup / Repair**.

If prompted to run `./chinachu installer full`, exit the menu and run Full. Press **Enter** at the end of Full to continue directly to PM2 setup.

Your existing settings, recordings, logs, and log rotation settings will be preserved.

Chinachu now uses an externally installed PM2 instead of maintaining its own internal PM2 installation, restoring service management through standard PM2 commands.

After a successful interactive Full, the Installer asks whether to set up PM2. Choose **n** if you manage Operator and WUI through systemd or another service manager.

After successful PM2 setup or repair, the Installer offers to install `pm2-logrotate` if it is not already installed. Installation is recommended and selected by default. Existing log rotation settings are preserved.

## Series Management

- Japanese Wikipedia dictionary updates now work without Python. Existing dictionary data, downloads, and update progress are kept.
- Show series identifiers such as `TID` and `BG` in reservation and recorded-result lists, and a Ⓢ indicator on recording cards and upcoming reservations on Home. Selecting Ⓢ opens the associated series and, when the episode is confirmed, the corresponding episode.
- Extend the Home recording-card context menu to match Recorded Results, allowing users to open the associated series and correct series and episode associations.

## Recording Filenames

- Add an optional setting to use confirmed series titles, episode numbers, and subtitles in filenames at recording start. Disabled by default. Fall back to EPG-based naming if the filename exceeds 255 bytes, including the extension and any `【録画中】` prefix.
- Add bulk filename cleanup across all series after file location checks and path repairs in Cleaner. Preview and apply the proposed changes, skipping filenames that exceed 255 bytes including the extension.

## Tests

- Update Installer and Upgrade tests for external PM2 and remove tests for the retired runtime diagnostics.
- Combine overlapping tests for programme details, reservation matching, Mirakurun, and recording deletion. Remove two checks for obsolete Home layout identifiers.

# Chinachu 0.10.7-thorn.44

## Series Management

- Fill in missing episode numbers and subtitles from programme descriptions for newly fetched EPG entries and existing reservations and recordings.
- Improve series matching in both directions. Use confirmed broadcasts, including unreserved EPG entries, to identify earlier or later episodes when the evidence agrees. Preserve manual associations and leave conflicting matches unresolved.
- Distinguish recording warnings from pending or incomplete post-processing in series details. Show warnings in orange and post-processing states in gray.

## Recording Filenames

- Add a filename cleanup action to individual series details. Preview the proposed changes and rename eligible recordings in place, preserving their extensions, recording IDs, thumbnails, and TS analysis results.
- Add a dedicated `seriesRenameFormat` setting and the `<fulltitle3>` and `<flags2>` placeholders. Use confirmed series titles, episode numbers, and subtitles, and add `[新]` or `[終]` when the premiere or finale can be verified.

## Recording Results and History

- Prevent false missed-recording alerts by checking the latest recording ledgers before sending a notification. Continue reporting genuine misses after recovery from an outage or Operator downtime.
- Save monthly recording-history CSV entries as each programme’s outcome is finalized. Update existing entries when TS analysis completes, and retain history after files are moved, deleted, or removed from the recording ledger.

## Storage Settings

- Use GB for low-space thresholds, warnings, and logs. Existing MB settings retain their precision until the next settings save, when they migrate to GB. Capacity checks and cleanup behavior remain unchanged.

# Chinachu 0.10.7-thorn.43

## Series Management

- Extend series management to live-action TV dramas using work and episode information from Bangumi Archive and Japanese Wikipedia.
- Rework automatic matching for both anime and live-action works, favoring a single valid candidate or the longest title or alias match when using dictionary data.
- Consolidate Syoboi Calendar, Bangumi, and Wikipedia under Settings → Series, allowing each source to be enabled or disabled independently. Bangumi and Wikipedia are opt-in.

## Recording Deletion and Cleanup

- Improve recording deletion feedback by displaying progress and lock waits in the WUI header and reporting results even after navigating away. Distinguish file deletion failures from ledger save failures.
- Reduce lock contention during recording deletion and refresh storage usage after successful deletions when the recording location is known. Retain thumbnails until history cleanup.
- Improve Cleaner reliability by applying changes against the latest ledger state, preserving concurrent updates and unreviewed entries, and skipping already resolved items.
- Limit Cleaner lock waits to 45 seconds in total and perform recording directory scans outside ledger locks.

## Storage, Settings, and Help

- Standardize WUI storage capacity displays on 1024-based conversions to match the existing warning and recording-stop thresholds.
- Simplify `config.sample.json` for initial setup and revise the recommended settings.
- Update in-app help to reflect the revised configuration and clarify storage protection, recording options, and history retention.

# Chinachu 0.10.7-thorn.42

## Recording History and File Maintenance

- Enrich automatically saved recording-history CSV files with completed TS analysis findings. Migrate legacy CSV headers and preserve recording ledger history if CSV saving fails.
- Add a monthly recording-history viewer under Services and Logs, with search, result filters, pagination, and CSV downloads. Remove the separate manual CSV export from Recorded Results.
- Add a manual action to organize recordings from recording-destination roots into existing subfolders and repair paths for files moved within the same destination. Preview eligible work and run it through Operator with ledger updates, recovery records, and recording/maintenance protections.

## EPG Titles and Rules

- Add opt-in EPG title character normalization for selected alphanumeric and punctuation forms while preserving broadcast-attribute detection. Changes take effect on the next EPG fetch without a service restart.
- Normalize musical and full-width sharp signs to `#` in enabled title processing, including rule matching, programme searches, and WUI previews, without changing description matching or disabled behavior.

## Playback

- Unify LIVE, recorded, and chase-playback overlays and controls, remember caption preferences in the browser, and show available programme information. Refine portrait/landscape layouts, including narrow browser windows.

## Web UI

- Streamline mobile navigation and header actions, recorded-result controls, recording cards, storage summaries, calendar/timeline presentation, and access to TS analysis status from notifications.
- Refine Series details and episode cards. Add a phone-only one-/two-column episode layout switch, with horizontal one-column cards and separate desktop display preferences.
- Align mobile header search icons and avoid unwanted zoom on search focus. Improve timeline borders, long service-log lines, mobile toasts, and touch theme selection; suppress outdated analysis warnings for deleted recordings.

## Notifications, Settings, and Help

- Add external low-storage warning notifications with reminders at the configured warning interval, separate from existing critical storage notifications.
- Clarify Cleaner ledger cleanup choices without changing cleanup behavior, and avoid interrupting service-row pointer interactions when reordering settings.
- Update in-app help for filename placeholders, EPG title normalization, recording-file maintenance, and ledger cleanup.

# Chinachu 0.10.7-thorn.41

## Web UI and Settings

- Reorganize Settings with clearer application and restart requirements, a manual WUI restart action, and a new in-app help page covering configuration options.
- Simplify history retention settings, improve service exclusion and ordering controls, and move advanced filename replacement and ffprobe options to `config.json`. Preserve existing retention values until edited.
- Improve dark-mode appearance with muted genre backgrounds in the programme guide and clearer storage warnings on Home.
- Refine Home recording-card metadata and playback action layout.

## Recording and Post-processing

- Add `<fulltitle2>` to remove unnecessary technical broadcast markers while retaining programme flags and episode information, and `<channel-code>` to identify GR physical channels or BS/CS service IDs.
- Improve post-recording command execution by waiting for file closure and history saving, running commands serially by default, and deferring new commands during recording handoff protection periods. Add `recordedCommandSerial` and sample scripts, including an Amatsukaze task-submission example.
- Unify recording handoff preparation and tail-shortening limits under `handoffPrepSeconds`, changing the default to 10 seconds and retiring `endLackMaxSeconds`.

## Data Management and Reliability

- Standardize MATCH ledger updates on schema v2, with backup and migration of legacy data and safeguards against overwriting existing history.
- Fix an Operator startup race that could overwrite recovered recording history and cause duplicate recording attempts.
- Initialize missing recording rules as an empty list and align sample history retention settings with the existing 365-day defaults.

## Notifications

- Add WUI-managed command notifications using structured JSON input. Saving the new command route replaces legacy command delivery, which is not automatically restored when the route is disabled.
- Improve recording notifications with scheduled broadcast times, channel information, and clearer missed-recording messages.

# Chinachu 0.10.7-thorn.40

## Web UI

- Add a compact picker for 25 color themes (9 single-color and 16 two-color), with light/dark modes and browser-local preferences. Give each two-color theme its own background and matching panels.
- Make TS anomaly lists in programme details compact, with shorter labels, clearer explanations, and broadcast times continuing past 24:00 across midnight.

## Recording Playback

- Add playback speeds from 1.0× to 1.5× with pitch preservation, retain the selected speed when switching sources, and restore 15-second arrow-key seeking after using the timeline.
- Start playback near the selected episode in confirmed multi-episode recordings, using estimated episode boundaries adjusted for the recording start time.
- Play from five seconds before a selected TS anomaly using its estimated PCR position; actual playback accuracy is unverified.

# Chinachu 0.10.7-thorn.39

## Recording Playback

- Add chase playback for ongoing recordings in the WUI, with separate LIVE and chase-playback actions from recording cards and programme details.
- Update the bundled `mpeg2toh264` player and worker to read growing TS files, seek within available recorded data, reconnect after interrupted reads, and offer playback retry.

## Recording Maintenance

- When automatic thumbnail maintenance finds a missing file, verify the recording destination mount and ledger consistency before recording `match.fileMissing`. Stop automatic retries once the absence is confirmed.

## Web UI

- Delay opening programme details until programme and series data are applied. Clean up pending requests and subscriptions if the dialog closes before loading completes.

# Chinachu 0.10.7-thorn.38

## Web UI

- Add a browser-local UI scale control from 70% to 120%, in 5% steps, shared across the WUI. Apply and save the selected scale when slider interaction finishes, keeping dragging stable.
- Standardize Home on layout C and place a compact, color-coded storage-capacity warning immediately above upcoming reservations.
- Separate recording warnings from saved TS analysis findings in recorded results and CSV output, with independent filters.
- Show recording history on the timeline using actual recording times and identified tuners, and expose tuner information in programme details.

## Recording and Maintenance

- Automatically fill missing thumbnails for completed recordings through the existing Operator queue, sharing background processing opportunities with automatic TS analysis while retaining recording and manual-task priority. Add a default-on "サムネイル自動作成" switch in Recording settings to control both post-recording thumbnail creation and missing-thumbnail backfill. Changes take effect after restarting Operator; disabling automatic creation preserves existing thumbnails and keeps manual generation and regeneration available.
- Allow manual thumbnail generation and regeneration at an integer position from 0% to 99%. Keep 35% as the default and preserve the input during maintenance-status updates.
- Expand recording-filename substitutions for broadcast symbols, circled numbers, and corporate abbreviations.

## Notifications

- Add configurable Slack, SMTP email, and Pushover notifications, with separately stored credentials and test sending from unsaved settings.

## Series Management (BETA)

- Add original series registration, dictionary browsing, and a registration list that retains definitions without recordings.
- Improve series association, dictionary-search input, and filtering of current recordings and hidden entries.

# Chinachu 0.10.7-thorn.37

## Recording Files and Organization

- Add an optional `【録画中】` filename prefix, disabled by default, and remove it after recording completion with recovery support for interrupted finalization. Do not combine it with equivalent post-recording rename commands.
- Add optional automatic organization of completed recordings into existing subfolders directly beneath the recording destination, using filename, confirmed series title, and recording history in a configurable priority order.
- Keep automatic folder organization disabled by default. Do not create folders or move files between recording destinations.
- Correct recorded-results CSV path resolution after recording-file relocation.

## Recording Control

- Add global and per-rule recording-boundary priority settings to choose whether an incoming recording's start or an existing recording's end takes precedence during tuner handoff. Retain compatibility with legacy `allowEndLack` settings.
- Send CLI recording-stop requests directly to Operator over IPC instead of rewriting `recording.json`, preserving the reservation-skip update for rule-based recordings.

## Match Ledger and Cleaner

- Stop storing recording-file paths in `match.json` during matching, v2 conversion, maintenance, Cleaner, and deletion-history updates. Resolve file locations from `recorded.json` for recording details, CSV, maintenance, TS analysis registration, Cleaner, and file deletion.
- Keep recording IDs, canonical programme keys, rule associations, and missing/deleted history in match. Continue accepting legacy path-bearing entries, but do not use their paths to locate files or reconstruct match-only history. Retain separate TS analysis file fingerprints.
- Tighten recording-ID and canonical-key matching to prevent one recording from inheriting another recording's path, analysis, or missing-file state. Correct Cleaner removal and repair targeting so another ledger row sharing the programme key is not altered, while retaining explicit history cleanup and verified file restoration.

## Web UI and Post-processing

- Preserve program-detail scroll positions and unchanged content during background refreshes. Keep existing details visible if a refresh fails, showing the error without replacing the dialog.
- Reduce disruptive redraws and scroll resets during background updates in Next WUI programme and status views.
- Expand the Task monitor with running and waiting tasks, programme links and hover previews, and up to 20 recent completions. Avoid unnecessary redraws during periodic updates.
- Expand saved TS analysis details, including CC samples and PCR gap context, and refine automatic-analysis progress, results, and hover controls. Label CC anomalies in saved-TS hover warnings as `DROP疑い` (suspected drops) without changing the underlying analysis.
- Improve recorded-result warning presentation, distinguishing explicitly deleted recordings from missing-file conditions and showing early recording-end timing when available.
- Fix shared hover-popup closing and pointer-transition behavior so previews do not remain visible after leaving their targets.

## Series Management (BETA)

- Extend dictionary matching to consider both broadcast and full titles, including formal titles embedded within programme names, while checking ambiguity before automatic confirmation.
- Add bulk association of selected programmes requiring review, with target revalidation before applying changes.
- Load series lists in batches of 25, automatically fetching more near the end of the visible list and offering a manual "Load more" control.
- Preserve existing series-list entries and visible positions across updates to reduce disruptive redraws.
- Improve bulk-association control accessibility while scrolling, and correct lingering additional-item hover indicators in series lists.
- Simplify Series navigation to "一覧" (List) and "要確認" (Needs Review), combining recorded and reserved series in a single list.

Series matching and bulk correction remain experimental and require validation with actual programme data.

## Upgrade and Runtime

- Improve Upgrade reporting of the current and target versions, local and Chinachu-managed Node.js environments, and runtime dependencies.
- Allow runtime verification or repair independently of whether a Git source update is needed.
- Require explicit confirmation before discarding tracked local changes, preserve untracked files, and stop non-interactive updates when that confirmation is required.

## Verification

- Refresh existing regression tests for match path removal, recording identity, and Cleaner history handling; improve diagnostics for an intermittent Operator recording-start test timeout without changing its timing.
- The last reported full `npm test` run passed 165 tests across 30 suites with no failures; subsequent WUI edits were not covered by that run.

# Chinachu 0.10.7-thorn.36

## Automatic Saved TS Analysis

- Add optional automatic analysis of completed TS files, selecting recent unanalyzed recordings from the recorded ledger without a separate persistent queue.
- Defer or interrupt automatic analysis for recording activity and upcoming recordings, with a configurable recording-count limit (default: 0) and pause/resume controls.
- Store completed and failed analysis results. Keep manual and automatic TS analysis jobs serialized, while allowing manual analysis during recording independently of automatic-analysis limits.

## Post-processing Monitor

- Add a Task tab to Services and Logs to show match, ffprobe, thumbnail, and TS analysis states, pending work, recent completions, and TS results.
- Display current TS analysis progress and remaining unanalyzed recordings.

## Web UI

- Add automatic TS analysis settings, compact analysis status on recording cards, and a recorded-results filter for DROP and TS anomalies.
- Reload the browser when a new WUI process is detected, refreshing the displayed version and client assets.

# Chinachu 0.10.7-thorn.35

## Thorn34 CHANGELOG entries

- Tame overly verbose CHANGELOG entries generated by Codex.

### Web UI

- Fixed program details incorrectly showing completed recordings as reserved when stale reservations remain.
- Prioritized existing recorded data and the latest file path without additional API requests.

# Chinachu 0.10.7-thorn.34

## Runtime and Installation

- Upgrade to Node.js 26.13.0 and Mirakurun Client 4.2.1. Node.js 26 requires the `libatomic` runtime library.
- Improve upgrade recovery and PM2 runtime migration, including startup configuration. Remove managed Node.js 24 after migration.

## Performance and TS Analysis

- Improve performance of Cleaner, Series dictionary searches, and TS analysis.
- Remove fixed SHA requirements from TS analysis while retaining compatibility with saved results.

## WUI and Recording Maintenance

- Restore Live viewing for currently broadcasting programmes and clear search text when switching pages.
- Improve recording maintenance status, error reporting, and saved TS analysis summaries.
- Reduce unnecessary access logs and repeated low-storage warnings.

# Chinachu 0.10.7-thorn.33

## Recording History and Cleaner

- Distinguish missing recording files, recording-ledger inconsistencies, and explicit deletions. Normal lists and details use saved match state without checking recording files.
- Let Cleaner retain history while recording confirmed file absence. Restore missing recordings through explicit searches and path repair; explicitly deleted recordings remain terminal.
- Keep mount and scan failures separate from confirmed absence, and preserve missing-file state across match and Series updates.

## Recording Maintenance and TS Analysis

- Add per-recording maintenance actions for duration probing, thumbnail generation, and saved-file TS analysis. Offer file search when an explicit operation discovers a missing file.
- Reuse Operator's serialized, low-priority post-processing controls, deferring or interrupting optional work to prioritize recording.
- Show completed saved TS analysis on recording cards, with expandable anomaly details and a compact, responsive maintenance dialog.
- Accept completed external TS Analyzer JSON through `POST /api/recorded/:id/analysis.json`, using existing API authentication and CSRF checks. Preserve existing completed results and avoid duplicate writes or reanalysis.
- Add thumbnail creation from the detail dialog when an image is missing. Deinterlace newly generated thumbnails without regenerating existing images automatically.

## Guide and WUI

- Use more of the available guide area, compact station headers, and add an experimental eight-day guide for a selected station while retaining saved display settings.
- Share program hover previews across guides, lists, timelines, and cards, with concise descriptions and placement that switches direction near screen edges.
- Make storage-card links filter rules, reservations, and recorded results by the selected destination, including empty results.
- Add calendar navigation to guides and reservation timelines, and show conflict notifications.
- Improve Series status and detail actions, remove duplicate manual-assignment controls, and add a single-image preview for currently broadcasting programs with recording-start guards.

## Reservation Updates

- Recalculate affected reservations after manual reservation, skip, cancellation, and new-rule operations using the same allocation logic as Scheduler.
- Detect concurrent rule and reservation changes before Scheduler publication, and preserve retryable history when reservation updates fail.

# Chinachu 0.10.7-thorn.32

This release reduces interference from recording post-processing and background updates, strengthens recording-history recovery, and adds a manual TS Analyzer. Improvements to DROP rates and resource usage still require observation under real recording loads.

## Recording Stability

- Run Operator match updates asynchronously and coalesce additional requests, allowing recording streams and timers to continue while matching runs.
- Save recording history under a shared lock against the latest data. Retry temporary lock contention and retain unfinished recording information for recovery after an Operator restart.
- Remove completed manual reservations asynchronously after history is saved, preserving the order of reservation removal and recording hooks.
- Serialize duration probes and thumbnails, limit FFmpeg threads, and run post-processing at low CPU priority. Avoid starting optional post-processing around recording transitions and resume queued work afterwards.
- Move Scheduler preflight calculations to a Worker. Release Scheduler execution state after launch failures without applying a successful-update receipt or processing termination events twice.

## Background Series Updates (Beta)

- Defer dictionary work at safe batch boundaries near recording transitions, releasing its database and lock before resuming saved progress.
- Move ProgLookup parsing and cache updates, and ChID generation, to Workers. Keep existing data usable during updates and preserve verified channel bindings.
- Recover the ChID update and notification path when ProgLookup has committed its cache but its Worker exits before reporting success.
- Move complete series generation off the WUI main thread. Split overview, series and attention details, and event APIs so the Next WUI does not repeatedly fetch the complete snapshot.
- Generate from captured inputs, publish completed results, and coalesce updates received during generation into the next rebuild. Keep the previous usable result if generation fails.
- Revalidate correction targets immediately before saving rather than rejecting changes solely because the display generation changed. Use a shared file lock and merge into the latest manual-correction state to avoid overwriting unrelated changes.
- Keep the hidden-series dialog open across status notifications and polling, and retain correction inputs while rechecking conflicts.

Live behavior, performance, and concurrent Worker writes still require validation.

## Manual TS Analyzer

- Added a manual TS Analyzer to check CC errors (suspected DROP) and PCR time gaps.
- Run `./tools/ts-analyzer FILE.ts` from the Chinachu directory; use `--help` for options.
- These findings do not establish the cause or amount of missing video.

## WUI Stability

- Fixed repeated WUI reconnections when login authentication is disabled and no authentication data file exists.

## Updating and Recovery

- thorn.30 uses the existing one-time manual Git update and the updated `./chinachu installer full`; an intermediate thorn.31 installation is not required. Check recordings and upcoming reservations before stopping services.
- Before rolling back to an older Operator, complete any pending history recovery and confirm that `recording.json` is empty. Older Operators may clear that file at startup. Preserve current ledgers rather than restoring all data from an older backup.

# Chinachu 0.10.7-thorn.31

This release introduces experimental Series management, optional WUI authentication, broadcast clock observation and adjustment support, and improvements to recording diagnostics, maintenance, and usability.

## Series (Beta)

- Added an experimental Series view that associates recordings and reservations by series and episode.
- Uses information from **しょぼいカレンダー** to assist title and episode matching. Results may be incomplete or require manual correction.
- Uses a local SQLite dictionary for external reference data alongside the existing JSON-based data. This integration remains experimental and can be disabled in Settings.

## Cleaner

- Improved Cleaner performance when processing large recording histories.
- Removed persistent backups created during Cleaner execution. If cleanup is interrupted by a process or system failure, history data may require manual recovery.

## WUI Authentication

- Added optional administrator password authentication for the WUI and related API and media endpoints, disabled by default.
- Added optional TOTP-based two-factor authentication (2FA), with QR code setup for authenticator apps such as Google Authenticator.
- Authentication and 2FA do not guarantee security. Direct Internet exposure is not recommended.
- Legacy `config.json` authentication settings are not migrated and require reconfiguration.
- External media clients without the WUI session cookie may not work while authentication is enabled.

To configure administrator authentication, run as the Linux user running the WUI:

```sh
./chinachu auth setup
```

Then enable login authentication and optionally configure 2FA under **設定 → ログイン認証**.

To disable 2FA or login authentication locally:

```sh
./chinachu auth disable-totp
./chinachu auth disable-auth
```

## Installer / Upgrade / PM2

- Added `./chinachu upgrade` for thorn.31 and later. It updates the repository, installs required components, and restarts Chinachu PM2 services when necessary. Manual `git pull` is not required.
- Upgrade checks for active recordings and upcoming reservations before interrupting services. It requires a clean Git working tree and a configured upstream branch.
- Improved the installer to reuse existing Node.js and dependencies when possible, reducing unnecessary installation work.
- Upgrading from `gamma` or thorn.30 and earlier requires a one-time manual Git update and `./chinachu installer full`.
- Removed legacy SysV init-script support. PM2 service setup is available through `./chinachu service setup`. If an upgrade fails, manual recovery may be required.

## Recording / DROP Diagnostics

- Improved recording recovery so eligible manual reservations can resume after a graceful Operator restart.
- Added `dropDetectionMode` to select DROP detection using Mirakurun's DROP WATCH, direct TS stream analysis, both, or neither (`mirakurun`, `ts`, `both`, `off`). The default remains `mirakurun`.
- Direct TS stream analysis is experimental. Its continuity-counter results have not matched `tsDropChkx64.exe` in testing, so they should be treated as diagnostic information rather than definitive DROP counts.
- Added recording-result details for TS stream analysis and detected errors.

## Broadcast Clock

- Added an optional feature to compare broadcast TDT/TOT time with the Chinachu server clock and display the time difference.
- Supports clock checking and optional adjustment through chrony. Adjustment requires manual configuration and authorization, including root crontab setup for scheduled execution when needed.
- Clock observation prioritizes recording activity and does not modify the system clock. Actual clock adjustment requires separate configuration.
- Primarily intended for offline environments where Internet time synchronization is unavailable. When clock adjustment is configured, it can help reduce recording timing errors caused by clock drift.
- Broadcast time may vary slightly between channels and is not necessarily more accurate than Internet-based NTP services such as those provided by NICT.

## Next WUI / Access

- Improved responsive layouts and navigation for smartphones and tablets.
- Added `wuiBlockGlobalAccess`, enabled by default, to restrict WUI access from global IP addresses. This does not replace proper network protection, and reverse proxies may affect source IP detection.
- Improved programme details, title and episode display, search behavior, and Settings organization.
- Restored the "Record Now" action for programmes already on air.

# Chinachu 0.10.7-thorn.30

This planned release replaces the legacy WUI with the Next WUI, introduces the
compact match v2 history format, and expands recording, storage, and ledger
maintenance while preserving the existing recording and reservation workflows.

## Highlights

- Replaced the legacy `web/` application with the Next WUI as the default WUI.
- Added match v2 history, recorded-result reconciliation, and guarded ledger cleanup.
- Expanded filesystem-aware storage protection and Low Storage handling.
- Added recording thumbnails, result history, bitrate statistics, and optional
  monthly CSV output.

## Next WUI

- Added Home, programme guide, search, reservations, recording, recorded results,
  rules, Storage, logs, settings, and Cleaner views with responsive layouts.
- Added shared programme details, recording and history states, rule and
  reservation associations, and context-sensitive actions.
- Uses Socket.IO 4 notifications with connection monitoring and recovery status.
- Integrated the existing guarded service controls into the Next WUI. They remain
  limited to the Chinachu Operator and WUI and do not operate on Mirakurun or
  unrelated PM2 applications.

## Recording, Reservations, and Match History

- Added match v2 with the canonical `channel.id|start|seconds` key and compact
  programme, reservation, recording, and deletion summaries.
- Added `recorded-missing` reconciliation, including safe recovery when the same
  recording returns to `recorded.json` and Cleaner handling based on inspected
  recording locations.
- Added collision-resistant recorded IDs while retaining programme identity and
  recording-path compatibility.
- Preserved stable `ruleUid` associations and strengthened rule and reservation
  locking, atomic persistence, conflict handling, and action validation.
- Added queued recorded-thumbnail generation and best-effort bitrate statistics
  after completed recordings, and improved Next WUI use of existing
  recorded-duration metadata.
- Added optional immutable monthly recording-result CSV files for finalized
  recorded, missed, skipped, and interrupted outcomes.

## Storage and Cleaner

- Monitors configured recording destinations by filesystem and keeps ordinary
  WUI reads snapshot-based instead of scanning recording disks.
- Added opt-in protection against creating recordings on the system root
  filesystem, alongside existing expected-mount checks.
- Low Storage now supports `stop-new`, `stop`, and `remove`. Recursive removal is
  restricted to eligible TS files on the affected filesystem and revalidates
  symlinks, mount boundaries, active outputs, and file identity before deletion.
- Added Cleaner preview and apply workflows for recording-path repair and
  approved history cleanup, with source revalidation, ledger locking, atomic
  writes, a transaction manifest, and rollback for catchable partial failures.
- Cleaner ledger cleanup does not delete or move recording files. It treats
  ledger history, stored thumbnails, and recording files as separate resources.

## Maintenance

- Added Next WUI configuration persistence, historical log viewing, and runtime
  connection diagnostics.
- Rejects unsupported rule and reservation actions before invoking their CLI paths.
- Moved transient PID and IPC files into a private runtime directory and removed
  obsolete startup and compatibility code.
- Extended `npm run check` to syntax-check first-party Next WUI ES modules while
  excluding vendored and sample code.
- Consolidated duplicate and obsolete permanent tests. The current suite passes
  155 tests with no failures or skips.

## Upgrade Notes

### WUI paths

- The legacy `web/` WUI has been removed. `/` now serves the Next WUI.
- `/next/` remains available and serves the same Next WUI, not a parallel legacy
  or preview application.

### Match v2 conversion

- Operator startup validates `data/match.json` and converts legacy match entries
  to v2 before normal recording operation begins.
- When conversion is required, the original file is preserved as
  `data/match.json.v1-backup`. An existing backup is reused only when it matches
  the current legacy source.
- Conversion, validation, backup, or write failure is fatal and stops Operator
  startup instead of continuing with an uncertain match ledger.
- V2 removes legacy duplicate metadata and snapshots while retaining canonical
  identity, status, dates, recording IDs and paths, and deletion history needed
  by current consumers.

### Runtime directory

- Scheduler PID and local IPC sockets now use `.runtime/` below the Chinachu root
  by default. The directory is created for the runtime user with mode `0700`.
- `CHINACHU_RUNTIME_DIR` can select another location. Its value must be an
  absolute path owned by the runtime user and must permit creation of the required
  PID and Unix-socket paths.

### Configuration defaults

- `recordedStorage.protectRootFilesystem` and each additional destination's
  `storage.protectRootFilesystem` default to `false` for upgrade compatibility.
  Enabling the option makes unverifiable or root-filesystem destinations fail closed.
- `recordingResultCsvEnabled` defaults to `false`; existing history is not exported
  retroactively merely by upgrading.
- Valid `storageLowSpaceAction` values are `stop-new`, `stop`, and `remove`.
  Missing values, the legacy `none` value, and unknown values use the safe `stop`
  behavior without rewriting `config.json`. Existing valid `stop` and `remove`
  settings remain valid after the upgrade.

### Data cleanup and file deletion

- Cleaner removes or repairs approved ledger history and may remove associated
  generated thumbnails, but it does not delete, move, or rename TS recording files.
- Low Storage `remove` and an explicit recorded-file deletion can delete the
  physical recording file and then reconcile the related ledgers.
- `recorded-missing` means that recorded history currently lacks a matching
  `recorded.json` entry. It is not, by itself, proof that no physical file exists.
  With location checking enabled, Cleaner retains the history when the exact file
  is found; disabling location checking skips that rescue and follows the selected
  history-cleanup policy.

### Verification limits

- Automated syntax checks and the 155-test suite have completed successfully.
- Real Multi-HDD and Docker mount-failure scenarios, read-only filesystems, real
  PM2 service-control acceptance, Android / Fire TV / TV-class browsers, and
  long-duration or concurrent playback still require environment-specific testing.

# Chinachu 0.10.7-thorn.29

This release improves reservation reliability, filesystem-aware storage management, and WUI usability while updating runtime dependencies.

## Highlights

- Added atomic reservation persistence and ownership-aware locking to prevent concurrent update conflicts.
- Improved scheduler conflict detection and retry handling for reservation updates.
- Added filesystem-aware storage monitoring with per-filesystem Warning and Low protection.
- Reduced unnecessary HDD access during idle operation and WUI browsing.
- Added persistent storage snapshots, last-checked timestamps, and manual capacity refresh controls.
- Improved Storage WUI layout, status indicators, and mobile responsiveness.
- Updated Mirakurun client to 4.1.5 and Socket.IO to 4.8.4.
- Consolidated permanent regression tests and removed redundant test cases.

# Chinachu 0.10.7-thorn.28

This release adds browser playback for live and recorded MPEG-2 transport
streams, Safari-compatible FFmpeg HLS delivery, operational diagnostics, and
stable reservation-rule navigation.

## Highlights

- Added read-only Health diagnostics and a Status dashboard for Chinachu,
  runtime, PM2, Mirakurun, scheduler, recording, and data-file state.
- Added guarded PM2 service controls for the Chinachu Operator and WUI.
- Added `mpeg2toh264` browser playback for live and recorded MPEG-2 TS content.
- Added FFmpeg fMP4 HLS compatibility playback for Safari while retaining
  `mpeg2toh264` as the standard path on desktop non-Safari browsers.
- Added HTTP byte Range support for recorded files.
- Linked programmes and reservations to their source rules through stable
  `ruleUid` values and improved rule labels in programme views.

## Health / Service Control

- Added a read-only diagnostics API with a short process-local cache and manual
  refresh support in the Status dashboard.
- Reports observable runtime, PM2, Mirakurun, scheduler, recording, ffprobe,
  configuration, rule, and scheduler-state information without treating
  unavailable observations as healthy.
- Added guarded restart controls limited to `chinachu-operator` and
  `chinachu-wui`, with process-identity and active-recording safeguards.
- Service controls do not operate on Mirakurun or unrelated PM2 applications.

## Browser Playback

- Added vendored `mpeg2toh264` playback adapters for live and recorded MPEG-2
  TS streams, including ARIB caption rendering and recorded-file seeking.
- Added recorded-file HEAD and single byte Range handling with 206 and 416
  responses for browser playback.
- Added isolated FFmpeg fMP4 HLS sessions for live and recorded compatibility
  playback, including playlist, initialization segment, media segment, process,
  and cleanup lifecycle management.
- Safari can use FFmpeg HLS compatibility playback. Desktop non-Safari browsers
  keep `mpeg2toh264` as the standard path and do not normally offer FFmpeg HLS.
- Android, Fire TV, and TV-class browsers are not excluded solely because their
  platform is Linux-based.
- The completed MP4, faststart, and Range delivery path remains available as a
  compatibility and verification fallback rather than the primary initial
  playback path.

## Reservation Rules / WUI

- Programme and reservation views now resolve source rules by stable `ruleUid`
  instead of using a mutable rule-array index as identity.
- Added source-rule navigation and editing from programme views.
- Rule labels now show a one-based display number and a concise primary
  condition, while continuing to use `ruleUid` for identity after reordering.

## Maintenance

- Added a maintenance background document describing the thorn branch and its
  modernization context.

## Known Limitations

- Recorded FFmpeg HLS playback currently starts from the beginning and does not
  yet support seeking or restart from an arbitrary position.
- Android, Fire TV, and TV-class browser playback still requires device testing.
- Long recordings and multiple concurrent playback sessions still require
  performance and resource-usage evaluation.

# Chinachu 0.10.7-thorn.27

This release adds stable rule identity and preserves reservation-time rule and
recording destination metadata.

## Highlights

- Added stable `ruleUid` values that remain associated with rules across edits,
  deletion of other rules, and rule index changes, while retaining compatibility
  with legacy `ruleId` and index references.
- Reservations now carry rule identity and recording destination metadata through
  `reserves`, `reserves2`, and match history. Historical values are preserved
  instead of being inferred from current rules or recording destination mappings.
- Updated WUI rule and reservation associations to use stable rule identity,
  preventing legacy index-based reservations from being counted for an unrelated
  current rule. Index fallback remains available for legacy rules without a UID.
- Consolidated permanent tests by behavior and moved temporary rule UID migration
  tests out of the regular suite. The regular suite passed 137 tests across 30
  suites; the temporary migration tests passed 3/3.

# Chinachu 0.10.7-thorn.26

This release improves episode and subtitle parsing in the scheduler.

## Highlights

- Improved episode detection for single, multi-episode, and range notation.
- Improved subtitle extraction from program titles and descriptions.
- Reduced false episode detection from season numbers and similar title text.
- Preserved the original `fullTitle` for compatibility.
- Improved low-storage handling and related notification/history processing.

# Chinachu 0.10.7-thorn.25

This release improves scheduler synchronization with Mirakurun EPG updates
and reduces unnecessary periodic scheduler runs.

## Highlights

- Added scheduler synchronization with settled Mirakurun EPG gathering cycles.
- Added recovery for missed EPG cycle notifications.
- Added scheduler state and lightweight periodic preflight checks.
- Reduced unnecessary full scheduler runs while retaining the periodic path as a fallback.

# Chinachu 0.10.7-thorn.24

This release removes the bundled FFmpeg 4.1.4 dependency and improves preview
stream selection for current system FFmpeg environments.

## Highlights

- Removed the bundled FFmpeg 4.1.4 download and installation path.
- Updated the installer to use system-provided `ffmpeg` and `ffprobe`.
- Fixed preview generation when input stream index 0 is not a video stream.
- Added safer handling for legacy and unknown repository-local FFmpeg binaries.
- Expanded installer verification and regression coverage for FFmpeg handling.

## Preview

- Recording and recorded-program previews now select the first video stream
  with `0:v:0` instead of assuming that input stream index `0:0` is video.
- Fixed preview generation for transport streams where data, audio, or other
  non-video streams appear before the video stream.
- The change is compatible with both the previous bundled FFmpeg 4.1.4 and
  current system FFmpeg versions.
- This fixes a latent stream-selection assumption that became visible while
  validating migration away from the bundled FFmpeg 4.1.4.

## Installer / FFmpeg

- Removed the legacy FFmpeg 4.1.4 static archive download, architecture-specific
  archive selection, extraction, and repository-local installation path.
- Removed creation of the legacy `avconv` and `avprobe` compatibility aliases.
- Existing working system `ffmpeg` and `ffprobe` commands are used without
  modifying system packages.
- On Ubuntu and Linux Mint systems, the installer can offer to install the
  `ffmpeg` package when the required commands are missing.
- System package installation requires explicit user confirmation.
- The installer does not run `apt update`, upgrade, or autoremove operations as
  part of FFmpeg setup.
- Recognized legacy repository-local FFmpeg 4.1.4 binaries are removed only
  after system FFmpeg has been verified and the user explicitly confirms the
  migration.
- Unknown repository-local FFmpeg binaries are left unchanged and cause the
  installer stage to stop safely.
- Legacy cleanup is limited to `ffmpeg`, `ffprobe`, `avconv`, and `avprobe`;
  other files from the old static archive are not modified.

## Verification

- Installer verification now checks the resolved `ffmpeg` and `ffprobe`
  commands.
- Both commands must be executable and successfully return version information.
- Verification reports the resolved command paths and version information.
- Repository-local overrides are detected so they cannot silently shadow the
  intended system FFmpeg environment.

## Testing

- Added regression coverage for preview video-stream selection.
- Added installer coverage for existing system FFmpeg detection.
- Added coverage for package-installation decisions without invoking real APT,
  sudo, or network operations.
- Added coverage for legacy FFmpeg migration and unknown local binary protection.
- Added verification coverage for resolved `ffmpeg` and `ffprobe` commands.

# Chinachu 0.10.7-thorn.23

This release improves WUI performance when handling large match histories.

## Highlights

- Optimized match history loading for large `match.json` files.
- Added lightweight summary, list, and item access for match history.
- Added an in-memory WUI cache for parsed match history data.
- Reduced unnecessary transfer and parsing of the full match history.
- Stabilized asynchronous runtime tests.

## Match History / WUI

- Added summary mode for retrieving match status counts and recent completed entries without transferring the full history.
- Added list mode for loading a reduced representation of completed match history.
- Added item mode for retrieving a single full match record when opening program details.
- Updated the dashboard, recorded history list, and program detail views to use the lighter match APIs where appropriate.
- Added a process-local parsed `match.json` cache in the WUI.
- The cache is automatically reloaded when the source `match.json` changes.
- A previously valid cache is retained if a reload encounters invalid JSON.
- The original full `/api/match.json` response remains available for compatibility.

## Performance / Maintenance

- Large match histories no longer need to be fully transferred and parsed by the browser for routine dashboard, list, and detail operations.
- Approximately 4,000 match-history entries have been verified in the current production environment without issue.
- Around 6,000 entries may be used as a provisional maintenance guideline, but this is not a tested upper limit.
- WUI memory usage still increases as the match history grows because the parsed history is cached in memory.

## Testing

- Reduced timing dependencies in external notification process tests.
- Improved readiness handling for notification worker tests.
- Made temporary operator test cleanup more tolerant of short-lived filesystem races.
- Made recording-state polling tolerant of transient partial JSON reads during test execution.

# Chinachu 0.10.7-thorn.22

This release improves recorded-duration handling and PM2 service persistence.

## Highlights

- Added ffprobe-based recorded duration detection.
- Improved recorded duration display in the WUI.
- Fixed Local PM2 startup configuration so Chinachu can be restored automatically after an OS reboot.

## Installer / PM2

- Added verification and configuration of the Local PM2 systemd startup service.
- Fixed a case where `pm2 save` succeeded but Chinachu was not automatically restored after an OS reboot.
- Preserved the existing PM2 startup service during Chinachu cleanup so unrelated PM2 applications remain unaffected.

## Recording

- Added asynchronous ffprobe duration detection after recording completion.
- Stores measured duration as `recordedDurationSeconds`.
- ffprobe failures and timeouts do not prevent recording finalization.
- Recording completion commands are not delayed by duration probing.
- Improved handling of measured duration for uninterrupted and resumed recordings.

## WUI

- Recorded program details now prefer the measured file duration when available.
- Recorded lists now prefer the measured file duration over the scheduled recording duration.
- Head-cut estimation uses measured duration only for uninterrupted recordings.
- Existing recordings without measured duration retain the previous fallback behavior.
- Waits for private IPv4 availability during startup before starting the Open Server.
- Exits with an error if automatic host detection still fails after the startup wait, allowing PM2 to recover the service.

# Chinachu 0.10.7-thorn.21

This release focuses on compatibility with current Node.js and Mirakurun environments,
service management, WUI modernization, and recording reliability.

## Highlights

- Updated the runtime baseline for Node.js 24.
- Updated Mirakurun compatibility to 4.1.3.
- Improved installer and PM2 service setup for both current-user and legacy root-managed environments.
- Modernized the WUI server and Socket.IO integration.
- Improved recording recovery and shutdown behavior.
- Added a generic external notification command interface.
- Migrated CI from Travis CI to GitHub Actions.

## Installer / PM2

- Added a guided PM2 Service Setup flow.
- Added current-user PM2 operation as the recommended mode.
- Kept the legacy root-managed mode for existing environments.
- Added safer PM2 persistence handling and cleanup.
- Preserved unrelated PM2 applications, including existing Mirakurun processes.
- Added PM2 log rotation setup support.
- Improved runtime privilege handling and supplementary group initialization.

## WUI

- Consolidated WUI access around `wuiOpenServer`, `wuiOpenHost`, and `wuiOpenPort`.
- Updated Socket.IO support for the current 4.x release.
- Added safer automatic private IPv4 selection for the Open Server.
- Removed the built-in Basic authentication, TLS/mTLS, GeoIP/XFF access control,
  and mDNS advertisement paths.
- For remote exposure, authentication and transport security should be provided externally,
  such as through a VPN or reverse proxy.

## Mirakurun

- Updated Mirakurun to 4.1.3.
- Centralized Mirakurun endpoint handling for TCP and Unix socket configurations.
- Fixed DROP WATCH transport selection when using TCP endpoints.
- Preserved support for standard and legacy Unix socket endpoint formats.

## Recording

- Fixed a thorn.20 regression that prevented in-progress rule-based recordings
  from resuming after an operator restart.
- Preserved the recording path across graceful restart recovery.
- Improved handling of aborted preparations, interrupted streams, and recording retries.
- Improved recorded ID collision handling.
- Improved low-storage handling for active recordings and restart-pending recordings.

## Notifications

- Added `notificationCommand` as the preferred external notification interface.
- Notification events are passed as structured UTF-8 JSON through standard input.
- Added timeout and single-flight protection for notification processes.
- `storageLowSpaceCommand` remains available as a compatibility fallback.

## Compatibility / Maintenance

- Updated `dateformat` while preserving legacy recorded filename behavior.
- Consolidated dependency management around the root lockfile.
- Migrated tests to the built-in Node.js test runner.
- Replaced Travis CI with GitHub Actions.
