# Backups, in the same layout as the Windows app's Backup page, so either side can check or
# restore them:
#   <DATA>/Backups/<model>_<serial>_<yyyyMMdd-HHmmss>/
#     <partition>.img
#     SHA256SUMS        "hash  name.img", as sha256sum writes it
#     backup-info.txt   tab-separated header and a partition / bytes / sha256 table
#     INCOMPLETE.txt    only when a partition could not be copied: which ones, and why it matters
#
# A backup is written to a hidden .partial-<name> folder and gets its name when it is done, so
# Fastboot Studio's Phone page (which lists and copies these folders over adb) and fbs backups
# never see one that is still being written or was cut off.
#
# Long jobs print one JSON object per line so the WebUI can show progress as it goes.

# ---------------------------------------------------------------- the job lock
#
# One job that writes runs at a time: a backup or an archive. It holds $RUN/job.lock, a
# symbolic link whose target is "<pid>:<boot id>": making a link is atomic, so two jobs cannot
# both take it, and the link carries its owner. A lock is stale when the phone restarted since
# (another boot id), or its pid is gone or is no longer an fbs. A stale lock is taken over.
# (Two jobs that both find the same stale lock at the same instant could both take it; that
# needs two taps in the same millisecond right after a crash.)
#
# While the job runs, $RUN/job holds what it is (kind, name), every event it printed (events)
# and its latest progress line (progress), so fbs status can show it to a WebUI opened later.
# When it ends, that folder becomes $RUN/last-job.

# REPLY becomes this boot's id; empty where the kernel does not say.
boot_id() {
    rd "$R/proc/sys/kernel/random/boot_id"
}

# True when process $1 is alive and runs bin/fbs.
is_fbs() {
    case $1 in '' | *[!0-9]*) return 1 ;; esac
    [ -r "/proc/$1/cmdline" ] || return 1
    _c=$({ tr '\0' ' ' < "/proc/$1/cmdline"; } 2>/dev/null) || return 1
    case $_c in *fbs\ *) return 0 ;; esac
    return 1
}

# True when the lock belongs to a job that is still running; LOCKPID becomes its pid.
job_live() {
    LOCKPID=
    _lk=$(readlink "$RUN/job.lock" 2>/dev/null) || return 1
    [ -n "$_lk" ] || return 1
    boot_id
    case $_lk in
        *:"$REPLY") ;;
        *) [ -z "$REPLY" ] || return 1 ;;
    esac
    is_fbs "${_lk%%:*}" || return 1
    LOCKPID=${_lk%%:*}
}

