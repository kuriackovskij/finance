/**
 * One-step setup of the agent watcher on another machine. Settings → AI agent connection collects the agent type,
 * model and options; PulseWatch turns them into ONE self-contained bash script (watcher, certificate, config with the
 * token, background service) that the user downloads, or fetches with a single-use one-line command, and runs on the
 * agent host.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import { getSetting, setSetting } from "./db.ts";

export type AgentKind = "claude" | "codex" | "hermes" | "custom";

export type AgentSetupConfig = {
  url: string;
  agent: AgentKind;
  model: string;
  /** reasoning effort, free-form (each CLI's own level names); blank = the CLI's default */
  effort: string;
  customCmd: string;
  name: string;
  installDir: string;
  /** cron: `pw_watch.py --once` every checkMinutes; service: always-running watcher (launchd/systemd); none: manual */
  service: "cron" | "service" | "none";
  checkMinutes: number;
  timeoutMinutes: number;
  maxAttempts: number;
  /** watcher.log is rotated at this size (MB); 2 older files are kept */
  logMaxMb: number;
};

type AgentSpec = {
  label: string; bin: string; install: string;
  /** `{model}` / `{effort}` slots in `command` are filled from these (or removed when the field is blank) */
  modelFlag: string; effortArg: (level: string) => string;
  effortLevels: string[]; modelExamples: string;
  docs: Array<{ label: string; url: string }>;
  command: string;
};

export const AGENTS: Record<Exclude<AgentKind, "custom">, AgentSpec> = {
  claude: {
    label: "Claude Code", bin: "claude", install: "curl -fsSL https://claude.ai/install.sh | bash   (then run `claude` once to sign in)",
    modelFlag: "--model", effortArg: level => `--effort ${level}`,
    effortLevels: ["low", "medium", "high", "xhigh", "max"], modelExamples: "opus, sonnet, claude-opus-5-5",
    docs: [
      { label: "Claude Code: model aliases & effort", url: "https://code.claude.com/docs/en/model-config" },
      { label: "Claude model IDs", url: "https://docs.claude.com/en/docs/about-claude/models/overview" },
    ],
    command: `claude {model}{effort}-p "$(cat {prompt_file})" --allowedTools "Bash(curl:*) Bash(python3:*) Read Write WebSearch WebFetch"`,
  },
  codex: {
    label: "OpenAI Codex CLI", bin: "codex", install: "npm install -g @openai/codex   (then run `codex login`)",
    // model_reasoning_effort is parsed as TOML, hence the inner double quotes
    modelFlag: "-m", effortArg: level => `-c model_reasoning_effort='"${level}"'`,
    effortLevels: ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"], modelExamples: "a model id from the Codex models page",
    docs: [
      { label: "Codex models", url: "https://developers.openai.com/codex/models" },
    ],
    // exec defaults to a read-only sandbox without network: curl to PulseWatch needs workspace-write + network, research needs live web search
    // approval_policy=never: an unattended run must never wait for (or be refused by) an approval reviewer
    command: `codex exec {model}{effort}--skip-git-repo-check -s workspace-write -c sandbox_workspace_write.network_access=true -c approval_policy='"never"' -c web_search='"live"' "$(cat {prompt_file})"`,
  },
  hermes: {
    label: "Hermes Agent", bin: "hermes", install: "see https://hermes-agent.nousresearch.com (then run `hermes setup`)",
    modelFlag: "-m", effortArg: level => `--reasoning ${level}`,
    effortLevels: ["none", "minimal", "low", "medium", "high", "xhigh", "max"], modelExamples: "provider/model, e.g. openrouter/anthropic/…",
    docs: [
      { label: "Hermes providers & model names", url: "https://hermesagent.com/docs/integrations/providers" },
      { label: "Hermes configuration (reasoning effort)", url: "https://hermesagent.com/docs/user-guide/configuration" },
    ],
    // --query-file passes the prompt verbatim (no shell expansion); --oneshot answers and exits; --yolo because nobody can approve tool calls
    command: "hermes chat {model}{effort}--query-file {prompt_file} --oneshot -Q --yolo",
  },
};

export const DEFAULT_SETUP: AgentSetupConfig = {
  url: "", agent: "claude", model: "", effort: "", customCmd: "", name: "", installDir: "~/pulsewatch-agent",
  service: "cron", checkMinutes: 1, timeoutMinutes: 180, maxAttempts: 2, logMaxMb: 5,
};

