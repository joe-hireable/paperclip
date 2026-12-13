import { readFileSync } from "node:fs";
import os from "node:os";

let cachedAvailableMb: number | null = null;
let cachedAt = 0;
const CACHE_TTL_MS = 3_000;

let lastLoggedEpisode = 0;
const LOG_DEDUP_MS = 60_000;

/**
 * Read MemAvailable from /proc/meminfo (Linux/WSL) with a short cache.
 * Falls back to os.freemem() on non-Linux.
 */
export function getAvailableMemoryMb(): number {
  const now = Date.now();
  if (cachedAvailableMb !== null && now - cachedAt < CACHE_TTL_MS) {
    return cachedAvailableMb;
  }
  let mb: number;
  try {
    const content = readFileSync("/proc/meminfo", "utf8");
    const match = content.match(/MemAvailable:\s+(\d+)\s+kB/);
    mb = match ? Math.floor(Number(match[1]) / 1024) : Math.floor(os.freemem() / (1024 * 1024));
  } catch {
    mb = Math.floor(os.freemem() / (1024 * 1024));
  }
  cachedAvailableMb = mb;
  cachedAt = now;
  return mb;
}

export interface MemoryGuardConfig {
  minFreeMemoryMb: number;
}

export function readMemoryGuardConfig(): MemoryGuardConfig | null {
  const envValue = process.env.PAPERCLIP_MIN_AVAILABLE_MEMORY_MB;
  if (!envValue) return null;
  const parsed = Number(envValue);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return { minFreeMemoryMb: parsed };
}

/**
 * Returns true when the host has enough free memory to start a local run.
 * Logs one event per low-memory episode (not per tick).
 */
export function assertHostMemoryHeadroom(
  logger: { warn: (obj: Record<string, unknown>, msg: string) => void },
): boolean {
  const config = readMemoryGuardConfig();
  if (!config) return true;

  const available = getAvailableMemoryMb();
  if (available >= config.minFreeMemoryMb) {
    lastLoggedEpisode = 0;
    return true;
  }

  const now = Date.now();
  if (!lastLoggedEpisode || now - lastLoggedEpisode > LOG_DEDUP_MS) {
    logger.warn(
      { availableMb: available, thresholdMb: config.minFreeMemoryMb },
      "host memory below threshold; queued runs will wait",
    );
    lastLoggedEpisode = now;
  }
  return false;
}
