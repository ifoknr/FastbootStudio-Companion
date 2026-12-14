#!/bin/sh
# Runs fbs against the fake phone from fixture.sh under each shell in $SHELLS
# (default "sh"; CI uses "dash mksh busybox-sh"). Needs jq and coreutils.
# The sh -c snippets get their text through "$1" on purpose.
# shellcheck disable=SC2016
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
SHELLS=${SHELLS:-sh}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
total=0
fails=0

# The log joiner lives in the WebUI. One repeated line must not eat its neighbors, and a
# batch that only still holds the last stored line (logcat -t) must not look like a gap.
node -e '
const fs = require("fs");
const src = fs.readFileSync("'"$ROOT"'/module/webroot/app.js", "utf8");
const start = src.indexOf("function logOverlap(");
if (start < 0) { console.error("logOverlap missing"); process.exit(1); }
let i = src.indexOf("{", start), depth = 0, end = -1;
for (let k = i; k < src.length; k++) {
  if (src[k] === "{") depth++;
  else if (src[k] === "}" && --depth === 0) { end = k + 1; break; }
}
eval(src.slice(start, end));
const eq = (a, b, name) => { if (a !== b) { console.error(name, a, "!=", b); process.exit(1); } };
eq(logOverlap(["A","B","C"], ["C","D"]), 1, "last line only");
eq(logOverlap(["A","B","C"], ["A","B","C","D"]), 3, "full window");
eq(logOverlap(["A","A"], ["A","B","A","C"]), 3, "rightmost copy");
eq(logOverlap(["A","B","C"], ["X"]), -1, "gap");
eq(logOverlap([], ["A"]), 0, "first batch");
eq(logOverlap(["A","B","C"], ["B","C","D"]), 2, "suffix");
' || {
    echo "  FAIL log overlap"
    fails=$((fails + 1))
}
total=$((total + 1))

pass() { total=$((total + 1)); }
fail() {
    total=$((total + 1))
    fails=$((fails + 1))
    echo "  FAIL [$SHN] $*"
}
# expect <description> <command...>
expect() {
    _d=$1
    shift
    if "$@" >/dev/null 2>&1; then pass; else fail "$_d"; fi
}
# jqt <json> <filter>: the filter must give true
# refuses <command...>: the command must fail
refuses() { if "$@" >/dev/null 2>&1; then return 1; else return 0; fi; }
jqt() { printf '%s\n' "$1" | jq -e "$2" >/dev/null 2>&1; }
# jql <json lines> <filter>: slurped into one array
jql() { printf '%s\n' "$1" | jq -s -e "$2" >/dev/null 2>&1; }

fbs() {
    FBS_ROOT=$R FBS_DATA=$WORK/data FBS_RUN=$WORK/run PATH="$HERE/shims:$PATH" $SH "$ROOT/module/bin/fbs" "$@"
}