# A job that was killed outright (no clean-up ran) can leave its copy running: tee or tar still
# writing into a .partial- file under the backups. Those are stopped before the files go.
stop_orphans() {
    for _c in $(grep -l -F "$DATA/Backups/.partial-" /proc/[0-9]*/cmdline 2>/dev/null); do
        _p=${_c#/proc/}
        _p=${_p%/cmdline}
        [ "$_p" = "$$" ] || kill "$_p" 2>/dev/null
    done
}

# Takes the lock; false when a live job holds it.
lock_take() {
    mkdir -p "$RUN" || return 1
    boot_id
    _me=$$:$REPLY
    if ln -s "$_me" "$RUN/job.lock" 2>/dev/null; then return 0; fi
    job_live && return 1
    # Stale: its copy may still run (the job was killed outright), and its lock goes.
    stop_orphans
    rm -f "$RUN/job.lock"
    ln -s "$_me" "$RUN/job.lock" 2>/dev/null
}

# Gives the lock back, if it is still ours.
lock_drop() {
    boot_id
    [ "$(readlink "$RUN/job.lock" 2>/dev/null)" = "$$:$REPLY" ] && rm -f "$RUN/job.lock"
}

# Removes what jobs that are no longer running left behind: .partial- folders and files under
# the backups. Only with the lock held, so none of them is still being written.
clean_partials() {
    for _old in "$DATA"/Backups/.partial-*; do
        if [ -e "$_old" ]; then rm -rf "$_old"; fi
    done
}

# job_start <kind> <name>: takes the lock for a long job, or says busy. From here on every
# event goes through ev, and the job's files are cleaned up however it ends.
job_start() {
    if ! lock_take; then
        echo '{"event":"error","msg":"busy"}'
        return 1
    fi
    # The lock file of 2.6.0 and older, if one was left.
    rm -f "$RUN/backup.pid"
    rm -rf "$RUN/job"
    mkdir -p "$RUN/job"
    printf '%s\n' "$1" > "$RUN/job/kind"
    printf '%s\n' "$2" > "$RUN/job/name"
    readlink "$RUN/job.lock" > "$RUN/job/id"
    : > "$RUN/job/events"
    JOBLOG=$RUN/job/events
    # _partial is what is being written: it goes when the job is cut off (bin/fbs turns a
    # signal into an exit). JOB is the copy running in the background, DDPID its dd: neither
    # may outlive fbs.
    _partial=
    JOB=
    DDPID=
    trap job_end EXIT
    clean_partials
}

job_end() {
    [ -z "$DDPID" ] || kill "$DDPID" 2>/dev/null
    [ -z "$JOB" ] || kill "$JOB" 2>/dev/null
    if [ -n "$_partial" ]; then
        rm -rf "$_partial"
        # A signal ended it: fbs cancel, or the phone shutting down.
        [ -z "$SIG" ] || ev '{"event":"error","msg":"cancelled"}'
    fi
    if [ -n "$JOBLOG" ]; then
        JOBLOG=
        rm -f "$RUN/job/progress"
        rm -rf "$RUN/last-job"
        mv "$RUN/job" "$RUN/last-job" 2>/dev/null
    fi
    lock_drop
}

# One event line: to the reader, and to the job's record for fbs status. The reader may be gone
# (the WebUI was closed): bin/fbs ignores SIGPIPE, so a failed write is only a failed write,
# and the job goes on.
ev() {
    printf '%s\n' "$1" 2>/dev/null
    [ -n "$JOBLOG" ] || return 0
    case $1 in
        '{"event":"progress"'*) printf '%s\n' "$1" > "$RUN/job/progress" ;;
        *) printf '%s\n' "$1" >> "$JOBLOG" ;;
    esac
}

# fbs status [seen]: the long job that is running, or the last one, with the events it printed
# after the first <seen>:
#   {"running":true,"kind":"backup","name":"critical","id":"<pid>:<boot>","count":<events so far>,
#    "events":[...],"progress":{...}|null}
# A WebUI opened while a job runs shows it from these, and asks again with "seen" = count.
status_json() {
    _skip=${1:-0}
    case $_skip in '' | *[!0-9]*) _skip=0 ;; esac
    if job_live; then
        _run=true
        _jd=$RUN/job
    else
        _run=false
        # A job killed outright left its folder as it was; otherwise the last one that ended.
        _jd=$RUN/last-job
        [ -d "$RUN/job" ] && _jd=$RUN/job
    fi
    if [ ! -r "$_jd/kind" ]; then
        echo '{"running":false,"kind":null}'
        return 0
    fi
    rd "$_jd/kind"
    _k=$REPLY
    rd "$_jd/name"
    _jn=$REPLY
    rd "$_jd/id"
    _ji=$REPLY
    # Read once: a line added meanwhile is counted next time, never twice.
    _evs=$(sed -n "$((_skip + 1)),\$p" "$_jd/events" 2>/dev/null)
    _cnt=$_skip
    if [ -n "$_evs" ]; then
        _cnt=$((_skip + $(printf '%s\n' "$_evs" | wc -l)))
    fi
    printf '{"running":%s,"kind":%s,"name":%s,"id":%s,"count":%s,"events":[' "$_run" "$(js "$_k")" "$(js "$_jn")" "$(js "$_ji")" "$_cnt"
    [ -z "$_evs" ] || printf '%s\n' "$_evs" | sed '1!s/^/,/'
    printf '],"progress":'
    _pg=
    [ "$_run" = true ] && rd "$_jd/progress" && _pg=$REPLY
    case $_pg in '{'*'}') printf '%s' "$_pg" ;; *) printf null ;; esac
    printf '}\n'
}