const clampInt = (value: unknown, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Validates user input; everything that ends up in the shell script is either whitelisted or quoted. */
export function normalizeSetup(raw: Partial<AgentSetupConfig>): AgentSetupConfig {
  const cfg = { ...DEFAULT_SETUP, ...savedSetup(), ...raw };
  const agent = (["claude", "codex", "hermes", "custom"] as const).includes(cfg.agent) ? cfg.agent : "claude";
  const url = String(cfg.url || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\/[\w.\-[\]:]+(:\d+)?$/.test(url)) throw Object.assign(new Error("PulseWatch URL must look like https://192.168.1.50:8755"), { statusCode: 400 });
  const model = String(cfg.model || "").trim();
  if (model && !/^[\w.\-:/@[\]]+$/.test(model)) throw Object.assign(new Error("Model name may only contain letters, digits and . - _ : / @ [ ]"), { statusCode: 400 });
  const effort = String(cfg.effort || "").trim().toLowerCase();
  if (effort && !/^[a-z0-9_-]{1,20}$/.test(effort)) throw Object.assign(new Error("Effort must be a single word such as low, medium, high, xhigh, max"), { statusCode: 400 });
  const customCmd = String(cfg.customCmd || "").trim();
  if (agent === "custom" && !customCmd.includes("{prompt_file}")) throw Object.assign(new Error("A custom agent command must contain {prompt_file}"), { statusCode: 400 });
  if (/[\r\n]/.test(customCmd)) throw Object.assign(new Error("The agent command must be a single line"), { statusCode: 400 });
  const installDir = String(cfg.installDir || DEFAULT_SETUP.installDir).trim();
  if (!/^(~\/|\/)[\w.\-/ ]+$/.test(installDir)) throw Object.assign(new Error("Install folder must be an absolute path or start with ~/ (letters, digits, . - _ / and spaces)"), { statusCode: 400 });
  return {
    url, agent, model, effort, customCmd, installDir,
    name: String(cfg.name || "").replace(/[^\w .()\-@]/g, "").slice(0, 60),
    service: (["cron", "service", "none"] as const).includes(cfg.service) ? cfg.service : "cron",
    checkMinutes: clampInt(cfg.checkMinutes, 1, 60, 1),
    timeoutMinutes: clampInt(cfg.timeoutMinutes, 5, 24 * 60, 180),
    maxAttempts: clampInt(cfg.maxAttempts, 1, 5, 2),
    logMaxMb: clampInt(cfg.logMaxMb, 1, 500, 5),
  };
}

export function savedSetup(): Partial<AgentSetupConfig> {
  try { return JSON.parse(getSetting("agent.setup") || "{}"); } catch { return {}; }
}

export function saveSetup(cfg: AgentSetupConfig) {
  setSetting("agent.setup", JSON.stringify(cfg));
}

export function agentCommand(cfg: AgentSetupConfig) {
  if (cfg.agent === "custom") return cfg.customCmd;
  const spec = AGENTS[cfg.agent];
  return spec.command
    .replace("{model}", cfg.model ? `${spec.modelFlag} ${cfg.model} ` : "")
    .replace("{effort}", cfg.effort ? `${spec.effortArg(cfg.effort)} ` : "");
}

export function agentDisplayName(cfg: AgentSetupConfig) {
  if (cfg.name) return cfg.name;
  const label = cfg.agent === "custom" ? "custom agent" : AGENTS[cfg.agent].label;
  const detail = [cfg.model, cfg.effort && `${cfg.effort} effort`].filter(Boolean).join(", ");
  return `${label}${detail && cfg.agent !== "custom" ? ` (${detail})` : ""} via pw-watch`;
}

const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function heredoc(file: string, body: string, tag: string) {
  if (body.includes(tag)) throw new Error(`heredoc delimiter ${tag} occurs in ${file}`);
  return `cat > ${file} <<'${tag}'\n${body.endsWith("\n") ? body : `${body}\n`}${tag}`;
}

const cronSchedule = (minutes: number) => (minutes >= 60 ? "0 * * * *" : minutes <= 1 ? "* * * * *" : `*/${minutes} * * * *`);
const every = (minutes: number) => (minutes === 1 ? "every minute" : `every ${minutes} minutes`);

/** Bash: one PulseWatch entry in the user's crontab running `pw_watch.py --once`. */
function cronSection(cfg: AgentSetupConfig) {
  return String.raw`
# ── Cron: ${every(cfg.checkMinutes)} a plain Python check of the queue (no AI tokens); the agent only starts when a job
#    is queued. pw_watch.py holds a lock, so a run that overlaps a long job exits at once (never two agents).
command -v crontab >/dev/null 2>&1 || die "crontab is not available on this machine; generate the script with run mode 'Background service' instead"
remove_service
CRON_PATH="$(printf '%s' "$PATH" | tr -d "'%")"
CRON_LINE="${cronSchedule(cfg.checkMinutes)} cd \"$PW_DIR\" && PATH='$CRON_PATH' \"$PY\" -u pw_watch.py --env watch.env --once --log watcher.log >> watcher.log 2>&1 # pulsewatch-agent"
{ crontab -l 2>/dev/null | grep -v '# pulsewatch-agent' || true; echo "$CRON_LINE"; } | crontab -
ok "Cron job installed: checks PulseWatch ${every(cfg.checkMinutes)}."
echo "    schedule:   crontab -l | grep pulsewatch-agent"
echo "    log:        tail -f \"$PW_DIR/watcher.log\""
if [ "$(uname -s)" = "Darwin" ]; then
  echo "    macOS: if the log stays empty, allow /usr/sbin/cron in System Settings → Privacy & Security → Full Disk Access"
fi
`;
}

/** Bash: always-running watcher via launchd (macOS), systemd --user (Linux) or nohup as a last resort. */
function serviceSection(name: string) {
  return String.raw`
# ── Background service: the watcher runs permanently and checks the queue every POLL_SECONDS (no AI tokens)
remove_cron
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
if [ "$(uname -s)" = "Darwin" ]; then
  PLIST="$HOME/Library/LaunchAgents/$PW_LABEL.plist"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PW_EOF_PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$PW_LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$(xml "$PY")</string><string>-u</string><string>$(xml "$PW_DIR/pw_watch.py")</string><string>--env</string><string>$(xml "$PW_DIR/watch.env")</string><string>--log</string><string>$(xml "$PW_DIR/watcher.log")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$PW_DIR")</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(xml "$PATH")</string>
    <key>HOME</key><string>$(xml "$HOME")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$(xml "$PW_DIR/watcher.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$PW_DIR/watcher.log")</string>
</dict></plist>
PW_EOF_PLIST
  launchctl bootout "gui/$(id -u)/$PW_LABEL" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  ok "Watcher installed as a launchd login service and running (starts again after reboot/login)."
  echo "    log:        tail -f \"$PW_DIR/watcher.log\""
  echo "    restart:    launchctl kickstart -k gui/$(id -u)/$PW_LABEL"
elif command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/pulsewatch-agent.service" <<PW_EOF_UNIT
[Unit]
Description=PulseWatch AI agent watcher (${name.replace(/[%$`\\]/g, "")})
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$PW_DIR
Environment="PATH=$PATH"
ExecStart="$PY" -u "$PW_DIR/pw_watch.py" --env "$PW_DIR/watch.env"
Restart=always
RestartSec=30

