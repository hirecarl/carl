"""Run one analysis script for Carl's run_python tool and print a JSON result.

Reads {"task", "code", "inputs": [{"name", "content"}], "timeout", "brand"?} on stdin. Runs as the
unprivileged carl user in a container without network access (ADR 0030).
"""

import base64
import io
import json
import os
import re
import resource
import shutil
import signal
import subprocess
import sys
import zipfile

ROOT = "/workspace/analysis"
# The part each Office format must hold, so a renamed or half-written file is not sent.
OFFICE_PARTS = {
    ".docx": "word/document.xml",
    ".xlsx": "xl/workbook.xml",
    ".pptx": "ppt/presentation.xml",
}
OUTPUT_TYPES = {".png", ".jpg", ".jpeg", ".svg", ".pdf", ".csv", ".txt", ".json", ".md", ".html"}
OUTPUT_TYPES.update(OFFICE_PARTS)
MAX_FILES = 5
MAX_FILE_BYTES = 4 * 1024 * 1024
MAX_TOTAL_BYTES = 4 * 1024 * 1024
MAX_STREAM_BYTES = 16 * 1024
MIB = 1024 * 1024
TASK = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")
NAME = re.compile(r"^[A-Za-z0-9 _.-]{1,120}$")
COLOR = re.compile(r"^#[0-9a-f]{6}$")


def fail(message):
    print(f"CARL_VALIDATION: {message}", file=sys.stderr)
    sys.exit(2)


def task_dir(task):
    if not TASK.match(task):
        fail("Invalid task.")
    os.makedirs(ROOT, exist_ok=True)
    name = re.sub(r"[^A-Za-z0-9_-]", "_", task)
    # Tasks in a thread run one at a time: earlier tasks' files never reach a later one.
    for entry in os.scandir(ROOT):
        if entry.name != name:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path, ignore_errors=True)
            else:
                os.unlink(entry.path)
    return os.path.join(ROOT, name)


def reset(path):
    if os.path.lexists(path):
        if os.path.isdir(path) and not os.path.islink(path):
            shutil.rmtree(path)
        else:
            os.unlink(path)
    os.mkdir(path)


def write_inputs(cwd, inputs):
    folder = os.path.join(cwd, "in")
    reset(folder)
    for item in inputs:
        name = item.get("name", "")
        if not NAME.match(name) or name.strip(" .") != name or ".." in name:
            fail(f"Invalid input name: {name!r}.")
        with open(os.path.join(folder, name), "x", encoding="utf-8") as file:
            file.write(item.get("content", ""))


def write_brand(cwd, logs, brand):
    """The workspace's brand kit for carl_brand, and its colours for any matplotlib chart."""
    folder = os.path.join(cwd, "brand")
    reset(folder)
    if not brand:
        return
    colors = [color for color in brand.get("colors", []) if COLOR.match(color)]
    kit = {"colors": colors, "font": brand.get("font", "")}
    logo = brand.get("logo")
    if logo and logo.get("type") in ("png", "jpeg"):
        kit["logo"] = f"logo.{logo['type']}"
        with open(os.path.join(folder, kit["logo"]), "xb") as file:
            file.write(base64.b64decode(logo["base64"]))
    with open(os.path.join(folder, "brand.json"), "x", encoding="utf-8") as file:
        json.dump(kit, file)
    if colors:
        # Matplotlib's own colours follow, for charts with more series than the brand has colours.
        cycle = [color[1:] for color in colors] + ["7f7f7f", "17becf", "bcbd22", "8c564b"]
        config = os.path.join(logs, "matplotlib")
        os.mkdir(config)
        with open(os.path.join(config, "matplotlibrc"), "x", encoding="utf-8") as file:
            file.write(f"axes.prop_cycle: cycler('color', {cycle})\n")


def limits(seconds):
    def apply():
        resource.setrlimit(resource.RLIMIT_AS, (2048 * MIB, 2048 * MIB))
        resource.setrlimit(resource.RLIMIT_FSIZE, (64 * MIB, 64 * MIB))
        resource.setrlimit(resource.RLIMIT_NPROC, (128, 128))
        resource.setrlimit(resource.RLIMIT_CPU, (seconds + 5, seconds + 5))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

    return apply