# fbs cancel: stops the running backup or archive. Its clean-up runs as when it is cut off: the
# copy is stopped, the unfinished folder or file removed, the lock given back.
cancel_run() {
    if ! job_live; then
        echo '{"ok":false,"msg":"none"}'
        return 1
    fi
    rd "$RUN/job/kind"
    _k=$REPLY
    kill -TERM "$LOCKPID" 2>/dev/null
    _i=0
    while job_live && [ $_i -lt 15 ]; do
        sleep 1
        _i=$((_i + 1))
    done
    if job_live; then
        printf '{"ok":false,"msg":"still-running","kind":%s}\n' "$(js "$_k")"
        return 1
    fi
    printf '{"ok":true,"kind":%s}\n' "$(js "$_k")"
}

# Says how far a copy has come, about once a second, while process $1 writes file $2:
#   {"event":"progress","name":<$3>,"bytes":"<size so far>","of":"<$4>"}
# The numbers are text: a size past 4 GiB does not fit mksh's 32-bit arithmetic, and none is
# done on them. dd's own progress (status=progress, a USR1 signal) differs between toybox,
# busybox and GNU, so the file's size is read instead; a line goes out only when it changed.
poll_copy() {
    _pl=
    while kill -0 "$1" 2>/dev/null; do
        sleep 1
        _pn=$(stat -c %s "$2" 2>/dev/null) || continue
        [ "$_pn" = "$_pl" ] || ev "$(printf '{"event":"progress","name":%s,"bytes":"%s","of":"%s"}' "$(js "$3")" "$_pn" "$4")"
        _pl=$_pn
    done
}

# copy_image <block device> <image> [bg]: copies a partition, and takes the SHA-256 of the
# bytes as they are read, so the image can be checked against what came off the partition,
# not only against itself. Leaves .dd-rc (dd's exit code), .dd-err and .src-sum in $_out.
# With "bg" it runs in the background, for its progress to be reported: JOB is then the
# pipeline's last process and DDPID its dd, so a job that is cut off can stop both.
copy_image() {
    rm -f "${_out:?}/.dd-rc" "$_out/.dd-pid" "$_out/.src-sum"
    if [ "$3" = bg ]; then
        {
            dd if="$1" bs=4194304 2> "$_out/.dd-err" &
            echo $! > "$_out/.dd-pid"
            wait $!
            echo $? > "$_out/.dd-rc"
        } 2>/dev/null | tee "$2" | sha256sum > "$_out/.src-sum" &
        # (dd's own messages go to .dd-err; the 2>/dev/null only keeps the shell's "Terminated"
        # for a cancelled dd off fbs's output.)
        JOB=$!
        # The dd's pid is written by the pipeline itself: a moment later.
        _i=0
        while [ ! -s "$_out/.dd-pid" ] && [ $_i -lt 20 ] && kill -0 "$JOB" 2>/dev/null; do
            sleep 0.1 2>/dev/null || sleep 1
            _i=$((_i + 1))
        done
        rd "$_out/.dd-pid" && DDPID=$REPLY
    else
        {
            dd if="$1" bs=4194304 2> "$_out/.dd-err"
            echo $? > "$_out/.dd-rc"
        } | tee "$2" | sha256sum > "$_out/.src-sum"
    fi
}

# HASH becomes the SHA-256 of image $1 (a file name in $_out), read back from the file; empty
# when sha256sum gave none. In the background, so a cancel does not wait for a big image.
hash_image() {
    HASH=
    rm -f "${_out:?}/.sum"
    (cd "$_out" && exec sha256sum "$1") > "$_out/.sum" 2>/dev/null &
    JOB=$!
    wait "$JOB"
    JOB=
    rd "$_out/.sum" && HASH=${REPLY%% *}
    rm -f "$_out/.sum"
    case $HASH in *[!0-9a-f]*) HASH= ;; esac
    [ ${#HASH} -eq 64 ] || HASH=
}

# MOUNTS becomes " <device or name>:<rw|ro> ..." for each block device mounted right now.
mounts_now() {
    MOUNTS=' '
    [ -r "$R/proc/mounts" ] || return 0
    while read -r _ms _ _ _mo _; do
        case $_ms in /dev/block/*) MOUNTS="$MOUNTS${_ms##*/}:${_mo%%,*} " ;; esac
    done < "$R/proc/mounts"
}