[Install]
WantedBy=default.target
PW_EOF_UNIT
  systemctl --user daemon-reload
  systemctl --user enable pulsewatch-agent.service >/dev/null
  systemctl --user restart pulsewatch-agent.service
  loginctl enable-linger "$(id -un)" 2>/dev/null || echo "    note: run 'sudo loginctl enable-linger $(id -un)' so it keeps running while you are logged out"
  ok "Watcher installed as a systemd user service and running."
  echo "    log:        journalctl --user -u pulsewatch-agent -f"
  echo "    restart:    systemctl --user restart pulsewatch-agent"
else
  if [ -f watcher.pid ]; then kill "$(cat watcher.pid)" 2>/dev/null || true; fi
  nohup "$PY" -u "$PW_DIR/pw_watch.py" --env "$PW_DIR/watch.env" --log "$PW_DIR/watcher.log" >> "$PW_DIR/watcher.log" 2>&1 &
  echo $! > watcher.pid
  ok "Watcher started in the background (pid $(cat watcher.pid)). No launchd/systemd here: re-run this script after a reboot, or use run mode 'Cron job'."
  echo "    log:        tail -f \"$PW_DIR/watcher.log\""
fi
`;
}

function manualSection(cfg: AgentSetupConfig) {
  return String.raw`