def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def tail(path):
    size = os.path.getsize(path)
    with open(path, "rb") as file:
        file.seek(max(0, size - MAX_STREAM_BYTES))
        data = file.read()
    return data.decode("utf-8", "replace"), size > MAX_STREAM_BYTES


def run(cwd, code, seconds, brand=None):
    logs = os.path.join(cwd, ".carl")
    reset(logs)
    write_brand(cwd, logs, brand)
    script = os.path.join(logs, "main.py")
    with open(script, "w", encoding="utf-8") as file:
        file.write(code)
    env = {
        "HOME": cwd,
        "PATH": "/usr/bin:/bin",
        "LANG": "C.UTF-8",
        "MPLBACKEND": "Agg",
        "MPLCONFIGDIR": os.path.join(logs, "matplotlib"),
        "OPENBLAS_NUM_THREADS": "1",
        "OMP_NUM_THREADS": "1",
        "PYTHONUNBUFFERED": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    out_path = os.path.join(logs, "stdout")
    err_path = os.path.join(logs, "stderr")
    with open(out_path, "wb") as out, open(err_path, "wb") as err:
        child = subprocess.Popen(
            ["/usr/bin/python3", "-I", script],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=err,
            start_new_session=True,
            preexec_fn=limits(seconds),
        )
        timed_out = False
        try:
            code = child.wait(timeout=seconds)
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_group(child.pid)
            code = child.wait()
    # Background processes the script left behind do not outlive the run.
    kill_group(child.pid)
    stdout, out_cut = tail(out_path)
    stderr, err_cut = tail(err_path)
    if timed_out:
        stderr += f"\nCarl stopped the script after {seconds} seconds."
    return {
        "exitCode": 124 if timed_out else (code if code >= 0 else 128 - code),
        "stdout": stdout,
        "stderr": stderr,
        "truncated": out_cut or err_cut,
    }


def is_office_file(data, part):
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = set(archive.namelist())
    except (zipfile.BadZipFile, NotImplementedError):
        return False
    return part in names and "[Content_Types].xml" in names


def collect(cwd):
    files, skipped, total = [], [], 0
    folder = os.path.join(cwd, "out")
    entries = sorted(os.scandir(folder), key=lambda entry: entry.name)
    for entry in entries:
        name = entry.name
        extension = os.path.splitext(name)[1].lower()
        if not entry.is_file(follow_symlinks=False):
            skipped.append(f"{name}: only regular files directly in out/ are attached")
        elif extension not in OUTPUT_TYPES:
            skipped.append(f"{name}: {extension or 'no extension'} files are not attached")
        elif len(files) >= MAX_FILES:
            skipped.append(f"{name}: at most {MAX_FILES} files are attached")
        else:
            size = entry.stat(follow_symlinks=False).st_size
            if size == 0:
                skipped.append(f"{name}: the file is empty")
            elif size > MAX_FILE_BYTES:
                skipped.append(f"{name}: files can be up to 4 MiB")
            elif total + size > MAX_TOTAL_BYTES:
                skipped.append(f"{name}: files can be up to 4 MiB in total")
            else:
                descriptor = os.open(entry.path, os.O_RDONLY | os.O_NOFOLLOW)
                with os.fdopen(descriptor, "rb") as file:
                    data = file.read(MAX_FILE_BYTES + 1)
                if len(data) > MAX_FILE_BYTES:
                    skipped.append(f"{name}: files can be up to 4 MiB")
                    continue
                if extension in OFFICE_PARTS and not is_office_file(data, OFFICE_PARTS[extension]):
                    skipped.append(f"{name}: not a valid {extension} file")
                    continue
                total += len(data)
                files.append({"name": name, "base64": base64.b64encode(data).decode("ascii")})
    return files, skipped


def main():
    request = json.load(sys.stdin)
    seconds = int(request["timeout"])
    if not 1 <= seconds <= 120:
        fail("Invalid timeout.")
    cwd = task_dir(str(request["task"]))
    os.makedirs(cwd, exist_ok=True)
    os.chdir(cwd)
    write_inputs(cwd, request.get("inputs", []))
    reset(os.path.join(cwd, "out"))
    result = run(cwd, str(request["code"]), seconds, request.get("brand"))
    files, skipped = collect(cwd)
    json.dump({**result, "files": files, "skipped": skipped}, sys.stdout)


if __name__ == "__main__":
    main()