# fbs backup critical|boot|full
# fbs backup custom <partition> [<partition> ...]   the partitions named, and only those
backup_run() {
    _set=$1
    [ $# -gt 0 ] && shift
    _want=
    case $_set in
        critical | boot | full) ;;
        custom)
            # The names are only ever compared with the ones part_list gives (below): none
            # is used to build a path or a command. One with an odd character cannot match
            # anyway, and is refused here with its own message.
            for _n in "$@"; do
                case $_n in
                    '' | *[!A-Za-z0-9._+-]*)
                        printf '{"event":"error","msg":"bad-name","name":%s}\n' "$(js "$_n")"
                        return 2
                        ;;
                esac
                case " $_want " in *" $_n "*) ;; *) _want="$_want $_n" ;; esac
            done
            if [ -z "$_want" ]; then
                echo '{"event":"error","msg":"nothing"}'
                return 2
            fi
            ;;
        *)
            echo '{"event":"error","msg":"usage: fbs backup critical|boot|full | custom <partition>..."}'
            return 2
            ;;
    esac

    job_start backup "$_set$_want" || return 1

    _slot=$(current_slot)
    _plan=
    _kb=0
    _count=0
    _rows=$(part_list) || {
        ev '{"event":"error","msg":"no-by-name"}'
        return 1
    }
    # Word splitting on purpose: one "name dev" pair per line.
    # (and a third word, "part" or "odd": see part_list)
    # shellcheck disable=SC2086
    set -- $_rows
    while [ $# -ge 3 ]; do
        _n=$1
        _d=$2
        _k=$3
        shift 3
        category "$_n"
        # A link that may be a whole disk is copied only under a name from the lists in
        # category: as "other" (or super) it could be the whole phone, userdata included.
        case $_k:$CAT in
            odd:critical | odd:boot) ;;
            odd:*) continue ;;
        esac
        case $_set:$CAT in
            *:never) continue ;;
            critical:critical | full:*) ;;
            custom:*)
                case " $_want " in *" $_n "*) ;; *) continue ;; esac
                ;;
            boot:boot)
                # The current slot only; unslotted boot partitions are kept.
                case $_n in
                    *_a | *_b) [ -n "$_slot" ] && [ "${_n%"$_slot"}" = "$_n" ] && continue ;;
                esac
                ;;
            *) continue ;;
        esac
        rd "$R/sys/class/block/$_d/size"
        num "$REPLY"
        [ "$N" = null ] && continue
        _kb=$((_kb + N / 2))
        _count=$((_count + 1))
        _plan="$_plan $_n:$_d"
    done

    # Every name asked for has to be in the plan: one that is not is unknown, userdata, a
    # link that may be a whole disk, or has no size. Nothing is copied then, rather than
    # a backup that silently lacks what was asked for.
    if [ "$_set" = custom ]; then
        for _n in $_want; do
            case " $_plan " in
                *" $_n:"*) ;;
                *)
                    ev "$(printf '{"event":"error","msg":"bad-name","name":%s}' "$(js "$_n")")"
                    return 1
                    ;;
            esac
        done
    fi
    if [ $_count = 0 ]; then
        ev '{"event":"error","msg":"nothing"}'
        return 1
    fi

    mkdir -p "$DATA/Backups" || {
        ev '{"event":"error","msg":"storage"}'
        return 1
    }
    free_kb "$DATA/Backups"
    # Keep 256 MiB spare so a full backup never fills the phone to the last byte. When df
    # cannot say, the backup goes ahead and says so; a copy cut short by a full disk still
    # fails on its own (its size is checked).
    if [ "$N" = null ]; then
        ev '{"event":"warn","msg":"space-unknown"}'
    elif [ $((_kb + 262144)) -gt "$N" ]; then
        ev "$(printf '{"event":"error","msg":"space","need_kb":%s,"free_kb":%s}' "$_kb" "$N")"
        return 1
    fi

    _model=$(prop ro.product.model)
    _serial=$(prop ro.serialno)
    _name="$(safe_name "${_model:-device}")_$(safe_name "${_serial:-unknown}")_$(date +%Y%m%d-%H%M%S)"
    _out=$DATA/Backups/.partial-$_name
    mkdir -p "$_out" || {
        ev '{"event":"error","msg":"storage"}'
        return 1
    }
    _partial=$_out
    ev "$(printf '{"event":"plan","set":"%s","folder":%s,"count":%s,"kb":%s}' "$_set" "$(js "$_name")" "$_count" "$_kb")"

    # A partition that is mounted may change while it is read: its image is still exactly
    # what was read (the hash is taken on the way), and backup-info.txt says which were in use.
    mounts_now
    _table=
    _saved=0
    _failed=0
    _missing=
    _inuse=
    for _p in $_plan; do
        _n=${_p%%:*}
        _d=${_p#*:}
        rd "$R/sys/class/block/$_d/size"
        ev "$(printf '{"event":"start","name":%s,"kb":%s}' "$(js "$_n")" "$((REPLY / 2))")"
        bytes_of "$REPLY"
        _mo=
        case $MOUNTS in
            *" $_d:"*) _mo=${MOUNTS#*" $_d:"} ;;
            *" $_n:"*) _mo=${MOUNTS#*" $_n:"} ;;
        esac
        [ -z "$_mo" ] || _inuse="$_inuse $_n:${_mo%% *}"
        # An image counts only when dd ended well, the file is as long as the partition, and
        # its hash read back is the hash of what came off the partition: a short or a changed
        # copy must not pass for a backup.
        _bytes=
        _h=
        _err=
        # A big partition (32 MiB and up) is copied in the background so its progress can be
        # reported; a small one is done before a second is over.
        if [ "$REPLY" -ge 65536 ]; then
            copy_image "$R/dev/block/$_d" "$_out/$_n.img" bg
            poll_copy "$JOB" "$_out/$_n.img" "$_n" "$BYTES"
            # The whole pipeline, not only its last process.
            wait
            JOB=
            DDPID=
        else
            copy_image "$R/dev/block/$_d" "$_out/$_n.img"
        fi
        rd "$_out/.dd-rc"
        _rc=${REPLY:-1}
        [ "$_rc" = 0 ] || _err=$(cat "$_out/.dd-err" 2>/dev/null)
        rd "$_out/.src-sum"
        _src=${REPLY%% *}
        rm -f "${_out:?}/.dd-err" "$_out/.dd-rc" "$_out/.dd-pid" "$_out/.src-sum"
        if [ "$_rc" = 0 ]; then
            _bytes=$(stat -c %s "$_out/$_n.img" 2>/dev/null)
            if [ "$_bytes" != "$BYTES" ]; then
                _err="size: $_bytes of $BYTES bytes"
            else
                # Reading a big image back for its hash takes a while too: said, so the
                # WebUI can show it as its own step.
                ev "$(printf '{"event":"hash","name":%s}' "$(js "$_n")")"
                hash_image "$_n.img"
                if [ -z "$HASH" ]; then
                    _err="sha256sum gave no hash"
                elif [ "$HASH" != "$_src" ]; then
                    _err="hash: the image differs from what was read"
                else
                    _h=$HASH
                fi
            fi
        fi
        if [ -n "$_h" ]; then
            printf '%s  %s\n' "$_h" "$_n.img" >> "$_out/SHA256SUMS"
            _table="$_table$_n$TAB$_bytes$TAB$_h$NL"
            _saved=$((_saved + 1))
            ev "$(printf '{"event":"done","name":%s,"bytes":"%s","sha256":"%s"}' "$(js "$_n")" "$_bytes" "$_h")"
        else
            rm -f "${_out:?}/${_n:?}.img"
            _failed=$((_failed + 1))
            _missing="$_missing $_n"
            ev "$(printf '{"event":"fail","name":%s,"msg":%s}' "$(js "$_n")" "$(js "${_err:-copy failed}")")"
        fi
    done

    if [ $_saved -gt 0 ]; then
        {
            echo "Fastboot Studio backup"
            printf 'date\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S %z' | sed 's/\([+-][0-9][0-9]\)\([0-9][0-9]\)$/\1:\2/')"
            printf 'serial\t%s\n' "$_serial"
            printf 'model\t%s\n' "$_model"
            printf 'product\t%s\n' "$(prop ro.product.name)"
            printf 'mode\tcompanion\n'
            printf 'set\t%s\n' "$_set"
            printf 'source\t%s\n' "/dev/block/by-name"
            # What could not be copied: then this backup is not the whole set.
            [ -z "$_missing" ] || printf 'missing\t%s\n' "${_missing# }"
            # Mounted while they were read; rw ones may have changed meanwhile.
            [ -z "$_inuse" ] || printf 'mounted\t%s\n' "${_inuse# }"
            echo ""
            printf 'partition\tbytes\tsha256\n'
            printf '%s' "$_table"
        } > "$_out/backup-info.txt"
        # Seen in any file manager or on the PC, next to the images.
        if [ -n "$_missing" ]; then
            {
                echo "This backup is incomplete. These partitions could not be copied, so it holds no copy of them:"
                for _n in $_missing; do echo "  $_n"; done
            } > "$_out/INCOMPLETE.txt"
        fi
        # On the disk before the folder gets its name: a finished backup is a written one.
        sync
        mv "$_out" "$DATA/Backups/$_name" || {
            ev '{"event":"error","msg":"storage"}'
            return 1
        }
    else
        rm -rf "${_out:?}"
    fi
    _partial=
    _mj=
    for _n in $_missing; do _mj="$_mj${_mj:+,}$(js "$_n")"; done
    ev "$(printf '{"event":"finish","folder":%s,"saved":%s,"failed":%s,"missing":[%s]}' "$(js "$_name")" "$_saved" "$_failed" "$_mj")"
}

