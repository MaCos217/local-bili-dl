#!/usr/bin/env python3
"""WSL2-side helper for local-bili-dl.

The Windows Node process invokes this file with argv arrays only:
  wsl.exe -d <distro> --exec env LANG=C.UTF-8 ... /usr/bin/python3 \
      <this file> <action> [...]

Responsibilities:
  * inspect       - detect Linux ffmpeg / BBDownNext / BBDown.data existence
  * run           - start one BBDown process in its own Linux session/process group
  * cancel        - TERM then KILL that process group, confirm exit, clean temp files
  * harvest       - copy completed artifacts back to the Windows downloads directory
  * cleanup       - remove a job's WSL temp directory and state files

Credential files are never opened; only os.path.isfile() is used for them.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import time

BRIDGE_PATH = os.path.abspath(__file__)
PROJECT_ROOT = os.path.dirname(os.path.dirname(BRIDGE_PATH))
HOME = os.path.expanduser("~")
CACHE_ROOT = os.path.join(HOME, ".cache", "local-bili-dl")
JOBS_ROOT = os.path.join(CACHE_ROOT, "jobs")
STATE_ROOT = os.path.join(CACHE_ROOT, "state")

JOB_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
VERSION_RE = re.compile(r"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)")
NEXT_RE = re.compile(r"BBDown\s+(?:Next|vNEXT)", re.IGNORECASE)
HASH_VERSION_RE = re.compile(r"^\d+\.\d+\.\d+\+[0-9a-fA-F]+")

ARCHIVE_VIDEOS = "videos"
ARCHIVE_DANMAKU = "danmaku"
ARCHIVE_SUBTITLES = "subtitles"


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def ensure_dir(path, mode=0o700):
    os.makedirs(path, mode=mode, exist_ok=True)


def validate_job_id(job_id):
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        raise ValueError("invalid job id")
    return job_id


def job_dir(job_id):
    return os.path.join(JOBS_ROOT, validate_job_id(job_id))


def state_file(job_id):
    return os.path.join(STATE_ROOT, f"{validate_job_id(job_id)}.json")


def cancel_marker(job_id):
    return os.path.join(STATE_ROOT, f"{validate_job_id(job_id)}.cancel")


def remove_path(path):
    try:
        if os.path.islink(path) or os.path.isfile(path):
            os.unlink(path)
        elif os.path.isdir(path):
            shutil.rmtree(path)
    except FileNotFoundError:
        return None
    except OSError as exc:
        return f"{path}: {exc}"
    return None


def atomic_write_json(path, payload):
    ensure_dir(os.path.dirname(path), 0o700)
    tmp = f"{path}.{os.getpid()}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            try:
                os.unlink(tmp)
            except OSError:
                pass


def read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return None


def summarize(text, limit=800):
    lines = [line.strip() for line in str(text or "").replace("\r", "").split("\n") if line.strip()]
    important = [
        line for line in lines
        if re.search(r"exception|error|错误|失败|denied|not found|找不到|无法", line, re.IGNORECASE)
    ]
    selected = (important or lines)[:3]
    value = " | ".join(selected) if selected else "no output"
    return value[:limit] + ("..." if len(value) > limit else "")


def run_probe(command, timeout=15):
    try:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError:
        return {"code": 127, "text": "", "error": f"not found: {command[0]}"}
    except PermissionError as exc:
        return {"code": 126, "text": "", "error": str(exc)}
    except subprocess.TimeoutExpired:
        return {"code": None, "text": "", "error": "timed out"}
    text = (result.stdout or b"") + b"\n" + (result.stderr or b"")
    return {
        "code": result.returncode,
        "text": text.decode("utf-8", "replace"),
        "error": None,
    }


def parse_version(text):
    match = VERSION_RE.search(text or "")
    return match.group(1) if match else None


def numeric_version_key(value):
    try:
        return tuple(int(part) for part in value.split("."))
    except ValueError:
        return (0,)


def find_ffmpeg():
    candidates = []
    for candidate in (
        "/usr/bin/ffmpeg",
        shutil.which("ffmpeg"),
        "/usr/local/bin/ffmpeg",
    ):
        if candidate and candidate not in candidates:
            candidates.append(candidate)
    existing = [path for path in candidates if os.path.isfile(path) and os.access(path, os.X_OK)]
    if not existing:
        return {
            "available": False,
            "version": None,
            "fullVersion": None,
            "path": None,
            "error": "ffmpeg was not found in PATH or /usr/bin",
        }

    first = None
    for path in existing:
        probe = run_probe([path, "-version"], timeout=10)
        first = first or (path, probe)
        if probe["code"] == 0 and parse_version(probe["text"]):
            lines = [line.strip() for line in probe["text"].splitlines() if line.strip()]
            return {
                "available": True,
                "version": parse_version(probe["text"]),
                "fullVersion": lines[0] if lines else None,
                "path": path,
                "error": None,
            }
    path, probe = first
    return {
        "available": False,
        "version": None,
        "fullVersion": None,
        "path": path,
        "error": probe.get("error") or summarize(probe["text"]),
    }


def find_store_app_dir(bbdown_path, version_hint):
    bases = []
    for candidate in (bbdown_path, os.path.realpath(bbdown_path)):
        base = os.path.dirname(candidate)
        if base not in bases:
            bases.append(base)
    for base in bases:
        store = os.path.join(base, ".store", "bbdownnext")
        if not os.path.isdir(store):
            continue
        try:
            versions = [
                name for name in os.listdir(store)
                if os.path.isdir(os.path.join(store, name))
            ]
        except OSError:
            continue
        versions.sort(key=numeric_version_key, reverse=True)
        if version_hint and version_hint in versions:
            versions.remove(version_hint)
            versions.insert(0, version_hint)
        for version in versions:
            tools = os.path.join(store, version, "bbdownnext", version, "tools")
            if not os.path.isdir(tools):
                continue
            try:
                tfms = sorted(os.listdir(tools), reverse=True)
            except OSError:
                continue
            for tfm in tfms:
                app_dir = os.path.join(tools, tfm, "any")
                if os.path.isfile(os.path.join(app_dir, "BBDown.dll")):
                    return app_dir
    return None


def bbdown_candidates(override_path=None):
    if override_path:
        candidates = [override_path]
    else:
        candidates = [
            os.path.join(HOME, ".local", "bin", "BBDown"),
            os.path.join(HOME, ".dotnet", "tools", "BBDown"),
            "/usr/local/bin/BBDown",
            shutil.which("BBDown"),
        ]
    result = []
    for candidate in candidates:
        if not candidate:
            continue
        candidate = os.path.abspath(os.path.expanduser(candidate))
        if candidate not in result:
            result.append(candidate)
    return result


def inspect_bbdown(override_path=None):
    candidates = bbdown_candidates(override_path)
    existing = [path for path in candidates if os.path.isfile(path)]
    if not existing:
        location = " (override path)" if override_path else ""
        return {
            "installed": False,
            "available": False,
            "name": "BBDownNext",
            "version": None,
            "path": None,
            "error": f"BBDown was not found{location}",
            "source": None,
            "isNext": None,
            "credentialPath": None,
            "credentialDir": None,
        }

    selected = None
    selected_probe = None
    for path in existing:
        probe = run_probe([path, "--version"], timeout=15)
        version = parse_version(probe["text"]) if probe["code"] == 0 else None
        selected = selected or (path, probe, version)
        if probe["code"] == 0 and version:
            selected = (path, probe, version)
            selected_probe = probe
            break
    path, probe, version = selected
    available = probe["code"] == 0 and bool(version)
    text = probe["text"]
    is_next = True if NEXT_RE.search(text) else (False if available else None)
    full_line = next(
        (line.strip() for line in text.splitlines() if HASH_VERSION_RE.match(line.strip())),
        None,
    )

    store_app_dir = find_store_app_dir(path, version)
    if store_app_dir:
        app_dir = store_app_dir
        source = "wsl2-dotnet-tool"
    else:
        app_dir = os.path.dirname(os.path.realpath(path))
        source = "wsl2-standalone"
    credential_path = os.path.join(app_dir, "BBDown.data")
    credential_exists = os.path.isfile(credential_path) is True

    error = None
    if not available:
        error = probe.get("error") or summarize(text)
    return {
        "installed": True,
        "available": available,
        "name": "BBDownNext" if is_next is True else "BBDown",
        "version": version,
        "versionFull": full_line,
        "path": path,
        "error": error,
        "source": source,
        "isNext": is_next,
        "credentialDir": app_dir,
        "credentialPath": credential_path,
        "loggedIn": credential_exists,
    }


def inspect_environment(override_path=None):
    ffmpeg = find_ffmpeg()
    bbdown = inspect_bbdown(override_path)
    return {
        "ok": True,
        "home": HOME,
        "python": sys.version.split()[0],
        "ffmpeg": ffmpeg,
        "bbdown": bbdown,
        "credentials": {
            "exists": bbdown.get("loggedIn") is True,
            "path": bbdown.get("credentialPath"),
            "dir": bbdown.get("credentialDir"),
        },
        "paths": {
            "home": HOME,
            "cacheRoot": CACHE_ROOT,
            "jobsRoot": JOBS_ROOT,
            "stateRoot": STATE_ROOT,
            "projectRoot": PROJECT_ROOT,
            "bridge": BRIDGE_PATH,
        },
    }


def cleanup_job(job_id):
    errors = []
    for path in (job_dir(job_id), state_file(job_id), cancel_marker(job_id)):
        error = remove_path(path)
        if error:
            errors.append(error)
    return errors


def pgid_alive(pgid):
    if not isinstance(pgid, int) or pgid <= 1:
        return False
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def wait_group_gone(pgid, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not pgid_alive(pgid):
            return True
        time.sleep(0.05)
    return not pgid_alive(pgid)


def cancel_job(job_id):
    validate_job_id(job_id)
    ensure_dir(STATE_ROOT, 0o700)
    try:
        fd = os.open(cancel_marker(job_id), os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(fd)
    except OSError:
        pass

    deadline = time.monotonic() + 8.0
    pid = None
    pgid = None
    last_state = None
    while time.monotonic() < deadline:
        current = read_json(state_file(job_id))
        if current:
            last_state = current
            raw_pid = current.get("pid")
            if isinstance(raw_pid, int) and raw_pid > 1:
                pid = raw_pid
                raw_pgid = current.get("pgid")
                pgid = raw_pgid if isinstance(raw_pgid, int) and raw_pgid > 1 else raw_pid
                break
            if current.get("status") in {"exited", "failed", "canceled"}:
                errors = cleanup_job(job_id)
                return {
                    "ok": len(errors) == 0,
                    "found": True,
                    "killed": False,
                    "termSent": False,
                    "killSent": False,
                    "cleaned": len(errors) == 0,
                    "errors": errors,
                    "state": current.get("status"),
                }
        time.sleep(0.05)

    if pid is None or pgid is None:
        return {
            "ok": False,
            "found": False,
            "killed": False,
            "cleaned": False,
            "error": "timed out waiting for the BBDown PID",
            "state": last_state.get("status") if isinstance(last_state, dict) else None,
        }

    term_sent = False
    kill_sent = False
    if pgid_alive(pgid):
        try:
            os.killpg(pgid, signal.SIGTERM)
            term_sent = True
        except ProcessLookupError:
            pass
        if not wait_group_gone(pgid, 3.0):
            try:
                os.killpg(pgid, signal.SIGKILL)
                kill_sent = True
            except ProcessLookupError:
                pass
            wait_group_gone(pgid, 3.0)

    alive = pgid_alive(pgid)
    if alive:
        return {
            "ok": False,
            "found": True,
            "killed": False,
            "termSent": term_sent,
            "killSent": kill_sent,
            "alive": True,
            "cleaned": False,
            "pgid": pgid,
            "error": "process group is still alive after SIGKILL",
        }

    errors = cleanup_job(job_id)
    return {
        "ok": len(errors) == 0,
        "found": True,
        "killed": True,
        "termSent": term_sent,
        "killSent": kill_sent,
        "alive": False,
        "cleaned": len(errors) == 0,
        "pgid": pgid,
        "errors": errors,
    }


def run_job(job_id, bbdown_path, bbdown_args):
    validate_job_id(job_id)
    ensure_dir(JOBS_ROOT, 0o700)
    ensure_dir(STATE_ROOT, 0o700)
    marker = cancel_marker(job_id)
    directory = job_dir(job_id)
    current_state = state_file(job_id)

    if os.path.exists(marker):
        for error in cleanup_job(job_id):
            sys.stderr.write(error + "\n")
        sys.stderr.write("job was canceled before it started\n")
        return 130

    for error in [remove_path(directory), remove_path(current_state)]:
        if error:
            sys.stderr.write(error + "\n")
            return 1
    ensure_dir(directory, 0o700)
    atomic_write_json(current_state, {
        "jobId": job_id,
        "status": "starting",
        "pid": None,
        "pgid": None,
        "createdAt": time.time(),
    })

    if os.path.exists(marker):
        for error in cleanup_job(job_id):
            sys.stderr.write(error + "\n")
        sys.stderr.write("job was canceled before BBDown started\n")
        return 130

    try:
        process = subprocess.Popen(
            [bbdown_path, *bbdown_args],
            stdin=subprocess.DEVNULL,
            stdout=None,
            stderr=None,
            cwd=PROJECT_ROOT,
            start_new_session=True,
            close_fds=True,
        )
    except Exception as exc:  # noqa: BLE001 - error must be reported to Node
        atomic_write_json(current_state, {
            "jobId": job_id,
            "status": "failed",
            "pid": None,
            "pgid": None,
            "error": str(exc),
            "finishedAt": time.time(),
        })
        sys.stderr.write(f"failed to start BBDown: {exc}\n")
        return 127

    try:
        pgid = os.getpgid(process.pid)
    except ProcessLookupError:
        pgid = process.pid
    atomic_write_json(current_state, {
        "jobId": job_id,
        "status": "running",
        "pid": process.pid,
        "pgid": pgid,
        "createdAt": time.time(),
    })

    returncode = process.wait()
    atomic_write_json(current_state, {
        "jobId": job_id,
        "status": "exited",
        "pid": process.pid,
        "pgid": pgid,
        "exitCode": returncode,
        "finishedAt": time.time(),
    })
    if returncode < 0:
        return 128 + (-returncode)
    return returncode


def ensure_destination_dir(root, parts):
    current = root
    for part in parts:
        if not part or part in {".", ".."}:
            raise ValueError("unsafe relative path component")
        candidate = os.path.join(current, part)
        counter = 0
        while True:
            try:
                info = os.lstat(candidate)
            except FileNotFoundError:
                try:
                    os.mkdir(candidate)
                except FileExistsError:
                    counter += 1
                    candidate = os.path.join(current, f"{part} ({counter})")
                    continue
                current = candidate
                break
            if stat.S_ISDIR(info.st_mode):
                current = candidate
                break
            counter += 1
            candidate = os.path.join(current, f"{part} ({counter})")
            if counter > 10000:
                raise OSError("too many directory name collisions")
    return current


def copy_file_exclusive(source, destination):
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    try:
        with os.fdopen(fd, "wb") as out_handle, open(source, "rb") as in_handle:
            shutil.copyfileobj(in_handle, out_handle, length=1024 * 1024)
            out_handle.flush()
            os.fsync(out_handle.fileno())
        source_size = os.stat(source).st_size
        dest_size = os.stat(destination).st_size
        if source_size != dest_size:
            raise OSError(f"size mismatch after copy: {source_size} != {dest_size}")
        return source_size
    except Exception:
        try:
            os.unlink(destination)
        except OSError:
            pass
        raise


def allowed_extension(extension, include_danmaku, include_subtitle):
    if extension == ".mp4":
        return True
    if include_danmaku and extension in {".xml", ".ass"}:
        return True
    if include_subtitle and extension in {".srt", ".ass"}:
        return True
    return False


def ensure_category_root(dest_root, category):
    category_root = os.path.join(dest_root, category)
    try:
        info = os.lstat(category_root)
    except FileNotFoundError:
        try:
            os.mkdir(category_root)
        except FileExistsError:
            pass
        info = os.lstat(category_root)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        raise OSError(f"archive category path is not a real directory: {category}")
    return category_root


def read_head_text(path, limit=32768):
    try:
        with open(path, "rb") as handle:
            data = handle.read(limit)
    except OSError:
        return ""
    return data.decode("utf-8-sig", "ignore").lower()


def looks_like_bbdown_danmaku(path):
    head = read_head_text(path)
    return any(marker in head for marker in (
        "bbdown_style",
        "script updated by: bbdown",
        "github.com/kaihuadou/bbdownnext",
    ))


def scan_job_artifacts(source_root, include_danmaku, include_subtitle):
    artifacts = []
    real_source_root = os.path.realpath(source_root)
    for current, dirnames, filenames in os.walk(source_root, topdown=True, followlinks=False):
        dirnames[:] = sorted(
            name for name in dirnames
            if not os.path.islink(os.path.join(current, name))
        )
        for filename in sorted(filenames):
            source = os.path.join(current, filename)
            if os.path.islink(source) or not os.path.isfile(source):
                continue
            extension = os.path.splitext(filename)[1].lower()
            if not allowed_extension(extension, include_danmaku, include_subtitle):
                continue
            real_source = os.path.realpath(source)
            if os.path.commonpath([real_source, real_source_root]) != real_source_root:
                continue
            relative = os.path.relpath(source, source_root)
            parts = [part for part in relative.split(os.sep) if part]
            if not parts or any(part in {".", ".."} for part in parts):
                continue
            stem, original_extension = os.path.splitext(parts[-1])
            artifacts.append({
                "abs": source,
                "rel": relative.replace(os.sep, "/"),
                "dir_parts": tuple(parts[:-1]),
                "filename": parts[-1],
                "stem": stem,
                "ext": extension,
                "ext_original": original_extension,
            })
    return artifacts


def match_subtitle_video(stem, videos):
    best = None
    for video in videos:
        video_stem = video["stem"]
        # BBDownNext always inserts a language segment before subtitle extensions:
        # <videoStem>.<language>.srt / .ass. Prefer the longest proper-prefix video
        # so a title that itself ends in ".zh-CN" does not steal the subtitle.
        if stem.startswith(video_stem + ".") and len(stem) > len(video_stem) + 1:
            tail = stem[len(video_stem):]
        else:
            continue
        if best is None or len(video_stem) > len(best[0]["stem"]):
            best = (video, tail)
    if best is not None:
        return best
    for video in videos:
        if stem == video["stem"]:
            return (video, "")
    return best


def group_artifacts(artifacts, include_danmaku, include_subtitle):
    videos_by_dir = {}
    sidecars = []
    xml_stems = set()
    for item in artifacts:
        if item["ext"] == ".mp4":
            videos_by_dir.setdefault(item["dir_parts"], []).append(item)
        else:
            sidecars.append(item)
        if item["ext"] == ".xml":
            xml_stems.add((item["dir_parts"], item["stem"]))
    for videos in videos_by_dir.values():
        videos.sort(key=lambda video: len(video["stem"]), reverse=True)

    groups = []
    group_by_video = {}
    for item in artifacts:
        if item["ext"] != ".mp4":
            continue
        group = {
            "anchor_stem": item["stem"],
            "dir_parts": item["dir_parts"],
            "items": [{"entry": item, "category": ARCHIVE_VIDEOS, "tail": ""}],
        }
        groups.append(group)
        group_by_video[id(item)] = group

    for item in sidecars:
        videos = videos_by_dir.get(item["dir_parts"], [])
        stem = item["stem"]
        extension = item["ext"]
        exact_video = next((video for video in videos if video["stem"] == stem), None)
        matched_video = None
        tail = ""

        if extension == ".xml":
            category = ARCHIVE_DANMAKU
            matched_video = exact_video
        elif extension == ".srt":
            category = ARCHIVE_SUBTITLES
            match = match_subtitle_video(stem, videos)
            if match:
                matched_video, tail = match
        elif extension == ".ass":
            prefix_videos = [
                video for video in videos
                if stem.startswith(video["stem"] + ".") and len(stem) > len(video["stem"]) + 1
            ]
            if include_danmaku and not include_subtitle:
                category = ARCHIVE_DANMAKU
            elif include_subtitle and not include_danmaku:
                category = ARCHIVE_SUBTITLES
            elif exact_video is not None and not prefix_videos:
                category = ARCHIVE_DANMAKU
            elif prefix_videos and exact_video is None:
                category = ARCHIVE_SUBTITLES
            else:
                # Both flags are on and the filename alone is ambiguous (or there is no
                # video to compare against): use the paired XML / BBDown ASS signature.
                if (item["dir_parts"], stem) in xml_stems or looks_like_bbdown_danmaku(item["abs"]):
                    category = ARCHIVE_DANMAKU
                else:
                    category = ARCHIVE_SUBTITLES if include_subtitle else ARCHIVE_DANMAKU

            if category == ARCHIVE_DANMAKU:
                matched_video = exact_video
            else:
                match = match_subtitle_video(stem, videos)
                if match:
                    matched_video, tail = match
        else:
            continue

        if matched_video is not None:
            group_by_video[id(matched_video)]["items"].append({
                "entry": item,
                "category": category,
                "tail": tail,
            })
        else:
            groups.append({
                "anchor_stem": stem,
                "dir_parts": item["dir_parts"],
                "items": [{"entry": item, "category": category, "tail": ""}],
            })
    return groups


def group_targets(group, dir_map, index):
    suffix = "" if index == 0 else f" ({index})"
    targets = []
    for item in group["items"]:
        entry = item["entry"]
        filename = f"{group['anchor_stem']}{suffix}{item['tail']}{entry['ext_original']}"
        targets.append((item, os.path.join(dir_map[item["category"]], filename)))
    return targets


def rollback_created(created):
    for _, destination, _ in reversed(created):
        try:
            os.unlink(destination)
        except OSError:
            pass


def harvest_job(job_id, dest_root, include_danmaku, include_subtitle):
    validate_job_id(job_id)
    source_root = job_dir(job_id)
    dest_root = os.path.realpath(dest_root)
    copied = []
    errors = []
    if not os.path.isdir(dest_root):
        return {"ok": False, "copied": [], "errors": [{"source": "", "error": "destination root does not exist"}]}
    if not os.path.isdir(source_root):
        return {"ok": True, "copied": [], "errors": []}

    artifacts = scan_job_artifacts(source_root, include_danmaku, include_subtitle)
    groups = group_artifacts(artifacts, include_danmaku, include_subtitle)
    for group in groups:
        try:
            dir_map = {}
            for category in (ARCHIVE_VIDEOS, ARCHIVE_DANMAKU, ARCHIVE_SUBTITLES):
                if not any(item["category"] == category for item in group["items"]):
                    continue
                category_root = ensure_category_root(dest_root, category)
                dir_map[category] = ensure_destination_dir(category_root, list(group["dir_parts"]))
        except Exception as exc:  # noqa: BLE001 - report this group and keep other groups
            for item in group["items"]:
                errors.append({"source": item["entry"]["rel"], "error": str(exc)})
            continue

        completed = False
        final_error = None
        for index in range(0, 10001):
            targets = group_targets(group, dir_map, index)
            if len({destination for _, destination in targets}) != len(targets):
                final_error = "duplicate target path within one artifact group"
                break
            if any(os.path.lexists(destination) for _, destination in targets):
                continue
            created = []
            try:
                for item, destination in targets:
                    size = copy_file_exclusive(item["entry"]["abs"], destination)
                    created.append((item, destination, size))
            except FileExistsError:
                rollback_created(created)
                continue
            except Exception as exc:  # noqa: BLE001 - roll back this group attempt
                rollback_created(created)
                final_error = str(exc)
                break
            for item, destination, size in created:
                copied.append({
                    "source": item["entry"]["rel"],
                    "destination": os.path.relpath(destination, dest_root).replace(os.sep, "/"),
                    "size": size,
                    "renamed": index > 0,
                    "category": item["category"],
                    "suffixIndex": index,
                })
            completed = True
            break

        if not completed:
            message = final_error or "too many name collisions or unable to choose a free suffix"
            for item in group["items"]:
                errors.append({"source": item["entry"]["rel"], "error": message})
    return {
        "ok": len(errors) == 0,
        "copied": copied,
        "errors": errors,
        "destRoot": dest_root,
    }


def main(argv):
    if len(argv) < 2:
        sys.stderr.write("usage: wsl_bridge.py <inspect|run|cancel|harvest|cleanup> [...]\n")
        return 2
    action = argv[1]
    try:
        if action == "inspect":
            override = None
            if len(argv) >= 4 and argv[2] == "--bbdown-path":
                override = argv[3]
            emit(inspect_environment(override))
            return 0
        if action == "run":
            if len(argv) < 5 or argv[4] != "--":
                raise ValueError("run requires <jobId> <bbdownPath> -- <bbdown args...>")
            job_id = argv[2]
            bbdown_path = argv[3]
            return run_job(job_id, bbdown_path, argv[5:])
        if action == "cancel":
            if len(argv) != 3:
                raise ValueError("cancel requires <jobId>")
            emit(cancel_job(argv[2]))
            return 0
        if action == "harvest":
            if len(argv) < 4:
                raise ValueError("harvest requires <jobId> <destRoot> [--danmaku] [--subtitle]")
            flags = set(argv[4:])
            unknown = flags - {"--danmaku", "--subtitle"}
            if unknown:
                raise ValueError(f"unknown harvest flags: {', '.join(sorted(unknown))}")
            emit(harvest_job(argv[2], argv[3], "--danmaku" in flags, "--subtitle" in flags))
            return 0
        if action == "cleanup":
            if len(argv) != 3:
                raise ValueError("cleanup requires <jobId>")
            job_id = argv[2]
            validate_job_id(job_id)
            errors = cleanup_job(job_id)
            emit({"ok": len(errors) == 0, "errors": errors})
            return 0
        raise ValueError(f"unknown action: {action}")
    except Exception as exc:  # noqa: BLE001 - map errors to JSON for the Node caller
        if action == "run":
            sys.stderr.write(f"{exc}\n")
            return 1
        emit({"ok": False, "error": str(exc)})
        return 1


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    sys.exit(main(sys.argv))
