<p align="center">
  <img src="docs/banner.png" alt="Fastboot Studio Companion — the root companion for Fastboot Studio" width="100%">
</p>

<p align="center">
  <b>Device check, partitions, live logs, module conflicts and SHA-256 backups — a read-only root module for your phone.</b><br>
  <a href="README.ar.md">العربية</a> · <a href="#install">Install</a> · <a href="#tabs">Tabs</a> · <a href="#windows">With Fastboot Studio</a> · <a href="CHANGELOG.md">What's new</a> · <a href="#help">Help</a>
</p>

<p align="center">
  <img alt="Magisk | KernelSU | APatch" src="https://img.shields.io/badge/root-Magisk%20%7C%20KernelSU%20%7C%20APatch-0E1116?style=flat-square&labelColor=1D222B">
  <img alt="Languages" src="https://img.shields.io/badge/UI-English%20%7C%20%D8%A7%D9%84%D8%B9%D8%B1%D8%A8%D9%8A%D8%A9-0E1116?style=flat-square&labelColor=1D222B">
  <a href="https://github.com/ifoknr/FastbootStudio-Companion/releases"><img alt="Latest release" src="https://img.shields.io/github/v/release/ifoknr/FastbootStudio-Companion?include_prereleases&style=flat-square&labelColor=1D222B&color=2DD4BF&label=release"></a>
  <img alt="Stable" src="https://img.shields.io/badge/status-stable-0E1116?style=flat-square&labelColor=1D222B&color=2DD4BF">
  <img alt="License MIT" src="https://img.shields.io/badge/license-MIT-0E1116?style=flat-square&labelColor=1D222B">
  <a href="https://t.me/BeNeXTBrO"><img alt="Telegram group" src="https://img.shields.io/badge/Telegram-group-0E1116?style=flat-square&labelColor=1D222B&color=229ED9"></a>
</p>