# fbs backups: the backup folders on the phone, newest first. "missing" names the partitions a
# backup lacks (from backup-info.txt): a backup with a failed partition is not the whole set.
backups_json() {
    # What a job that is no longer running left behind goes now, unless a job is running.
    if lock_take; then
        clean_partials
        lock_drop
    fi
    free_kb "$DATA/Backups"
    printf '{"root":%s,"free_kb":%s,"items":[' "$(js "$DATA/Backups")" "$N"
    _sep=
    # Folder names start with the model, so sort on the date at the end of the name.
    for _f in "$DATA"/Backups/*/; do
        [ -d "$_f" ] || continue
        _f=${_f%/}
        _f=${_f##*/}
        # "/" between the two: it is the one character a folder name cannot hold (a renamed
        # backup may have spaces).
        echo "${_f##*_}/$_f"
    done | sort -r | while IFS=/ read -r _ _n; do
        _files=0
        [ -r "$DATA/Backups/$_n/SHA256SUMS" ] && _files=$(wc -l < "$DATA/Backups/$_n/SHA256SUMS")
        _kb=$(du -sk "$DATA/Backups/$_n" 2>/dev/null | { read -r _s _; echo "$_s"; })
        num "$_kb"
        _mj=
        if [ -r "$DATA/Backups/$_n/backup-info.txt" ]; then
            for _m in $(sed -n "s/^missing$TAB//p" "$DATA/Backups/$_n/backup-info.txt" | head -n 1); do
                _mj="$_mj${_mj:+,}$(js "$_m")"
            done
        fi
        printf '%s{"name":%s,"files":%s,"kb":%s,"sums":%s,"tar":%s,"missing":[%s]}' "$_sep" "$(js "$_n")" "$((_files + 0))" "$N" \
            "$([ -r "$DATA/Backups/$_n/SHA256SUMS" ] && echo true || echo false)" \
            "$([ -f "$DATA/Backups/$_n.tar" ] && echo true || echo false)" "$_mj"
        _sep=,
    done
    printf ']}\n'
}

