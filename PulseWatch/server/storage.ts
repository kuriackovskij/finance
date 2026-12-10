/**
 * Where does PulseWatch keep its data, and will it survive re-creating the container?
 * Detected from /proc/self/mountinfo so the UI can warn loudly if the data directory is ephemeral.
 */
import fs from "node:fs";
import path from "node:path";
import { config, paths } from "./config.ts";

export type StorageKind = "host-folder" | "named-volume" | "anonymous-volume" | "container-layer" | "local-disk";
export type StorageInfo = {
  dataDir: string; kind: StorageKind; persistent: boolean; detail: string; source: string | null;
  dbBytes: number; backups: number; lastBackupAt: number | null; lastBackupFile: string | null;
};

const inContainer = () => fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");

/** Parses mountinfo and returns the mount covering `dir` (longest mount-point prefix). */
export function mountFor(dir: string, mountinfo: string) {
  const unescape = (value: string) => value.replace(/\\(\d{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
  let best: { mountPoint: string; root: string; fsType: string; source: string } | null = null;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (!left || !right) continue;
    const fields = left.split(" "); const [fsType, source] = right.split(" ");
    const mountPoint = unescape(fields[4] || ""); const root = unescape(fields[3] || "");
    const covers = dir === mountPoint || dir.startsWith(mountPoint.endsWith("/") ? mountPoint : `${mountPoint}/`) || mountPoint === "/";
    if (covers && (!best || mountPoint.length > best.mountPoint.length)) best = { mountPoint, root, fsType, source };
  }
  return best;
}

export function classifyStorage(dir: string, mountinfo: string | null, container: boolean): Pick<StorageInfo, "kind" | "persistent" | "detail" | "source"> {
  if (!container) return { kind: "local-disk", persistent: true, detail: `Local folder ${dir}`, source: null };
  const mount = mountinfo ? mountFor(dir, mountinfo) : null;
  if (!mount || mount.mountPoint === "/") {
    return { kind: "container-layer", persistent: false, source: null, detail: "Data is inside the container's writable layer — it is LOST when the container is re-created. Mount a host folder or volume on /data." };
  }
  const volume = /\/volumes\/([^/]+)\/_data$/.exec(mount.root);
  if (volume && /^[0-9a-f]{64}$/.test(volume[1])) {
    return { kind: "anonymous-volume", persistent: false, source: volume[1].slice(0, 12), detail: "Anonymous Docker volume — easily lost (docker compose down -v, docker rm -v, volume prune). Use the ./data host folder from docker-compose.yml." };
  }
  if (volume) return { kind: "named-volume", persistent: true, source: volume[1], detail: `Docker volume "${volume[1]}" — survives re-creating the container, but is removed by "docker compose down -v" or "docker volume prune -a".` };
  return { kind: "host-folder", persistent: true, source: mount.root, detail: "Host folder mounted on /data — survives re-creating, rebuilding and removing the container (also \"down -v\"). Copy the folder to move or back up everything." };
}

export function storageInfo(): StorageInfo {
  let mountinfo: string | null = null;
  try { mountinfo = fs.readFileSync("/proc/self/mountinfo", "utf8"); } catch { /* not Linux */ }
  const base = classifyStorage(config.dataDir, mountinfo, inContainer());
  let dbBytes = 0;
  for (const suffix of ["", "-wal"]) { try { dbBytes += fs.statSync(`${paths.db}${suffix}`).size; } catch { /* missing */ } }
  let backups: string[] = [];
  try { backups = fs.readdirSync(paths.backups).filter(name => name.endsWith(".sqlite")).sort(); } catch { /* none yet */ }
  const lastFile = backups.at(-1) ?? null;
  const lastBackupAt = lastFile ? fs.statSync(path.join(paths.backups, lastFile)).mtimeMs : null;
  return { dataDir: config.dataDir, ...base, dbBytes, backups: backups.length, lastBackupAt, lastBackupFile: lastFile };
}