# ── Manual: nothing is scheduled
remove_cron
remove_service
ok "Installed. Start the watcher yourself (tmux/screen/your own scheduler); it checks ${every(cfg.checkMinutes)}:"
echo "    \"$PY\" -u \"$PW_DIR/pw_watch.py\" --env \"$PW_DIR/watch.env\" --log \"$PW_DIR/watcher.log\""
`;
}

export function buildSetupScript(cfg: AgentSetupConfig, inputs: { token: string; certPem: string | null; fingerprint: string | null; watcher: string }) {
  const bin = cfg.agent === "custom" ? cfg.customCmd.trim().split(/\s+/)[0] : AGENTS[cfg.agent].bin;
  const install = (cfg.agent === "custom" ? "install it on this machine" : AGENTS[cfg.agent].install).replace(/["`$\\]/g, "");
  const name = agentDisplayName(cfg);
  const env = [
    "# PulseWatch watcher config (generated by PulseWatch → Settings → AI agent connection). Contains the agent token.",
    `PULSEWATCH_URL=${cfg.url}`,
    `PULSEWATCH_TOKEN=${inputs.token}`,
    inputs.certPem ? "PULSEWATCH_CA=pulsewatch-cert.pem" : "",
    `AGENT_CMD=${agentCommand(cfg)}`,
    `AGENT_NAME=${name}`,
    `POLL_SECONDS=${cfg.checkMinutes * 60}`,
    `JOB_TIMEOUT_MINUTES=${cfg.timeoutMinutes}`,
    `MAX_ATTEMPTS=${cfg.maxAttempts}`,
    `LOG_MAX_MB=${cfg.logMaxMb}`,
    "LOG_KEEP=2",
  ].filter(Boolean).join("\n");
  const dir = cfg.installDir.startsWith("~/") ? `"$HOME"/${sq(cfg.installDir.slice(2))}` : sq(cfg.installDir);
  const mode = cfg.service === "cron" ? `cron job, ${every(cfg.checkMinutes)}` : cfg.service === "service" ? "background service" : "manual start";
  const quietName = name.replace(/["`$\\]/g, "");

  return String.raw`#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  PulseWatch agent watcher setup: ${quietName} (${mode})
#  Generated ${new Date().toISOString()} for ${cfg.url}
#  Run it ON THE AGENT MACHINE. It contains your agent token: keep it private.
#  Re-running it is safe: it updates the files and replaces the schedule.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail
# Everything runs inside main() so the whole script is read before anything executes (safe for  curl … | bash)
main() {
PW_DIR=${dir}
PW_LABEL=com.pulsewatch.agent-watcher
say() { printf '\033[1;36m▸\033[0m %s\n' "$*"; }
ok()  { printf '\033[1;32m✓\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m✗\033[0m %s\n' "$*" >&2; exit 1; }
remove_cron() { if command -v crontab >/dev/null 2>&1 && crontab -l 2>/dev/null | grep -q '# pulsewatch-agent'; then { crontab -l 2>/dev/null | grep -v '# pulsewatch-agent' || true; } | crontab -; fi; }
remove_service() {
  launchctl bootout "gui/$(id -u)/$PW_LABEL" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/$PW_LABEL.plist"
  systemctl --user disable --now pulsewatch-agent.service >/dev/null 2>&1 || true
  rm -f "$HOME/.config/systemd/user/pulsewatch-agent.service"
  if [ -f "$PW_DIR/watcher.pid" ]; then kill "$(cat "$PW_DIR/watcher.pid")" 2>/dev/null || true; rm -f "$PW_DIR/watcher.pid"; fi
}

say "PulseWatch agent setup → ${cfg.url} (${mode})"
command -v python3 >/dev/null 2>&1 || die "python3 is required (3.8 or newer)"
command -v curl >/dev/null 2>&1 || die "curl is required (the agent uses it to talk to PulseWatch)"
if ! command -v ${sq(bin)} >/dev/null 2>&1 && [ ! -x ${sq(bin)} ]; then
  die "'${bin.replace(/'/g, "")}' was not found on this machine. Install it first: ${install}. Then run this setup again."
fi
ok "agent CLI: $(command -v ${sq(bin)} || echo ${sq(bin)})"

umask 077
mkdir -p "$PW_DIR"
chmod 700 "$PW_DIR"
cd "$PW_DIR"
${inputs.certPem ? `${heredoc("pulsewatch-cert.pem", inputs.certPem, "PW_EOF_CERT")}\nok "PulseWatch certificate saved${inputs.fingerprint ? ` (SHA-256 ${inputs.fingerprint.slice(0, 23)}…)` : ""}"` : "# TLS is off on this PulseWatch: no certificate needed"}
${heredoc("pw_watch.py", inputs.watcher, "PW_EOF_WATCHER")}
${heredoc("watch.env", env, "PW_EOF_ENV")}
chmod 600 watch.env
ok "watcher and config written to $PW_DIR"

say "Checking network, certificate, token and agent CLI"
python3 pw_watch.py --env watch.env --check || die "Setup stopped: fix the ✗ items above, then run this setup again."
PY="$(command -v python3)"

cat > uninstall.sh <<PW_EOF_UNINSTALL
#!/usr/bin/env bash
# Removes the PulseWatch watcher (schedule, service and $PW_DIR)
$(declare -f remove_cron remove_service)
PW_DIR="$PW_DIR"; PW_LABEL="$PW_LABEL"
remove_cron; remove_service
rm -rf "$PW_DIR"
echo "PulseWatch watcher removed."
PW_EOF_UNINSTALL
chmod 700 uninstall.sh
${cfg.service === "cron" ? cronSection(cfg) : cfg.service === "service" ? serviceSection(name) : manualSection(cfg)}
echo "    uninstall:  bash \"$PW_DIR/uninstall.sh\""
ok "Done. PulseWatch shows \"Agent online (${quietName})\" after the first check; queue a symbol with AInalyze to try it."
}
main "$@"
`;
}

/**
 * The whole setup as ONE paste-able command: gzip + base64 in a heredoc with short lines (safe to paste into bash or
 * zsh, also over SSH), decoded to a private temp file, run, and deleted.
 */
export function pasteCommand(script: string) {
  const b64 = zlib.gzipSync(Buffer.from(script, "utf8"), { level: 9 }).toString("base64").replace(/.{1,76}/g, "$&\n");
  return [
    "# PulseWatch agent setup: paste into a terminal ON THE AGENT MACHINE (contains your agent token)",
    "PW_SETUP=$(mktemp) && base64 --decode <<'PW_SETUP_B64' | gunzip > \"$PW_SETUP\" && bash \"$PW_SETUP\"; rm -f \"$PW_SETUP\"",
    b64 + "PW_SETUP_B64",
  ].join("\n");
}

// ───────────── single-use links:  curl … | bash ─────────────
const LINK_TTL_MS = 15 * 60_000;
const links = new Map<string, { script: string; expires: number }>();

export function createLink(script: string) {
  const now = Date.now();
  for (const [code, entry] of links) if (entry.expires < now) links.delete(code);
  const code = crypto.randomBytes(24).toString("base64url");
  links.set(code, { script, expires: now + LINK_TTL_MS });
  return { code, expiresAt: now + LINK_TTL_MS };
}

/** The script, once. The code is deleted on first use and after 15 minutes. */
export function redeemLink(code: string) {
  const entry = links.get(code);
  links.delete(code);
  return entry && entry.expires > Date.now() ? entry.script : null;
}

/** curl's --pinnedpubkey value: sha256 of the certificate's public key (works together with -k for self-signed certs). */
export function pinnedPubkey(certPem: string) {
  const spki = new crypto.X509Certificate(certPem).publicKey.export({ type: "spki", format: "der" });
  return `sha256//${crypto.createHash("sha256").update(spki).digest("base64")}`;
}

export function linkCommand(url: string, code: string, certPem: string | null) {
  const target = `${url}/setup/agent/${code}`;
  return certPem
    ? `curl -fsS -k --pinnedpubkey '${pinnedPubkey(certPem)}' ${target} | bash`
    : `curl -fsS ${target} | bash`;
}

export function readWatcherSource() {
  const file = new URL("../agent/pw_watch.py", import.meta.url);
  if (!fs.existsSync(file)) throw Object.assign(new Error("Watcher script not bundled in this build"), { statusCode: 500 });
  return fs.readFileSync(file, "utf8");
}