for SHN in $SHELLS; do
    case $SHN in
        busybox-sh) SH="busybox sh" ;;
        *) SH=$SHN ;;
    esac
    echo "== $SHN"
    R=$WORK/phone
    rm -rf "$WORK/data" "$WORK/run"
    sh "$HERE/fixture.sh" "$R"

    # ---- info
    out=$(fbs info)
    expect "info is JSON" jqt "$out" 'type == "object"'
    expect "model" jqt "$out" '.model == "Demo Phone"'
    expect "KMI from the kernel release" jqt "$out" '.kmi == "5.15-android13"'
    expect "AVB state from bootconfig, not the spoofed prop" jqt "$out" '.boot.vbstate == "orange" and .boot.spoofed == true'
    expect "device state from bootconfig" jqt "$out" '.boot.device_state == "unlocked" and .boot.locked == false'
    expect "unlocked with root: nothing to point out" jqt "$out" '.boot.bootloader_word == "unlocked" and .boot.root_contradicts == false'
    expect "slot, dynamic, treble" jqt "$out" '.slot == "_a" and .dynamic == true and .treble == true and .vndk == "34"'
    expect "MediaTek and KernelSU" jqt "$out" '.soc == "mediatek" and .root == "KernelSU"'
    expect "battery health 4550000/5000000" jqt "$out" '.battery.health == 91 and .battery.cycles == 312 and .battery.temp_dc == 334'
    expect "eMMC wear" jqt "$out" '.storage.type == "emmc" and .storage.life_a == "0x02" and .storage.eol == "0x01"'
    expect "memory" jqt "$out" '.memory.total_kb == 7864320 and .memory.avail_kb == 2725000'
    expect "SELinux" jqt "$out" '.selinux == "Enforcing"'
    expect "channel is reported" jqt "$out" '.channel == "beta" or .channel == "stable"'
    expect "no other root manager's files" jqt "$out" '.root_also == ""'
    # The manager that runs says so itself; the files another one left behind come second.
    out=$(APATCH=true fbs info)
    expect "APATCH in the environment wins over KernelSU's files" jqt "$out" '.root == "APatch" and .root_also == "KernelSU"'
    out=$(KSU=true fbs info)
    expect "KSU in the environment" jqt "$out" '.root == "KernelSU" and .root_also == ""'
    : > "$R/use-magisk"
    mkdir -p "$R/data/adb/magisk"
    out=$(fbs info)
    expect "a running Magisk wins over KernelSU's files, both named" jqt "$out" '.root == "Magisk" and .root_also == "KernelSU"'
    expect "report names both" sh -c 'printf "%s\n" "$1" | grep -q "^Root  *Magisk (files of KernelSU are also there)$"' _ "$(fbs report)"
    rm -f "$R/use-magisk"
    out=$(fbs info)
    expect "files only: both named, the old order" jqt "$out" '.root == "KernelSU" and .root_also == "Magisk"'
    rmdir "$R/data/adb/magisk"

    # ---- report
    out=$(fbs report)
    expect "report names the KMI" sh -c 'printf "%s" "$1" | grep -q "^KMI  *5.15-android13$"' _ "$out"
    expect "report counts partitions" sh -c 'printf "%s" "$1" | grep -q "^Partitions  *24$"' _ "$out"

    # ---- parts
    out=$(fbs parts)
    expect "parts is JSON" jqt "$out" '.parts | type == "array"'
    expect "by-name dir found under platform/" jqt "$out" '.dir == "/dev/block/platform/bootdevice/by-name"'
    expect "22 by-name + raw preloader" jqt "$out" '.parts | length == 24'
    expect "whole disks under by-name are not partitions" jqt "$out" \
        '[.parts[] | select(.name == "mmcblk0" or .name == "mmcblk0boot0" or .dev == "mmcblk0")] | length == 0'
    expect "an unnamed partition is listed as unsure" jqt "$out" \
        '([.parts[] | select(.name == "mmcblk0p23")][0] | .sure == false and .cat == "other") and ([.parts[] | select(.sure == false)] | length == 1)'
    expect "names that would break the lists are left out" jqt "$out" '[.parts[] | select(.name | test("[ \"]"))] | length == 0'
    expect "raw preloader is critical" jqt "$out" '.parts[] | select(.name == "preloader_raw") | .dev == "mmcblk0boot0" and .cat == "critical"'
    # The eMMC boot area is a preloader only on MediaTek.
    cp "$R/props" "$R/props.keep"
    sed -e 's/^ro.soc.manufacturer=.*/ro.soc.manufacturer=QTI/' -e 's/^ro.board.platform=.*/ro.board.platform=kona/' "$R/props.keep" > "$R/props"
    out2=$(fbs parts)
    expect "no raw preloader on Qualcomm" jqt "$out2" '([.parts[] | select(.name == "preloader_raw")] | length == 0) and (.parts | length == 23)'
    mv "$R/props.keep" "$R/props"
    # Samsung names, in either case, are critical too.
    # shellcheck disable=SC2086
    expect "Samsung identity partitions are critical" $SH -c '. "$1/module/lib/common.sh"; for n in sec_efs EFS cpefs steady param up_param SBOOT persistbak; do category "$n"; [ "$CAT" = critical ] || exit 1; done; category USERDATA; [ "$CAT" = never ]' _ "$ROOT"
    expect "super keeps its 9 GiB in sectors" jqt "$out" '.parts[] | select(.name == "super") | .sectors == 18874368 and .cat == "super"'
    expect "userdata is never" jqt "$out" '.parts[] | select(.name == "userdata") | .cat == "never"'
    expect "nvram is critical, boot_a is boot, misc is other" jqt "$out" \
        '([.parts[] | select(.name == "nvram")][0].cat == "critical") and ([.parts[] | select(.name == "boot_a")][0].cat == "boot") and ([.parts[] | select(.name == "misc")][0].cat == "other")'

    # ---- super
    out=$(fbs super)
    expect "super falls back to device-mapper" jqt "$out" '.source == "mapper" and .super_sectors == 18874368'
    expect "mapper skips control, userdata and snapshot pieces" jqt "$out" '[.parts[].name] == ["odm_a","product_a","system_a","system_ext_a","vendor_a"]'
    : > "$R/use-lpdump"
    out=$(fbs super)
    expect "super from lpdump" jqt "$out" '.source == "lpdump" and .lp.block_devices[0].size == "9663676416"'
    rm -f "$R/use-lpdump"

    # ---- cpu
    out=$(fbs cpu)
    expect "cpu: 8 cores" jqt "$out" '.cores | length == 8'
    expect "cpu: clocks" jqt "$out" '.cores[7].cur == 1500000 and .cores[7].max == 2200000'
    expect "cpu: hottest cpu/soc zone" jqt "$out" '.cpu_temp == 47900'
    expect "cpu: swap in use" jqt "$out" '.swap_used_kb == 1258292'

    # ---- logs
    out=$(fbs log kernel 2)
    expect "kernel log tail" test "$(printf '%s\n' "$out" | wc -l)" -eq 2
    rm -f "$R/logcat.args"
    fbs log app '10-09 21:14:02.400' > /dev/null
    expect "logcat since a time" grep -qx -- '-d|-v|threadtime|-t|10-09 21:14:02.400|' "$R/logcat.args"
    rm -f "$R/logcat.args"
    fbs log app '$(reboot)' > /dev/null
    expect "logcat refuses odd input" grep -qx -- '-d|-v|threadtime|-t|300|' "$R/logcat.args"
    expect "log needs a source" refuses fbs log nothing

    # ---- last boot
    out=$(fbs last)
    expect "last: reason header" sh -c 'printf "%s\n" "$1" | grep -qx "#reason=reboot,userrequested"' _ "$out"
    expect "last: console-ramoops" sh -c 'printf "%s\n" "$1" | grep -qx "#source=/sys/fs/pstore/console-ramoops-0"' _ "$out"
    printf 'Kernel panic - not syncing: Fatal exception\n' > "$R/sys/fs/pstore/dmesg-ramoops-0"
    out=$(fbs last)
    expect "last: a panic dump goes first" sh -c 'printf "%s\n" "$1" | grep -qx "#source=/sys/fs/pstore/dmesg-ramoops-0"' _ "$out"
    rm -f "$R/sys/fs/pstore/dmesg-ramoops-0"

    # ---- backup: critical
    # A backup cut off earlier: hidden from fbs backups and the Phone page, removed by the next one.
    mkdir -p "$WORK/data/Backups/.partial-Demo_Phone_DEMO0123456789_20260101-000000"
    : > "$WORK/data/Backups/.partial-Demo_Phone_DEMO0123456789_20260101-000000/boot_a.img"
    out=$(fbs backups)
    expect "an unfinished backup is not listed" jqt "$out" '.items | length == 0'
    out=$(fbs backup critical)
    expect "backup events are JSON lines" jql "$out" 'length > 2'
    expect "critical plan" jql "$out" '.[0].event == "plan" and .[0].count == 11'
    expect "critical has the identity partitions and raw preloader, not boot" jql "$out" \
        '[.[] | select(.event == "done") | .name] | (index("nvram") != null and index("preloader_raw") != null and index("seccfg") != null and index("boot_a") == null)'
    expect "critical finished clean" jql "$out" '.[-1].event == "finish" and .[-1].saved == 11 and .[-1].failed == 0'
    dir=$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')
    expect "folder named like the Windows app" sh -c 'case "${1##*/}" in Demo_Phone_DEMO0123456789_[0-9]*-[0-9]*) ;; *) exit 1 ;; esac' _ "$dir"
    expect "SHA256SUMS checks with sha256sum -c" sh -c 'cd "$1" && sha256sum -c --quiet SHA256SUMS' _ "$dir"
    expect "images match the partitions" cmp "$dir/nvram.img" "$R/dev/block/mmcblk0p3"
    expect "backup-info header" sh -c 'head -n 1 "$1" | grep -qx "Fastboot Studio backup"' _ "$dir/backup-info.txt"
    expect "backup-info table is tab-separated" sh -c 'grep -q "^nvram	4096	[0-9a-f]\{64\}$" "$1"' _ "$dir/backup-info.txt"
    expect "backup-info mode" grep -q "^mode	companion$" "$dir/backup-info.txt"
    expect "backup-info names the set" grep -q "^set	critical$" "$dir/backup-info.txt"
    expect "written under a hidden name, renamed when done" sh -c '! ls -a "$1" | grep -q "^\.partial-"' _ "$WORK/data/Backups"
    expect "lock released" test ! -e "$WORK/run/job.lock"
    expect "a whole backup names nothing missing" sh -c '! grep -q "^missing" "$1/backup-info.txt" && test ! -e "$1/INCOMPLETE.txt"' _ "$dir"
    expect "backup-info says which partitions were mounted" grep -qx "mounted	lk_a:ro nvdata:rw persist:rw" "$dir/backup-info.txt"
    expect "the job is kept for fbs status" jqt "$(fbs status)" '.running == false and .kind == "backup" and .name == "critical" and .count > 2 and .events[-1].event == "finish"'
    expect "status gives only the events not seen yet" jqt "$(fbs status 3)" '(.events | length) == .count - 3 and .events[0].event != "plan"'

    # ---- backup: boot (current slot only)
    sleep 1
    out=$(fbs backup boot)
    expect "boot set is the current slot" jql "$out" \
        '[.[] | select(.event == "done") | .name] | sort == ["boot_a","dtbo_a","init_boot_a","vbmeta_a"]'

    # ---- backup: full
    sleep 1
    out=$(fbs backup full)
    expect "full skips userdata only" jql "$out" \
        '[.[] | select(.event == "done") | .name] | (index("userdata") == null and index("super") != null and length == 22)'
    expect "full leaves out the unnamed partition and the disks" jql "$out" \
        '[.[] | select(.event == "start") | .name] | (index("mmcblk0p23") == null and index("mmcblk0") == null and index("mmcblk0boot0") == null)'
    expect "a 9 GiB image is checked against its partition's size" jql "$out" \
        '.[] | select(.event == "done" and .name == "super") | .bytes == "9663676416"'
    expect "the backup was synced before it got its name" test -s "$R/sync.log"

    # ---- backup integrity: a short copy or a missing hash is a failure, not an image
    for sh_n in 0 1 2048 8 2097152 4194303 18874368 234881024 2147483647; do
        want=$(awk -v n="$sh_n" 'BEGIN { printf "%.0f", n * 512 }')
        expect "bytes_of $sh_n" test "$($SH -c '. "$1"; bytes_of "$2"; echo "$BYTES"' _ "$ROOT/module/lib/common.sh" "$sh_n")" = "$want"
    done
    expect "pct_of 30000000/30000000" test "$($SH -c '. "$1"; pct_of "$2" "$3"; echo "$PCT"' _ "$ROOT/module/lib/common.sh" 30000000 30000000)" = 100
    expect "pct_of 25000000/50000000" test "$($SH -c '. "$1"; pct_of "$2" "$3"; echo "$PCT"' _ "$ROOT/module/lib/common.sh" 25000000 50000000)" = 50
    expect "pct_of 1/3" test "$($SH -c '. "$1"; pct_of "$2" "$3"; echo "$PCT"' _ "$ROOT/module/lib/common.sh" 1 3)" = 33
    sleep 1
    out=$(FAKE_DD_SHORT=nvram fbs backup critical)
    expect "a short copy fails that partition" jql "$out" \
        '([.[] | select(.event == "fail")] | length == 1 and .[0].name == "nvram" and (.[0].msg | startswith("size: 512 of 4096"))) and .[-1].saved == 10 and .[-1].failed == 1'
    dir2=$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')
    expect "the short image is not kept or listed" sh -c 'test ! -e "$1/nvram.img" && ! grep -q nvram "$1/SHA256SUMS" && ! grep -q "^nvram" "$1/backup-info.txt"' _ "$dir2"
    # A backup that lost a partition says so: in backup-info.txt, in a file next to the
    # images, in its finish line and in fbs backups.
    expect "the finish line names what is missing" jql "$out" '.[-1].missing == ["nvram"]'
    expect "backup-info names what is missing" grep -qx "missing	nvram" "$dir2/backup-info.txt"
    expect "INCOMPLETE.txt names it too" sh -c 'grep -q "incomplete" "$1/INCOMPLETE.txt" && grep -qx "  nvram" "$1/INCOMPLETE.txt"' _ "$dir2"
    expect "fbs backups reports it" jqt "$(fbs backups)" '[.items[] | select(.name == "'"${dir2##*/}"'")][0].missing == ["nvram"]'
    expect "and a whole backup has nothing missing" jqt "$(fbs backups)" '[.items[] | select(.name == "'"${dir##*/}"'")][0].missing == []'
    rm -rf "$dir2"
    # The image is checked against the bytes that were read, not only against itself.
    sleep 1
    out=$(FAKE_TEE_FLIP=nvram fbs backup critical)
    expect "an image that differs from what was read fails" jql "$out" \
        '([.[] | select(.event == "fail")] | length == 1 and .[0].name == "nvram" and (.[0].msg | startswith("hash:"))) and .[-1].missing == ["nvram"]'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    sleep 1
    out=$(FAKE_SHA_EMPTY=seccfg.img fbs backup critical)
    expect "no hash, no image" jql "$out" \
        '([.[] | select(.event == "fail")] | length == 1 and .[0].name == "seccfg") and .[-1].saved == 10'
    dir2=$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')
    expect "no empty line in SHA256SUMS" sh -c 'test ! -e "$1/seccfg.img" && test "$(grep -c "^[0-9a-f]\{64\}  " "$1/SHA256SUMS")" -eq 10 && test "$(wc -l < "$1/SHA256SUMS")" -eq 10' _ "$dir2"
    rm -rf "$dir2"
    # A name from the lists that points at a whole device (MediaTek's preloader on UFS does)
    # is still copied; only an unknown one is kept out.
    head -c 4096 /dev/urandom > "$R/dev/block/mmcblk0boot1"
    mkdir -p "$R/sys/class/block/mmcblk0boot1"
    echo 8 > "$R/sys/class/block/mmcblk0boot1/size"
    ln -s ../../../mmcblk0boot1 "$R/dev/block/platform/bootdevice/by-name/tee1"
    out=$(fbs parts)
    expect "a known name on a whole device is unsure but critical" jqt "$out" '.parts[] | select(.name == "tee1") | .sure == false and .cat == "critical"'
    sleep 1
    out=$(fbs backup critical)
    expect "and is in the critical set" jql "$out" '.[0].count == 12 and ([.[] | select(.event == "done") | .name] | index("tee1") != null)'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    rm -f "$R/dev/block/platform/bootdevice/by-name/tee1" "$R/dev/block/mmcblk0boot1"
    rm -rf "$R/sys/class/block/mmcblk0boot1"
    expect "nothing unfinished is left" sh -c '! ls -a "$1" | grep -q "^\.partial-"' _ "$WORK/data/Backups"

    # ---- backup refusals
    out=$(FAKE_DF_AVAIL=1000 fbs backup critical)
    expect "not enough space" jqt "$out" '.event == "error" and .msg == "space"'
    out=$(FAKE_DF_NONE=1 fbs backup custom nvram)
    expect "free space unknown: said, and the backup goes ahead" jql "$out" \
        '([.[] | select(.event == "warn")][0].msg == "space-unknown") and .[-1].saved == 1'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    # A lock left by a job that is gone, or by a process that is not fbs, or from an earlier
    # boot is taken over; a running fbs keeps its lock.
    mkdir -p "$WORK/run"
    sh -c : &
    dead=$!
    wait $dead
    ln -sf "$dead:" "$WORK/run/job.lock"
    sleep 1
    out=$(fbs backup custom nvram)
    expect "a dead job's lock is taken over" jql "$out" '.[-1].event == "finish" and .[-1].saved == 1'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    sleep 300 &
    busy=$!
    ln -sf "$busy:" "$WORK/run/job.lock"
    sleep 1
    out=$(fbs backup custom nvram)
    kill $busy
    expect "a pid that is not fbs does not hold the lock" jql "$out" '.[-1].event == "finish"'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    # shellcheck disable=SC2086
    FAKE_DD_SLOW=super FAKE_DD_SECONDS=30 FBS_ROOT=$R FBS_DATA=$WORK/data FBS_RUN=$WORK/run PATH="$HERE/shims:$PATH" \
        $SH "$ROOT/module/bin/fbs" backup custom super > /dev/null &
    job=$!
    sleep 2
    out=$(fbs backup critical)
    expect "one backup at a time" jqt "$out" '.msg == "busy"'
    out=$(fbs archive "${dir##*/}")
    expect "and no archive meanwhile" jqt "$out" '.msg == "busy"'
    expect "status shows the running job" jqt "$(fbs status)" '.running == true and .kind == "backup" and .name == "custom super" and .events[0].event == "plan" and (.progress.name == "super")'
    # What jobs that are gone left behind is cleared by fbs backups, but not what a running
    # one is writing.
    : > "$WORK/data/Backups/.partial-old.tar"
    fbs backups > /dev/null
    expect "nothing is cleared while a job runs" sh -c 'test -e "$1/.partial-old.tar" && ls -a "$1" | grep -q "^\.partial-Demo"' _ "$WORK/data/Backups"
    ln -s "$(readlink "$WORK/run/job.lock" | cut -d: -f1):another-boot" "$WORK/run/other.lock"
    out=$(fbs cancel)
    wait $job 2>/dev/null
    expect "cancel stops it" jqt "$out" '.ok == true and .kind == "backup"'
    expect "a cancelled job says so" jqt "$(fbs status)" '.running == false and .events[-1].msg == "cancelled"'
    expect "a cancelled backup leaves no folder, no lock and no dd" sh -c '! ls -a "$1" | grep -q "^\.partial-Demo" && test ! -e "$2/job.lock" && ! kill -0 "$(cat "$3")" 2>/dev/null' _ "$WORK/data/Backups" "$WORK/run" "$R/dd.pid"
    expect "nothing to cancel now" jqt "$(fbs cancel)" '.ok == false and .msg == "none"'
    fbs backups > /dev/null
    expect "fbs backups clears what a finished job left" sh -c '! ls -a "$1" | grep -q "^\.partial-"' _ "$WORK/data/Backups"
    # A lock from before a restart is stale even if its pid is an fbs now.
    mkdir -p "$R/proc/sys/kernel/random"
    echo boot-two > "$R/proc/sys/kernel/random/boot_id"
    mv "$WORK/run/other.lock" "$WORK/run/job.lock"
    sleep 1
    out=$(fbs backup custom nvram)
    expect "a lock from another boot is taken over" jql "$out" '.[-1].event == "finish"'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    rm -f "$R/proc/sys/kernel/random/boot_id"
    # A job killed outright (no clean-up) may leave its copy writing: the next job stops it.
    mkdir -p "$WORK/data/Backups/.partial-orphan"
    tail -f /dev/null "$WORK/data/Backups/.partial-orphan/x.img" > /dev/null 2>&1 &
    orphan=$!
    ln -sf "999999:" "$WORK/run/job.lock"
    sleep 1
    out=$(fbs backup custom nvram)
    sleep 1
    expect "a copy left running by a killed job is stopped" sh -c '! kill -0 "$1" 2>/dev/null' _ "$orphan"
    expect "and its folder removed" test ! -e "$WORK/data/Backups/.partial-orphan"
    kill $orphan 2>/dev/null
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    out=$(fbs backup everything)
    expect "unknown set" jqt "$out" '.event == "error"'

    # ---- backups and verify
    out=$(fbs backups)
    expect "three backups listed" jqt "$out" '.items | length == 3'
    expect "free space is reported with the list" jqt "$out" '.free_kb == 100000000'
    expect "newest first" jqt "$out" '.items[0].files == 22 and .items[2].files == 11'
    name=${dir##*/}
    out=$(fbs verify "$name")
    expect "verify passes" jql "$out" '.[-1] == {"event":"finish","ok":11,"bad":0}'
    printf 'x' >> "$dir/nvram.img"
    out=$(fbs verify "$name")
    expect "verify catches a changed image" jql "$out" \
        '(.[] | select(.event == "file" and .name == "nvram.img") | .state == "bad") and .[-1].bad == 1'
    expect "verify says how much there is before it starts" jql "$out" \
        '.[0].event == "plan" and .[0].count == 11 and (.[0].kb | type == "number") and ([.[] | select(.event == "start")] | length == 11)'
    # A list as Windows writes it (CR LF, no last newline) still checks; an empty one does not pass.
    cp "$dir/SHA256SUMS" "$WORK/sums.keep"
    head -c -1 "$dir/nvram.img" > "$WORK/nvram.tmp" && cat "$WORK/nvram.tmp" > "$dir/nvram.img"
    sed 's/$/\r/' "$WORK/sums.keep" | head -c -1 > "$dir/SHA256SUMS"
    out=$(fbs verify "$name")
    expect "verify reads CR LF lines and a last line without a newline" jql "$out" '.[-1] == {"event":"finish","ok":11,"bad":0}'
    : > "$dir/SHA256SUMS"
    out=$(fbs verify "$name")
    expect "an empty list is not a pass" jqt "$out" '.event == "error" and .msg == "empty-sums"'
    # Hashes in capitals still match; a name that is not a plain file in the folder is not opened.
    awk '{ print toupper(substr($0, 1, 64)) substr($0, 65) }' "$WORK/sums.keep" > "$dir/SHA256SUMS"
    out=$(fbs verify "$name")
    expect "verify takes hashes in capitals" jql "$out" '.[-1] == {"event":"finish","ok":11,"bad":0}'
    h=$(head -n 1 "$WORK/sums.keep" | cut -c 1-64)
    { cat "$WORK/sums.keep"; printf '%s  ../%s\n%s  -x.img\n%s  sub/x.img\n' "$h" "$name" "$h" "$h"; } > "$dir/SHA256SUMS"
    out=$(fbs verify "$name")
    expect "verify refuses names outside the folder" jql "$out" \
        '([.[] | select(.event == "file" and .state == "bad-name")] | length == 3) and .[-1] == {"event":"finish","ok":11,"bad":3}'
    cp "$WORK/sums.keep" "$dir/SHA256SUMS"
    out=$(fbs verify ../etc)
    expect "verify stays inside Backups" jqt "$out" '.event == "error"'
    out=$(fbs verify ".partial-$name")
    expect "verify skips unfinished backups" jqt "$out" '.event == "error"'

    # ---- delete
    out=$(fbs delete ../etc)
    expect "delete stays inside Backups" jqt "$out" '.ok == false'
    expect "delete leaves other folders alone" test -d "$WORK/data/Backups"
    out=$(fbs delete ".partial-x")
    expect "delete refuses hidden folders" jqt "$out" '.ok == false'
    out=$(fbs delete "no-such-backup")
    expect "delete reports a missing backup" jqt "$out" '.ok == false and .msg == "missing"'
    out=$(fbs delete "$name")
    expect "delete removes the backup" jqt "$out" '.ok == true'
    expect "deleted folder is gone" test ! -e "$dir"
    out=$(fbs backups)
    expect "two backups left" jqt "$out" '.items | length == 2'
    # A backup the user renamed: spaces, and no date after the last underscore.
    mkdir -p "$WORK/data/Backups/before flash_old phone"
    out=$(fbs backups)
    expect "a renamed backup keeps its name" jqt "$out" '.items | length == 3 and ([.[].name] | index("before flash_old phone") != null)'
    out=$(fbs delete "before flash_old phone")
    expect "a renamed backup can be deleted" jqt "$out" '.ok == true'

    # ---- backup: a set picked by hand
    sleep 1
    out=$(fbs backup custom nvram boot_a nvram)
    expect "custom copies the partitions named, each once" jql "$out" \
        '.[0].count == 2 and ([.[] | select(.event == "done") | .name] | sort == ["boot_a","nvram"]) and .[-1].saved == 2'
    cdir=$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')
    cname=${cdir##*/}
    expect "custom is named in backup-info" grep -q "^set	custom$" "$cdir/backup-info.txt"
    expect "custom images match the partitions" cmp "$cdir/boot_a.img" "$R/dev/block/mmcblk0p10"
    out=$(fbs backup custom nvram userdata)
    expect "userdata cannot be picked" jqt "$out" '.event == "error" and .msg == "bad-name" and .name == "userdata"'
    out=$(fbs backup custom mmcblk0p23)
    expect "a link that may be a whole disk cannot be picked" jqt "$out" '.msg == "bad-name" and .name == "mmcblk0p23"'
    out=$(fbs backup custom nvram nosuch)
    expect "an unknown name stops the whole pick" jqt "$out" '.msg == "bad-name" and .name == "nosuch"'
    rm -f "$R/reboot.log"
    out=$(fbs backup custom 'nvram;reboot' '$(reboot)')
    expect "a name is never run as a command" sh -c 'printf "%s\n" "$1" | jq -e ".msg == \"bad-name\"" >/dev/null && test ! -e "$2"' _ "$out" "$R/reboot.log"
    out=$(fbs backup custom '../../etc')
    expect "nor used as a path" jqt "$out" '.msg == "bad-name"'
    out=$(fbs backup custom)
    expect "custom needs a name" jqt "$out" '.event == "error"'
    out=$(fbs backups)
    expect "a refused pick leaves no folder" jqt "$out" '.items | length == 3'
    expect "lock released after a refusal" test ! -e "$WORK/run/job.lock"

    # ---- backup: progress while a big partition copies, and a job that is cut off
    sleep 1
    out=$(FAKE_DD_SLOW=super FAKE_DD_SECONDS=3 fbs backup custom super)
    expect "progress while a big partition copies" jql "$out" \
        '[.[] | select(.event == "progress")] | length >= 1 and length <= 6 and all(.name == "super" and .of == "9663676416" and (.bytes | test("^[0-9]+$")))'
    expect "progress shows a part, then the whole" jql "$out" \
        '[.[] | select(.event == "progress") | .bytes] | index("4831838208") != null'
    expect "the hash step is announced after the copy" jql "$out" \
        '([.[].event] | index("hash")) > ([.[].event] | index("progress")) and .[-1].saved == 1'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    sleep 1
    out=$(fbs backup custom nvram)
    expect "a small partition reports no progress" jql "$out" '[.[] | select(.event == "progress")] | length == 0'
    rm -rf "$WORK/data/Backups/$(printf '%s\n' "$out" | jq -r 'select(.event == "finish") | .folder')"
    rm -f "$R/dd.pid"
    # shellcheck disable=SC2086
    FAKE_DD_SLOW=super FAKE_DD_SECONDS=30 FBS_ROOT=$R FBS_DATA=$WORK/data FBS_RUN=$WORK/run PATH="$HERE/shims:$PATH" \
        $SH "$ROOT/module/bin/fbs" backup custom super > "$WORK/cancel.out" &
    job=$!
    sleep 2
    kill $job
    wait $job 2>/dev/null
    expect "the cut-off job had started copying" test -s "$R/dd.pid"
    expect "a cut-off backup leaves no folder behind" sh -c '! ls -a "$1" | grep -q "^\.partial-"' _ "$WORK/data/Backups"
    expect "a cut-off backup releases the lock" test ! -e "$WORK/run/job.lock"
    expect "and no dd is left running" sh -c '! kill -0 "$(cat "$1")" 2>/dev/null' _ "$R/dd.pid"
    # The WebUI goes away while a backup runs: its next line has no reader. fbs must not die
    # there (no clean-up, dd left copying): the backup goes on to its end.
    rm -f "$R/dd.pid"
    sleep 1
    # shellcheck disable=SC2086
    ( FAKE_DD_SLOW=super FAKE_DD_SECONDS=3 FBS_ROOT=$R FBS_DATA=$WORK/data FBS_RUN=$WORK/run PATH="$HERE/shims:$PATH" \
        $SH "$ROOT/module/bin/fbs" backup custom super; echo "rc=$?" > "$WORK/gone.rc" ) | head -n 1 > /dev/null
    n=0
    while [ ! -e "$WORK/gone.rc" ] && [ $n -lt 30 ]; do sleep 1; n=$((n + 1)); done
    expect "a backup whose reader went away still finishes" sh -c 'grep -qx "rc=0" "$1"' _ "$WORK/gone.rc"
    expect "and is listed whole, with the lock given back" jqt "$(fbs status)" '.running == false and .events[-1].event == "finish" and .events[-1].saved == 1'
    expect "no dd left behind" sh -c '! kill -0 "$(cat "$1")" 2>/dev/null && test ! -e "$2/job.lock"' _ "$R/dd.pid" "$WORK/run"
    rm -rf "$WORK/data/Backups/$(fbs status | jq -r '.events[-1].folder')"
    rm -f "$WORK/gone.rc"
    out=$(fbs backups)
    expect "still three backups" jqt "$out" '.items | length == 3'

    # ---- archive: one .tar of a backup
    out=$(fbs archive "$cname")
    expect "archive: a plan, then the file" jql "$out" \
        '.[0].event == "plan" and .[0].count == 4 and .[-1].event == "finish" and .[-1].files == 4 and (.[-1].file | endswith(".tar"))'
    expect "archive holds the images, the sums and the info" sh -c 'test "$(tar -tf "$1" | grep -c "nvram.img$\|boot_a.img$\|SHA256SUMS$\|backup-info.txt$")" -eq 4' _ "$cdir.tar"
    expect "an unpacked archive checks" sh -c 'mkdir -p "$2" && tar -xf "$1" -C "$2" && cd "$2"/*/ && sha256sum -c --quiet SHA256SUMS' _ "$cdir.tar" "$WORK/un"
    rm -rf "$WORK/un"
    out=$(fbs backups)
    expect "the archive is noted on its backup, not listed as one" jqt "$out" \
        '(.items | length == 3) and ([.items[] | select(.tar == true)] | length == 1 and .[0].name == "'"$cname"'")'
    rm -f "$cdir.tar"
    out=$(FAKE_DF_AVAIL=1000 fbs archive "$cname")
    expect "archive checks the space first" jqt "$out" '.event == "error" and .msg == "space"'
    out=$(FAKE_TAR_SHORT=1 fbs archive "$cname")
    expect "an archive with members missing is refused" jql "$out" '.[-1].event == "error" and .[-1].msg == "count" and .[-1].got == 1 and .[-1].want == 4'
    expect "and removed" sh -c 'test ! -e "$1.tar" && ! ls -a "$2" | grep -q "partial"' _ "$cdir" "$WORK/data/Backups"
    out=$(fbs archive ../etc)
    expect "archive stays inside Backups" jqt "$out" '.event == "error"'
    out=$(fbs archive no-such-backup)
    expect "archive reports a missing backup" jqt "$out" '.msg == "missing"'

    # ---- share: only through an address a receiving app can read
    fbs archive "$cname" > /dev/null
    rm -f "$R/am.log" "$R/content.log" "$R/use-content"
    out=$(fbs share "$cdir.tar")
    expect "no content address: not shared, and the path is given" jqt "$out" '.ok == false and .msg == "no-uri" and (.file | endswith(".tar"))'
    expect "and the share sheet was not asked for" test ! -e "$R/am.log"
    : > "$R/use-content"
    out=$(fbs share "$cdir.tar")
    expect "share hands over the content address" jqt "$out" '.ok == true and .uri == "content://media/external/file/4711"'
    expect "with read permission and the type" grep -qx -- '-a android.intent.action.SEND -t application/x-tar --eu android.intent.extra.STREAM content://media/external/file/4711 --grant-read-uri-permission' "$R/am.log"
    expect "MediaStore was asked about that file" grep -q "_data='$cdir.tar'" "$R/content.log"
    out=$(fbs share /etc/passwd)
    expect "share takes only files under the data folder" jqt "$out" '.ok == false'
    out=$(fbs share "$WORK/data/Backups/../../phone/props")
    expect "share refuses a path that climbs out" jqt "$out" '.ok == false and .msg == "bad-path"'
    out=$(fbs share "$WORK/data/Backups/none.tar")
    expect "share reports a missing file" jqt "$out" '.msg == "missing"'
    expect "one share in all" test "$(wc -l < "$R/am.log")" -eq 1
    rm -f "$R/use-content"
    # An archive cut off before it finished leaves a hidden .tar: deleting the backup takes it too.
    : > "$WORK/data/Backups/.partial-$cname.tar"
    out=$(fbs delete "$cname")
    expect "deleting a backup removes its archive too" sh -c 'test ! -e "$1" && test ! -e "$1.tar" && test ! -e "${1%/*}/.partial-${1##*/}.tar"' _ "$cdir"
    out=$(fbs backups)
    expect "two backups again" jqt "$out" '.items | length == 2'

    # ---- reboot
    rm -f "$R/reboot.log"
    fbs reboot bootloader > /dev/null
    expect "reboot bootloader" grep -qx bootloader "$R/reboot.log"
    out=$(fbs reboot edl)
    expect "EDL refused on MediaTek" jqt "$out" '.ok == false and .msg == "edl-qualcomm-only"'
    expect "unknown reboot target" refuses fbs reboot sideways
    expect "only one reboot ran" test "$(wc -l < "$R/reboot.log")" -eq 1

    # ---- modules and their conflicts
    # A fresh install has no run dir yet. The scan has to create it, not fail the redirect.
    rm -rf "$WORK/run"
    out=$(fbs modules)
    expect "modules is JSON" jqt "$out" '.modules | length == 10'
    expect "an odd folder name is listed whole and not scanned" jqt "$out" '.modules[] | select(.id == "odd \"id") | .files == 0'
    nconf=5
    if [ -e "$R/has-whiteout" ]; then
        nconf=6
        expect "a whiteout against the files other modules put there" jqt "$out" \
            '[.conflicts[] | select(.kind == "remove")] | length == 1 and .[0].path == "/system/etc/hosts" and .[0].by == "debloat" and .[0].modules == ["hosts_a","hosts_b"]'
    fi
    expect "a disabled module is listed but not scanned" jqt "$out" '.modules[] | select(.id == "off") | .enabled == false and .files == 0'
    expect "skip_mount: no files, props still count" jqt "$out" '.modules[] | select(.id == "nomount") | .mount == false and .files == 0 and .props == 1'
    expect "WebUI, Action and boot scripts" jqt "$out" '.modules[] | select(.id == "ui") | .webui and .action and .scripts == ["service.sh"]'
    expect "names are escaped" jqt "$out" '.modules[] | select(.id == "hosts_b") | .name == "Hosts \"B\""'
    expect "same file, and vendor/ is system/vendor/" jqt "$out" \
        '[.conflicts[] | select(.kind == "file" and .modules == ["hosts_a","hosts_b"])][0] | .count == 2 and (.paths | index("/system/etc/hosts") != null) and (.paths | index("/system/vendor/lib/libdemo.so") != null)'
    expect "shared files are grouped per module pair" jqt "$out" \
        '[.conflicts[] | select(.kind == "file" and .modules == ["fonts_1","fonts_2"])][0] | .count == 20 and (.paths | length) == 12'
    expect "a replaced folder hides another module's files" jqt "$out" \
        '[.conflicts[] | select(.kind == "replace")] | length == 1 and .[0].path == "/system/app/Foo" and .[0].by == "debloat" and .[0].modules == ["addon"]'
    expect "same property, different values" jqt "$out" \
        '[.conflicts[] | select(.kind == "prop" and .key == "ro.demo.x")] | length == 1 and (.[0].values | length) == 3'
    expect "spaces around a property's name do not hide it" jqt "$out" \
        '[.conflicts[] | select(.kind == "prop" and .key == "ro.trim.me")] | length == 1 and ([.[0].values[].value] | sort == ["1","2"])'
    expect "disabled and unmounted modules are not file conflicts" jqt "$out" \
        '[.conflicts[] | select(.kind == "file") | .modules[]] | (index("off") == null and index("nomount") == null)'
    expect "four conflicts in all" jqt "$out" ".conflicts | length == $nconf"
    expect "the system/vendor link KernelSU leaves is not a shared file" jqt "$out" \
        '([.conflicts[] | select(.kind == "file") | .paths[]] | index("/system/vendor") == null) and ([.modules[] | select(.id == "addon")][0].files == 2)'
    expect "module.prop without a last newline" jqt "$out" '.modules[] | select(.id == "ui") | .author == "tester"'
    expect "scan files cleaned up" test ! -d "$WORK/run/scan"
    expect "the per-process scan folder too" sh -c '! ls "$1" | grep -q "^scan"' _ "$WORK/run"
    # A scan that was killed left its folder: the next one removes it, and two at once do not mix.
    sh -c : &
    dead=$!
    wait $dead
    mkdir -p "$WORK/run/scan.$dead" "$WORK/run/scan"
    fbs modules > "$WORK/m1.json" &
    m1=$!
    out=$(fbs modules)
    wait $m1
    expect "two scans at once give the same answer" test "$out" = "$(cat "$WORK/m1.json")"
    expect "a dead scan's folder is removed" sh -c '! ls "$1" | grep -q "^scan"' _ "$WORK/run"
    nmod=$(fbs modules | jq '.modules | length')
    mkdir -p "$R/data/adb/modules/cache_extra"
    printf 'name=Extra\nversion=1\nauthor=t\n' > "$R/data/adb/modules/cache_extra/module.prop"
    expect "modules cache keeps the old count" jqt "$(fbs modules)" ".modules | length == $nmod"
    expect "modules fresh sees the added module" jqt "$(fbs modules fresh)" ".modules | length == $((nmod + 1))"
    rm -rf "$R/data/adb/modules/cache_extra"
    fbs modules fresh >/dev/null
    out=$(fbs report)
    expect "report counts conflicts" sh -c 'printf "%s" "$1" | grep -q "^Conflicts  *$2 between modules$"' _ "$out" "$nconf"

    # ---- facts for the Windows app
    out=$(fbs facts)
    expect "facts: kernel first" sh -c 'printf "%s\n" "$1" | head -n 1 | grep -qx "kernel=5.15.148-android13-8-00017-gabc123"' _ "$out"
    expect "facts: companion version and channel" sh -c 'printf "%s\n" "$1" | grep -qx "companion=[0-9.]* \(beta\|stable\)"' _ "$out"
    expect "facts: root, AVB from the bootloader, spoofing" sh -c 'printf "%s\n" "$1" | grep -qx "root=KernelSU" && printf "%s\n" "$1" | grep -qx "avb=orange" && printf "%s\n" "$1" | grep -qx "spoofed=true"' _ "$out"
    expect "facts: conflicts counted" sh -c 'printf "%s\n" "$1" | grep -qx "conflicts=$2"' _ "$out" "$nconf"
    expect "facts: every line is key=value" sh -c '! printf "%s\n" "$1" | grep -qv "^[a-z_]*="' _ "$out"

    # ---- what Fastboot Studio's Phone page reads (PhoneReport.cs): it runs "fbs info", a line
    # "@@" and "fbs modules" through su, finds the info by its leading {"fbs", and reads these keys.
    out=$(fbs info)
    expect "phone page: info starts with fbs" sh -c 'printf "%s" "$1" | head -c 7 | grep -qx "{\"fbs\":"' _ "$out"
    expect "phone page: device keys" jqt "$out" \
        '[.fbs, .channel, .model, .brand, .device, .android, .sdk, .patch, .platform, .soc, .arch, .slot, .kernel, .selinux, .root] | all(type == "string")'
    expect "phone page: dynamic is a boolean" jqt "$out" '.dynamic | type == "boolean"'
    expect "phone page: boot keys" jqt "$out" \
        '(.boot.vbstate | type == "string") and (.boot.device_state | type == "string") and (.boot.locked | type == "boolean") and (.boot.spoofed | type == "boolean")'
    expect "phone page: battery numbers" jqt "$out" '[.battery.level, .battery.health, .battery.cycles] | all(type == "number")'
    expect "phone page: storage keys" jqt "$out" '[.storage.type, .storage.life_a, .storage.life_b, .storage.eol] | all(type == "string")'
    out=$(fbs modules)
    expect "phone page: modules have id and name" jqt "$out" '.modules | all((.id | type == "string") and (.name | type == "string"))'
    expect "phone page: file conflicts" jqt "$out" \
        '[.conflicts[] | select(.kind == "file")] | all((.modules | type == "array") and (.paths | type == "array") and (.count | type == "number"))'
    expect "phone page: replace conflicts" jqt "$out" \
        '[.conflicts[] | select(.kind == "replace")] | all((.path | type == "string") and (.by | type == "string") and (.modules | type == "array"))'
    expect "phone page: prop conflicts" jqt "$out" \
        '[.conflicts[] | select(.kind == "prop")] | all((.key | type == "string") and (.values | all((.module | type == "string") and (.value | type == "string"))))'

    # ---- open
    rm -f "$R/am.log"
    out=$(fbs open https://t.me/IFOKNR1)
    expect "open a link" jqt "$out" '.ok == true'
    expect "open hands it to am" grep -qx -- '-a android.intent.action.VIEW -d https://t.me/IFOKNR1' "$R/am.log"
    out=$(fbs open 'javascript:alert(1)')
    expect "open takes https only" jqt "$out" '.ok == false'
    out=$(fbs open "https://x.example/a'b")
    expect "open refuses quotes" jqt "$out" '.msg == "bad-url"'
    expect "nothing else reached am" test "$(wc -l < "$R/am.log")" -eq 1

    # ---- bundle
    out=$(fbs bundle)
    expect "bundle made" jqt "$out" '.ok == true and .redacted == true and (.file | endswith(".tar.gz"))'
    file=$(printf '%s' "$out" | jq -r .file)
    mkdir -p "$WORK/x" && tar -xzf "$file" -C "$WORK/x"
    expect "bundle has the logs and device info" sh -c 'ls "$1"/*/device.json "$1"/*/logcat.txt "$1"/*/dmesg.txt "$1"/*/props.txt "$1"/*/partitions.json' _ "$WORK/x"
    expect "IMEI masked" sh -c '! grep -rq 356938035643809 "$1"' _ "$WORK/x"
    expect "serial masked" sh -c '! grep -rq DEMO0123456789 "$1"' _ "$WORK/x"
    expect "MAC masked" sh -c '! grep -rq "3c:84:6a:12:9e:01" "$1"' _ "$WORK/x"
    expect "device.json still JSON after masking" sh -c 'jq -e .model "$1"/*/device.json' _ "$WORK/x"
    # Wider patterns: a SIM's 20-digit ICCID, the serial in lower case, MACs with dashes or bare.
    printf 'iccid 89970123456789012345\nsn demo0123456789\nmac 3C-84-6A-12-9E-01\nwlan0 mac=3c846a129e01\nbuild 20260805\n' > "$WORK/red.txt"
    FBS_ROOT=$R PATH="$HERE/shims:$PATH" $SH -c '. "$1/module/lib/common.sh"; . "$1/module/lib/tools.sh"; redact_files "$2"' _ "$ROOT" "$WORK/red.txt"
    expect "long numbers, serial in any case and every MAC form masked" sh -c \
        '! grep -Eqi "8997|demo0123|3c-84|3c846a" "$1" && grep -q "build 20260805" "$1"' _ "$WORK/red.txt"
    rm -rf "$WORK/x"
    sleep 1
    out=$(FAKE_TAR_NOGZ=1 fbs bundle)
    expect "bundle is one file even without gzip" sh -c 'f=$(printf "%s" "$1" | jq -r .file); case $f in *.tar) test -f "$f" && test ! -d "${f%.tar}" ;; *) exit 1 ;; esac' _ "$out"

    # ---- older bootloaders: only verifiedbootstate on the command line, properties set to locked
    mv "$R/proc/bootconfig" "$R/bootconfig.keep"
    cp "$R/proc/cmdline" "$R/cmdline.keep"
    printf 'console=ttyMSM0 androidboot.hardware=qcom androidboot.verifiedbootstate=orange\n' > "$R/proc/cmdline"
    cp "$R/props" "$R/props.keep"
    sed -i 's/^ro.boot.flash.locked=.*/ro.boot.flash.locked=1/' "$R/props"
    out=$(fbs info)
    expect "orange on the command line means unlocked" jqt "$out" '.boot.device_state == "unlocked" and .boot.locked == false'
    expect "properties that say locked count as changed" jqt "$out" '.boot.spoofed == true'
    # no word from the bootloader at all: root still means unlocked
    printf 'console=ttyMSM0\n' > "$R/proc/cmdline"
    out=$(fbs info)
    expect "root means unlocked whatever the properties say" jqt "$out" '.boot.device_state == "unlocked" and .boot.locked == false and .boot.vbstate == "orange"'
    # no root, no word from the bootloader: the properties are all there is
    mv "$R/data/adb/ksud" "$R/ksud.keep"
    out=$(fbs info)
    expect "without root or bootloader words, the properties decide" jqt "$out" '.boot.device_state == "locked" and .boot.locked == true and .boot.spoofed == false'
    mv "$R/ksud.keep" "$R/data/adb/ksud"
    # relocked with the owner's AVB key: the bootloader says locked and yellow, and root is there
    printf 'androidboot.verifiedbootstate = "yellow"\nandroidboot.vbmeta.device_state = "locked"\n' > "$R/proc/bootconfig"
    out=$(fbs info)
    expect "root does not overrule a bootloader that says locked" jqt "$out" '.boot.device_state == "locked" and .boot.locked == true and .boot.vbstate == "yellow" and .root == "KernelSU"'
    expect "locked beside root is pointed out" jqt "$out" '.boot.bootloader_word == "locked" and .boot.root_contradicts == true'
    # locked and green with root do not go together, but the bootloader's word is still kept
    printf 'androidboot.verifiedbootstate = "green"\nandroidboot.vbmeta.device_state = "locked"\n' > "$R/proc/bootconfig"
    out=$(fbs info)
    expect "locked and green with root stays locked, and is pointed out" jqt "$out" \
        '.boot.device_state == "locked" and .boot.locked == true and .boot.vbstate == "green" and .boot.root_contradicts == true'
    expect "report says so" sh -c 'printf "%s\n" "$1" | grep -q "the bootloader reports locked, yet root is present"' _ "$(fbs report)"
    out=$(fbs facts)
    expect "facts: the new keys come after the old ones" sh -c 'printf "%s\n" "$1" | grep -qx "root_contradicts=true" && printf "%s\n" "$1" | grep -qx "bootloader_word=locked" && printf "%s\n" "$1" | grep -qx "device_state=locked" && test "$(printf "%s\n" "$1" | sed -n 13p | cut -d= -f1)" = conflicts' _ "$out"
    rm -f "$R/proc/bootconfig"
    mv "$R/bootconfig.keep" "$R/proc/bootconfig"
    mv "$R/cmdline.keep" "$R/proc/cmdline"
    mv "$R/props.keep" "$R/props"

    # ---- the Action button runs from the module folder
    out=$(FBS_ROOT=$R FBS_RUN=$WORK/run PATH="$HERE/shims:$PATH" $SH "$ROOT/module/action.sh")
    expect "action prints the report" sh -c 'printf "%s\n" "$1" | head -n 1 | grep -q "^Fastboot Studio Companion "' _ "$out"

    # ---- cli
    expect "version" test "$(fbs version)" = "$(sed -n 's/^version=v//p' "$ROOT/module/module.prop")"
    expect "unknown command fails" refuses fbs frobnicate
    expect "runs from its own folder" test "$(cd "$ROOT/module/bin" && $SH fbs version)" = "$(fbs version)"
    out=$(fbs last lots 2>&1)
    expect "last: a count that is not a number falls back" sh -c 'printf "%s\n" "$1" | grep -q "Restarting system" && ! printf "%s\n" "$1" | grep -qi "tail"' _ "$out"
done

echo "$((total - fails)) / $total passed"
[ $fails -eq 0 ]