A root module for **Magisk, KernelSU and APatch** that goes with
[Fastboot Studio](https://github.com/ifoknr/FastbootStudio) on Windows. It shows what your phone
really is, watches its logs live, finds where your modules get in each other's way, and backs up
its partitions in the same layout the Windows app uses, all from the phone itself.

**Read-only by design.** Nothing runs at boot (no `service.sh`, no `post-fs-data.sh`), so it
cannot cause a bootloop, and it never writes to a partition. The only writes are backups and
reports under `/sdcard/FastbootStudio`.

> ✅ **Stable since 2.5.1.** Its version numbers go along with Fastboot Studio's.
>
> **New in 2.6:**
> - A new mint and graphite WebUI, and a new icon: Ghosty reading a book.
> - Slide to Confirm before a backup is deleted.
> - Smoother motion, an About page, and a soft button sound (off until you turn it on).
> - Backup progress with speed and time left; every image checked for size and hash.
>
> **New in 2.5.1:**
> - Out of beta: the first stable release.
> - Delete a backup from the phone right in the Backup tab (`fbs delete`).
>
> **New in 2.5:**
> - Works with the **Phone** page in Fastboot Studio 2.5: specs, security, conflicts and backups.
> - A backup gets its name only when it is complete, so the app never copies a half-written one.
>
> **New in 2.4:**
> - A **Modules** tab that finds conflicts between root modules.
> - A layout for tablets and large screens, bigger text, and day and night themes.
> - Links to the Windows app, the Telegram group and the source.
>
> Everything is in the [changelog](CHANGELOG.md).

<p align="center">
  <img src="docs/webui-en.png" alt="Device, Modules, Logs and Backup tabs" width="100%">
</p>

<a id="install"></a>
## Install

Download the zip from [Releases](https://github.com/ifoknr/FastbootStudio-Companion/releases) and
install it from your root manager. Updates arrive in the root manager after that.

- **KernelSU / APatch:** open the module's WebUI from the Modules page.
- **Magisk:** Magisk has no WebUI of its own. Open the module in [MMRL](https://github.com/MMRLApp/MMRL)
  or WebUI X, or press **Action** in Magisk for a text report.

<a id="tabs"></a>
## The tabs, one by one

| Tab | |
|---|---|
| 📱 **Device** | Bootloader and AVB state as the bootloader reported it, even when a hiding module rewrote `ro.boot.verifiedbootstate` · kernel, KMI and security patch · battery health and eMMC/UFS wear · live CPU clocks, temperature and memory · a line when the bootloader says locked while root is present · the root manager that is running, and another one's leftover files · the details as text to copy |
| 🧯 **Black box** | When the last restart was a crash, the previous boot's kernel log (pstore) with the panic lines picked out |
| 🗂️ **Partitions** | Everything under `by-name` with sizes and a safety tag (critical, boot, never), plus a map of what is inside `super`. Whole disks that Android links under `by-name` are left out, and a link that may be one stays out of the backups |
| 🧩 **Modules** | Every installed module, and where they get in each other's way: two modules putting the same system file in place, one replacing a whole folder another adds to, the same property set to different values, or one removing (whiteout) what another puts in place |
| 📜 **Logs** | Live kernel log and logcat with search and filters. Tap an SELinux denial to get a ready `sepolicy.rule` line, or collect all of them at once |
| 💾 **Backup** | Critical (IMEI, calibration, boot chain), boot (current slot) or full (everything but userdata), each with `SHA256SUMS` and `backup-info.txt`. An image counts only when it is as long as its partition, and its SHA-256 is taken as it is read and checked again against the saved file. `backup-info.txt` names the partitions that were mounted during the copy, and a backup that lost a partition says so (in the list, in `backup-info.txt` and in `INCOMPLETE.txt`). Free space is shown before you start; verify any backup on the phone; "How to restore" gives the steps (nothing is restored from the page). Or pick the partitions yourself (Custom); a big image shows how far its copy has come, its speed and the time left; a backup can be packed into one `.tar` and handed to Android's share sheet, or its path copied when the phone will not open it. A running backup or archive can be stopped, and the page picks it up again when it is opened during one |
| 🛠️ **Tools** | Restart to bootloader, fastbootd, recovery or EDL (Qualcomm), a support bundle with IMEI, serial and MAC addresses masked (look it over before you send it), the theme and the language |

Arabic and English, following the phone's language; day and night, following the phone or your choice.
The page carries its own fonts (Noto Kufi Arabic, Roboto and Roboto Mono, under the SIL Open Font
License), so it looks the same on every ROM and like Fastboot Studio on Windows and Android.
On a tablet the tabs move to a side rail and the cards spread out:

<p align="center">
  <img src="docs/webui-tablet.png" alt="The Device tab on a tablet, day theme" width="80%">
</p>

<a id="windows"></a>
## With Fastboot Studio on Windows

When the phone is connected in Android, Fastboot Studio reads the module over adb (through su):

- **v2.4.0 and later, Device page:** `fbs facts`, kept for that phone. That gives the kernel and
  KMI it checks a boot image against before flashing, the root manager (it asks before flashing an
  image rooted with another one), the AVB state and how many module conflicts there are. It still
  shows them once the phone is in the bootloader.
- **v2.5.0 and later, Phone page:** `fbs info` and `fbs modules`. That gives the phone's specs,
  the bootloader's own AVB state, the root manager, storage wear and each module conflict. It also
  lists the backups in `/sdcard/FastbootStudio/Backups`, then copies one to the PC and checks it
  against `SHA256SUMS` in one click (no root needed for that part).

A backup folder looks exactly like one made by Fastboot Studio's Backup page:

```
/sdcard/FastbootStudio/Backups/<model>_<serial>_<yyyyMMdd-HHmmss>/
  nvram.img  nvdata.img  boot_a.img  …
  SHA256SUMS        check with: sha256sum -c SHA256SUMS
  backup-info.txt
```

A backup is written to a hidden `.partial-…` folder and gets its name only when it is done, so the
Phone page never offers one that is still being written. A partition that could not be copied is
listed in `backup-info.txt` (`missing`) and in `INCOMPLETE.txt` in the folder. `tests/run.sh` checks every key the
Phone page reads, so a change here cannot break it unnoticed.

## Command line

Everything the WebUI shows comes from one script, which prints JSON, so it can be used from
`adb shell` too:

```
su -c sh /data/adb/modules/fastboot_studio_companion/bin/fbs info
su -c sh /data/adb/modules/fastboot_studio_companion/bin/fbs help
```

`fbs status` shows the backup or archive that is running (or the last one), and `fbs cancel` stops it.

<a id="help"></a>
## Help and news

- Telegram group: [t.me/BeNeXTBrO](https://t.me/BeNeXTBrO)
- Private message: [t.me/IFOKNR1](https://t.me/IFOKNR1)
- Fastboot Studio for Windows: [latest release](https://github.com/ifoknr/FastbootStudio/releases/latest)
- Bugs and ideas: [Issues](https://github.com/ifoknr/FastbootStudio-Companion/issues). A support
  bundle from the Tools tab helps; it masks the IMEI, serial and MAC addresses.

The same links are in the WebUI, under the backups and in Tools.

## For developers

```
SHELLS="dash mksh busybox-sh" sh tests/run.sh   # fbs against a fake phone
CHROME=google-chrome sh tests/webui-smoke.sh    # the WebUI with the demo bridge
sh tools/build.sh                               # dist/FastbootStudio-Companion-vX.Y.Z.zip
node tools/docs.js                              # the pictures in docs/ (needs Playwright)
```

`module/webroot/index.html` also opens in a normal browser, where `demo.js` stands in for the
root manager with a made-up phone (`?lang=ar`, `?theme=light` and `#log` pick the language, theme and tab).

---

## Credits

- Developed and maintained by **IFOKNR** — Telegram [@IFOKNR1](https://t.me/IFOKNR1) · GitHub [ifoknr](https://github.com/ifoknr)
- Made for [Fastboot Studio](https://github.com/ifoknr/FastbootStudio)

Released under the [MIT License](LICENSE).