# fbs delete <folder name>: removes one finished backup. Only a folder directly under Backups,
# never an unfinished .partial- one (the running backup cleans those up itself), and not one
# that a running job is archiving.
delete_run() {
    case $1 in
        '' | */* | .*)
            echo '{"ok":false,"msg":"usage: fbs delete <folder name>"}'
            return 2
            ;;
    esac
    _out=$DATA/Backups/$1
    if [ ! -d "$_out" ]; then
        echo '{"ok":false,"msg":"missing"}'
        return 1
    fi
    if job_live && rd "$RUN/job/kind" && [ "$REPLY" = archive ] && rd "$RUN/job/name" && [ "$REPLY" = "$1" ]; then
        echo '{"ok":false,"msg":"busy"}'
        return 1
    fi
    if rm -rf "${_out:?}"; then
        # The archive made from it (fbs archive) is a copy of the same files: it goes too, and
        # so does one that was cut off.
        rm -f "$_out.tar" "$DATA/Backups/.partial-$1.tar"
        printf '{"ok":true,"folder":%s}\n' "$(js "$1")"
    else
        echo '{"ok":false,"msg":"storage"}'
        return 1
    fi
}

# fbs verify <folder name>: re-hashes every file listed in SHA256SUMS. A hash is compared
# whatever its case (a list from another tool may be in capitals). Only a plain file name in
# the folder is read: one with a slash, or starting with a dot or a dash, counts as bad and is
# not opened.
verify_run() {
    case $1 in
        '' | */* | .*)
            echo '{"event":"error","msg":"usage: fbs verify <folder name>"}'
            return 2
            ;;
    esac
    _out=$DATA/Backups/$1
    if [ ! -r "$_out/SHA256SUMS" ]; then
        echo '{"event":"error","msg":"no-sums"}'
        return 1
    fi
    _ok=0
    _bad=0
    # A list written on Windows may end its lines with CR LF, and any list may lack the last
    # newline: both still count.
    _cr=$(printf '\r')
    # First how much there is to read (KiB on disk: du, because a size in bytes past 4 GiB
    # cannot be added up under mksh), so the WebUI can show how far the check has come.
    _vc=0
    _vk=0
    while read -r _want _file || [ -n "$_want" ]; do
        _file=${_file%"$_cr"}
        _file=${_file#\*}
        [ -n "$_file" ] || continue
        _vc=$((_vc + 1))
        case $_file in .* | -* | *[!A-Za-z0-9._+-]*) continue ;; esac
        _k=$(du -k "$_out/$_file" 2>/dev/null | { read -r _s _; echo "$_s"; })
        num "$_k"
        [ "$N" = null ] || _vk=$((_vk + N))
    done < "$_out/SHA256SUMS"
    printf '{"event":"plan","count":%s,"kb":%s}\n' "$_vc" "$_vk"
    while read -r _want _file || [ -n "$_want" ]; do
        _file=${_file%"$_cr"}
        _file=${_file#\*}
        [ -n "$_file" ] || continue
        case $_want in *[A-F]*) _want=$(printf '%s' "$_want" | tr 'A-F' 'a-f') ;; esac
        case $_file in
            .* | -* | *[!A-Za-z0-9._+-]*)
                printf '{"event":"start","name":%s,"kb":0}\n' "$(js "$_file")"
                _state=bad-name
                ;;
            *)
                _k=$(du -k "$_out/$_file" 2>/dev/null | { read -r _s _; echo "$_s"; })
                num "$_k"
                [ "$N" = null ] && N=0
                printf '{"event":"start","name":%s,"kb":%s}\n' "$(js "$_file")" "$N"
                if [ ! -f "$_out/$_file" ] || [ ! -r "$_out/$_file" ]; then
                    _state=missing
                else
                    _got=$(cd "$_out" && sha256sum "$_file")
                    if [ "${_got%% *}" = "$_want" ]; then _state=ok; else _state=bad; fi
                fi
                ;;
        esac
        if [ $_state = ok ]; then _ok=$((_ok + 1)); else _bad=$((_bad + 1)); fi
        printf '{"event":"file","name":%s,"state":"%s"}\n' "$(js "$_file")" "$_state"
    done < "$_out/SHA256SUMS"
    # A list with nothing in it proves nothing: not "all match".
    if [ $((_ok + _bad)) -eq 0 ]; then
        echo '{"event":"error","msg":"empty-sums"}'
        return 1
    fi
    printf '{"event":"finish","ok":%s,"bad":%s}\n' "$_ok" "$_bad"
}

