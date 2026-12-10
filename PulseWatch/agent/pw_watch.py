#!/usr/bin/env python3
"""
PulseWatch watcher: run it ON THE AGENT'S MACHINE. It starts your agent CLI locally and talks to PulseWatch over the
LAN, so PulseWatch itself can live on another host. This single file is all the agent host needs. Download it from
your PulseWatch: GET /api/agent/watcher.py (Settings → AI agent connection shows the exact commands).

Connects ANY agent CLI (Codex, Hermes Agent, Claude Code, Aider, a local LLM script …) to AInalyze
without burning tokens on polling.

  * Every POLL_SECONDS it peeks at PulseWatch (a plain HTTPS call, zero tokens). Nothing queued → sleep.
  * A job is queued → it claims the job, fetches the driver prompt and starts your agent ONCE in a scratch folder.
  * While the agent runs it keeps the job's lease alive, and stops the agent if you cancel the job in the UI.
  * Agent exits early → one retry for the remaining symbols, then the job is marked failed (never an endless loop).

The agent only needs a shell with curl and web access. The token is passed as $PULSEWATCH_TOKEN (never in the prompt).

Configuration (environment variables or a .env-style file passed with --env FILE):
  PULSEWATCH_URL       https://192.168.1.50:8443
  PULSEWATCH_TOKEN     agent token (PulseWatch → Settings → AI agent)
  PULSEWATCH_CA        path to PulseWatch's cert.pem (download https://<host>:8443/cert.pem); recommended
  PULSEWATCH_INSECURE  1 = skip TLS verification (quick tests only)
  AGENT_CMD            shell command that runs your agent non-interactively. Placeholders:
                         {prompt_file}  path of the driver prompt   {job_id}  job number
                       e.g.  claude -p "$(cat {prompt_file})" --allowedTools "Bash(curl:*) WebSearch WebFetch"
                             codex exec "$(cat {prompt_file})"          (see docs/AGENT_API.md for each tool)
  AGENT_NAME           shown in the UI (default: first word of AGENT_CMD + "via pw-watch")
  POLL_SECONDS         default 60
  JOB_TIMEOUT_MINUTES  default 180 — the agent is stopped after this
  MAX_ATTEMPTS         default 2 runs per job
  LOG_MAX_MB / LOG_KEEP  log rotation for --log (default 5 MB, 2 old files)

Run:  python3 pw_watch.py [--env FILE] [--once] [--log FILE]
        --once        check, handle queued jobs, exit (for cron); silent while idle
        --log FILE    write to FILE (incl. the agent's output), rotated at LOG_MAX_MB (default 5), keeping LOG_KEEP (2)
      python3 pw_watch.py --env FILE --check      # diagnose connectivity, certificate, token and AGENT_CMD
"""
from __future__ import annotations

import json
import os
import shlex
import shutil
import signal
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


def load_env_file(path: str) -> None:
    for line in Path(path).read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip()
        # Remove quotes only when they wrap the WHOLE value; keeps commands like  claude -p "$(cat {prompt_file})"  intact
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        os.environ.setdefault(key.strip(), value)


def first_word(command: str) -> str:
    try:
        return shlex.split(command)[0] if command.strip() else ""
    except ValueError:
        return command.split()[0] if command.split() else ""


LOG_PATH: Path | None = None


def open_log(path: str) -> None:
    """Send this process's stdout/stderr (and the agent's output, which inherits them) to a size-limited log file."""
    global LOG_PATH
    LOG_PATH = Path(path).resolve()
    rotate_log(reopen=True)


def rotate_log(reopen: bool = False) -> None:
    """Rotates watcher.log → watcher.log.1 → … when it exceeds LOG_MAX_MB (default 5), keeping LOG_KEEP (default 2)."""
    if LOG_PATH is None:
        return
    max_bytes = float(os.environ.get("LOG_MAX_MB", "5")) * 1024 * 1024
    keep = max(0, int(os.environ.get("LOG_KEEP", "2")))
    try:
        size = LOG_PATH.stat().st_size
    except FileNotFoundError:
        size = 0
    if size > max_bytes:
        for index in range(keep, 0, -1):
            source = LOG_PATH if index == 1 else LOG_PATH.with_name(f"{LOG_PATH.name}.{index - 1}")
            if source.exists():
                source.replace(LOG_PATH.with_name(f"{LOG_PATH.name}.{index}"))
        if keep == 0:
            LOG_PATH.unlink(missing_ok=True)
        reopen = True
    if reopen:
        sys.stdout.flush()
        sys.stderr.flush()
        fd = os.open(LOG_PATH, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        os.dup2(fd, 1)
        os.dup2(fd, 2)
        os.close(fd)


def log(*parts: object) -> None:
    rotate_log()
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *parts, flush=True)


