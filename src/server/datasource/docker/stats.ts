/**
 * Pure conversions from Docker's container stats JSON (design: DockerSource, CPU and memory).
 * Docker CPU percent is per core, so it can reach 100 x the number of cores.
 */

import type { ContainerState } from "../../../shared/types.js";

/** The subset of `GET /containers/{id}/stats?stream=false` this app reads. */
export interface DockerStats {
  cpu_stats: CpuStats;
  precpu_stats: CpuStats;
  memory_stats: {
    usage?: number;
    stats?: { inactive_file?: number; total_inactive_file?: number; cache?: number };
  };
}

interface CpuStats {
  cpu_usage: { total_usage: number; percpu_usage?: number[] };
  system_cpu_usage?: number;
  online_cpus?: number;
}

export function computeCpuPercent(s: DockerStats): number {
  const cpuDelta = s.cpu_stats.cpu_usage.total_usage - (s.precpu_stats.cpu_usage?.total_usage ?? 0);
  const sysDelta = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0);
  const cpus = s.cpu_stats.online_cpus ?? s.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
  return cpuDelta > 0 && sysDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
}

/** Usage minus page cache, matching what `docker stats` shows (cgroup v2, then v1 field names). */
export function computeMemoryBytes(s: DockerStats): number {
  const st = s.memory_stats.stats;
  const cache = st?.inactive_file ?? st?.total_inactive_file ?? st?.cache ?? 0;
  return Math.max(0, (s.memory_stats.usage ?? 0) - cache);
}

/**
 * Docker reports created, restarting, running, removing, paused, exited, or dead.
 * The two states this app does not model are shown as exited: neither container is serving.
 */
export function toContainerState(dockerState: string): ContainerState {
  switch (dockerState) {
    case "running":
    case "restarting":
    case "paused":
    case "created":
    case "exited":
      return dockerState;
    default:
      return "exited";
  }
}