# fbs archive <folder name>: one .tar of a finished backup, next to its folder, for sending
# it somewhere as a single file. Plain tar, not compressed: the images do not shrink, and
# every tar reads it. Written under a hidden name and renamed once its list of members has
# been read back and counted, so a cut-off archive never looks like a whole one.
archive_run() {
    case $1 in
        '' | */* | .*)
            echo '{"event":"error","msg":"usage: fbs archive <folder name>"}'
            return 2
            ;;
    esac
    _adir=$DATA/Backups/$1
    if [ ! -d "$_adir" ]; then
        echo '{"event":"error","msg":"missing"}'
        return 1
    fi
    job_start archive "$1" || return 1
    _atar=$_adir.tar
    _akb=$(du -sk "$_adir" 2>/dev/null | { read -r _s _; echo "$_s"; })
    num "$_akb"
    _akb=$N
    [ "$_akb" != null ] || _akb=0
    free_kb "$DATA/Backups"
    # 16 MiB over the folder's size: tar's headers and padding, and a little spare.
    if [ "$N" = null ]; then
        ev '{"event":"warn","msg":"space-unknown"}'
    elif [ $((_akb + 16384)) -gt "$N" ]; then
        ev "$(printf '{"event":"error","msg":"space","need_kb":%s,"free_kb":%s}' "$((_akb + 16384))" "$N")"
        return 1
    fi
    _afiles=$(find "$_adir" -type f | wc -l)
    _afiles=$((_afiles + 0))
    _partial=$DATA/Backups/.partial-$1.tar
    ev "$(printf '{"event":"plan","file":%s,"count":%s,"kb":%s}' "$(js "$_atar")" "$_afiles" "$_akb")"
    # "./" before the name: a folder whose name starts with a dash is not read as an option.
    tar -cf "$_partial" -C "$DATA/Backups" "./$1" 2>/dev/null &
    JOB=$!
    poll_copy "$JOB" "$_partial" "$1" ""
    wait "$JOB"
    _rc=$?
    JOB=
    if [ "$_rc" != 0 ]; then
        rm -f "$_partial"
        _partial=
        ev '{"event":"error","msg":"tar"}'
        return 1
    fi
    # Read the list back: as many files in the archive as in the folder.
    _got=$(tar -tf "$_partial" 2>/dev/null | grep -c -v '/$')
    if [ "$((_got + 0))" != "$_afiles" ] || [ "$_afiles" = 0 ]; then
        rm -f "$_partial"
        _partial=
        ev "$(printf '{"event":"error","msg":"count","got":%s,"want":%s}' "$((_got + 0))" "$_afiles")"
        return 1
    fi
    sync
    mv "$_partial" "$_atar" || {
        rm -f "$_partial"
        _partial=
        ev '{"event":"error","msg":"storage"}'
        return 1
    }
    _partial=
    _k=$(du -k "$_atar" 2>/dev/null | { read -r _s _; echo "$_s"; })
    num "$_k"
    ev "$(printf '{"event":"finish","file":%s,"files":%s,"kb":%s}' "$(js "$_atar")" "$_afiles" "$N")"
}