class PulseWatch:
    def __init__(self) -> None:
        self.base = os.environ.get("PULSEWATCH_URL", "https://localhost:8443").rstrip("/")
        self.token = os.environ.get("PULSEWATCH_TOKEN", "")
        if not self.token:
            sys.exit("PULSEWATCH_TOKEN is required (PulseWatch → Settings → AI agent).")
        cmd = os.environ.get("AGENT_CMD", "")
        self.name = os.environ.get("AGENT_NAME") or f"{first_word(cmd) or 'agent'} via pw-watch"
        if os.environ.get("PULSEWATCH_INSECURE") == "1":
            self.ctx = ssl._create_unverified_context()  # noqa: S323 — explicit opt-in for quick tests
        else:
            self.ctx = ssl.create_default_context(cafile=os.environ.get("PULSEWATCH_CA") or None)
            # PulseWatch's self-signed cert is a server (non-CA) cert. curl and Node trust it as an anchor via "partial
            # chain"; Python's OpenSSL needs the flag explicitly (constant only exists in Python ≥ 3.10).
            self.ctx.verify_flags |= getattr(ssl, "VERIFY_X509_PARTIAL_CHAIN", 0x80000)

    def call(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict | None]:
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(f"{self.base}{path}", data=data, method=method, headers={
            "Authorization": f"Bearer {self.token}", "X-Agent-Name": self.name,
            **({"Content-Type": "application/json"} if data else {}),
        })
        try:
            with urllib.request.urlopen(req, context=self.ctx, timeout=30) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as err:
            detail = err.read().decode(errors="replace")[:300]
            raise RuntimeError(f"{method} {path} → HTTP {err.code}: {detail}") from None

    def text(self, path: str) -> str:
        req = urllib.request.Request(f"{self.base}{path}", headers={"Authorization": f"Bearer {self.token}", "X-Agent-Name": self.name})
        try:
            with urllib.request.urlopen(req, context=self.ctx, timeout=30) as resp:
                return resp.read().decode()
        except urllib.error.HTTPError as err:
            raise RuntimeError(f"GET {path} → HTTP {err.code}: {err.read().decode(errors='replace')[:300]}") from None

    def job(self, job_id: int) -> dict:
        return self.call("GET", f"/api/agent/jobs/{job_id}")[1] or {}


def remaining(job: dict) -> list[str]:
    done = set(job.get("progress", {}).get("completedSymbols", []))
    return [s for s in job.get("symbols", []) if s not in done]


def finished(job: dict) -> bool:
    p = job.get("progress", {})
    return not remaining(job) and (not p.get("portfolioRequired") or p.get("portfolioDone"))


def render_prompt(pw: PulseWatch, job: dict) -> str:
    """Job-specific driver prompt from PulseWatch; only how THIS host reaches PulseWatch is filled in locally."""
    template = pw.text(f"/api/agent/jobs/{job['id']}/driver-prompt")
    ca = os.environ.get("PULSEWATCH_CA")
    curl_tls = f'--cacert "{Path(ca).resolve()}"' if ca else ("-k" if os.environ.get("PULSEWATCH_INSECURE") == "1" else "")
    return template.replace("{{URL}}", pw.base).replace("{{CURL_TLS}}", curl_tls)


def run_agent(pw: PulseWatch, job: dict, attempt: int) -> str:
    """Runs the agent once. Returns 'exited', 'cancelled' or 'timeout'."""
    job_id = job["id"]
    # Each run gets its own scratch folder as working directory; the agent keeps its files there and never has to delete
    # anything (clean-up commands like rm are what approval reviewers tend to block). Removed afterwards.
    workdir = Path(tempfile.mkdtemp(prefix=f"pulsewatch-job-{job_id}-"))
    prompt_file = workdir / "pulsewatch-prompt.md"
    prompt_file.write_text(render_prompt(pw, job))
    command = os.environ["AGENT_CMD"].replace("{prompt_file}", shlex.quote(str(prompt_file))).replace("{job_id}", str(job_id))
    env = {**os.environ, "PW_JOB_ID": str(job_id), "PW_PROMPT_FILE": str(prompt_file), "PW_WORKDIR": str(workdir)}
    if env.get("PULSEWATCH_CA"):
        env["PULSEWATCH_CA"] = str(Path(env["PULSEWATCH_CA"]).resolve())
    timeout = float(os.environ.get("JOB_TIMEOUT_MINUTES", "180")) * 60
    log(f"job #{job_id}: starting agent (attempt {attempt}) for {len(remaining(job))} symbol(s)")
    proc = subprocess.Popen(command, shell=True, env=env, cwd=workdir, start_new_session=True)
    started = time.time()
    last_beat = 0.0
    try:
        while proc.poll() is None:
            time.sleep(5)
            if time.time() - last_beat >= 60:
                last_beat = time.time()
                try:
                    status = pw.job(job_id).get("status")
                    if status in ("cancelled", "failed", "pending"):  # cancelled in the UI, failed, or re-queued elsewhere
                        log(f"job #{job_id}: job is {status} — stopping the agent")
                        stop(proc)
                        return "cancelled"
                    if status == "in_progress":
                        pw.call("POST", "/api/agent/heartbeat", {"jobId": job_id})
                    # "completed": everything is in — let the agent exit on its own
                except RuntimeError as err:
                    log(f"job #{job_id}: heartbeat failed: {err}")
            if time.time() - started > timeout:
                log(f"job #{job_id}: timeout after {timeout / 60:.0f} min — stopping the agent")
                stop(proc)
                return "timeout"
        log(f"job #{job_id}: agent exited with code {proc.returncode}")
        return "exited"
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def stop(proc: subprocess.Popen) -> None:
    """Stops the agent and everything it started (it runs in its own process group)."""
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
        proc.wait(timeout=20)
    except (ProcessLookupError, PermissionError):
        pass
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        proc.wait()


def handle(pw: PulseWatch, job_id: int) -> None:
    job = pw.call("POST", f"/api/agent/jobs/{job_id}/claim")[1] or {}
    max_attempts = int(os.environ.get("MAX_ATTEMPTS", "2"))
    for attempt in range(1, max_attempts + 1):
        outcome = run_agent(pw, job, attempt)
        job = pw.job(job_id)
        if outcome == "cancelled" or job.get("status") in ("cancelled", "completed", "failed", "pending"):
            log(f"job #{job_id}: {job.get('status')}")
            return
        if finished(job):
            pw.call("POST", f"/api/agent/jobs/{job_id}/complete")
            log(f"job #{job_id}: completed")
            return
        log(f"job #{job_id}: {len(remaining(job))} symbol(s) still missing after attempt {attempt}")
        if outcome == "timeout":
            break
    left = remaining(job)
    done = job.get("progress", {}).get("done", 0)
    if done:  # keep what was delivered; finish the job so it isn't re-run endlessly
        pw.call("POST", f"/api/agent/jobs/{job_id}/complete")
        log(f"job #{job_id}: closed with {done} result(s); not delivered: {', '.join(left) or 'portfolio review'}")
    else:
        pw.call("POST", f"/api/agent/jobs/{job_id}/fail", {"error": f"Agent produced no results after {max_attempts} attempt(s) ({pw.name})."})
        log(f"job #{job_id}: failed — agent produced no results")


def check() -> int:
    """Step-by-step diagnosis for an agent host that is not the PulseWatch host."""
    import shutil
    import socket
    from urllib.parse import urlparse

    ok = True
    def report(passed: bool, label: str, hint: str = "") -> None:
        nonlocal ok
        ok &= passed
        print(f"  {'✓' if passed else '✗'} {label}" + (f"\n      → {hint}" if hint and not passed else ""))

    base = os.environ.get("PULSEWATCH_URL", "").rstrip("/")
    url = urlparse(base)
    print(f"PulseWatch watcher check · this host: {socket.gethostname()}")
    report(url.scheme in ("https", "http") and bool(url.hostname), f"PULSEWATCH_URL = {base or '(unset)'}", "Set it to the address of the PulseWatch host, e.g. https://192.168.1.50:8443 (not localhost: that's this machine)")
    if not url.hostname:
        return 1
    report(url.hostname not in ("localhost", "127.0.0.1"), "URL points to another machine", "localhost only works if the agent runs on the PulseWatch host itself")
    try:
        addr = socket.getaddrinfo(url.hostname, None)[0][4][0]
        report(True, f"name resolves: {url.hostname} → {addr}")
    except OSError:
        report(False, f"name resolves: {url.hostname}", "DNS/mDNS can't resolve it from here. Use the PulseWatch host's IP address instead")
        return 1
    port = url.port or (443 if url.scheme == "https" else 80)
    try:
        socket.create_connection((url.hostname, port), timeout=5).close()
        report(True, f"TCP port {port} reachable")
    except OSError as err:
        report(False, f"TCP port {port} reachable ({err})", "Check the published port (PW_PUBLISH_PORT), that both hosts are on the same network, and the PulseWatch host's firewall")
        return 1
    ca = os.environ.get("PULSEWATCH_CA")
    report(bool(ca) or os.environ.get("PULSEWATCH_INSECURE") == "1", f"certificate file: {ca or '(none)'}", f"Download it: curl -k {base}/cert.pem -o pulsewatch-cert.pem and set PULSEWATCH_CA")
    if ca:
        report(Path(ca).is_file(), f"{ca} exists", "Path is wrong (relative paths are relative to the current directory)")
    if not os.environ.get("PULSEWATCH_TOKEN"):
        report(False, "PULSEWATCH_TOKEN set", "Copy it from PulseWatch → Settings → AI agent connection")
        return 1
    pw = PulseWatch()
    try:
        status, _ = pw.call("GET", "/api/agent/jobs/next")
        report(True, f"TLS verified and token accepted (queue: {'a job is waiting' if status == 200 else 'empty'})")
    except RuntimeError as err:
        msg = str(err)
        report(False, f"API call: {msg[:160]}", "401 = wrong token (Settings → AI agent connection)" if "401" in msg else "")
    except (ssl.SSLError, urllib.error.URLError) as err:
        reason = str(getattr(err, "reason", err))
        hint = ("The certificate doesn't list this address. On the PulseWatch host add it to PW_TLS_HOSTS in .env, "
                "run `docker compose up -d`, then download cert.pem again") if "match" in reason or "mismatch" in reason.lower() else \
               "PULSEWATCH_CA must be PulseWatch's cert.pem (download it again if the certificate was regenerated)"
        report(False, f"TLS: {reason}", hint)
    cmd = os.environ.get("AGENT_CMD", "")
    exe = first_word(cmd)
    report(bool(cmd), "AGENT_CMD set", "e.g. AGENT_CMD='codex exec \"$(cat {prompt_file})\"'")
    if exe:
        report(shutil.which(exe) is not None or Path(exe).is_file(), f"agent CLI found on this host: {exe}", f"'{exe}' is not on PATH here. Install the agent on this machine (the watcher must run where the agent runs)")
    report(shutil.which("curl") is not None, "curl available (the agent calls PulseWatch with it)", "Install curl")
    print("All good: start it without --check." if ok else "Fix the ✗ items above and run --check again.")
    return 0 if ok else 1


def single_instance(args: list[str]):
    """One watcher per config: a cron run that overlaps a long job (or a second copy) exits instead of starting a
    second agent. Returns the open lock file (keep it referenced) or None if another run holds the lock."""
    try:
        import fcntl
    except ImportError:  # Windows: no lock
        return True
    base = Path(args[args.index("--env") + 1]) if "--env" in args else Path(__file__)
    handle = open(base.with_name(f".{base.name}.lock"), "w")
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        return None
    return handle


def main() -> None:
    args = sys.argv[1:]
    if "--env" in args:
        load_env_file(args[args.index("--env") + 1])
    if "--check" in args:
        sys.exit(check())
    lock = single_instance(args)
    if lock is None:
        if "--once" in args:
            return  # the previous run is still busy with a job: nothing to do
        sys.exit("Another pw_watch.py with this config is already running (cron job or service). Stop it first.")
    if "--log" in args:
        open_log(args[args.index("--log") + 1])
    if not os.environ.get("AGENT_CMD"):
        sys.exit("AGENT_CMD is required, e.g. AGENT_CMD='codex exec \"$(cat {prompt_file})\"'")
    pw = PulseWatch()
    poll = max(15, int(os.environ.get("POLL_SECONDS", "60")))
    if "--once" not in args:  # cron runs stay silent unless there is a job or an error (keeps the log small)
        log(f"pw-watch → {pw.base} as '{pw.name}', checking every {poll}s (no tokens are used while idle)")
    while True:
        try:
            status, job = pw.call("GET", "/api/agent/jobs/next")
            if status == 200 and job:
                handle(pw, int(job["id"]))
                continue  # look for the next job right away
        except Exception as err:  # noqa: BLE001 — keep the watcher alive
            log(f"check failed: {err}")
        if "--once" in args:
            return
        time.sleep(poll)


if __name__ == "__main__":
    main()
