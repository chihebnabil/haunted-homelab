/**
 * Data_Source backed by a Docker Engine API (Requirements 2.1-2.6).
 *
 * Container data comes from the configured endpoint (local socket, TCP, or SSH). Host metrics
 * come from the machine this backend runs on via systeminformation. With a remote endpoint
 * the host panel therefore describes the backend's machine, not the remote Docker host.
 */

import Docker from "dockerode";
import si from "systeminformation";
import type { ContainerInfo, HostMetrics, LogLine } from "../../../shared/types.js";
import {
  ContainerNotFoundError,
  DataSourceActionError,
  DataSourceUnavailableError,
  type DataSource,
} from "../types.js";
import { dockerOptionsFor } from "./endpoint.js";
import { parseDockerLogs } from "./logs.js";
import { computeCpuPercent, computeMemoryBytes, toContainerState, type DockerStats } from "./stats.js";

/** Maximum parallel stats requests. Each one takes about a second while Docker samples CPU. */
export const STATS_CONCURRENCY = 8;

/** The part of dockerode this source uses, so tests can pass a fake. */
export interface DockerClient {
  listContainers(options: { all: boolean }): Promise<{ Id: string; Names?: string[]; State: string }[]>;
  getContainer(id: string): DockerContainerHandle;
}

export interface DockerContainerHandle {
  stats(options: { stream: false }): Promise<unknown>;
  inspect(): Promise<{ Config?: { Tty?: boolean } }>;
  logs(options: { stdout: true; stderr: true; timestamps: true; tail: number; follow: false }): Promise<Buffer | string>;
  restart(): Promise<unknown>;
  stop(): Promise<unknown>;
}

export interface DockerSourceOptions {
  endpoint: string;
  /** Defaults to a dockerode client for `endpoint`. */
  client?: DockerClient;
  /** Defaults to systeminformation readings of the local machine. */
  readHost?: () => Promise<HostMetrics>;
}

/** Socket and SSH failures that mean the endpoint cannot be reached (Requirement 2.5). */
const UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOENT",
  "EACCES",
  "EPERM",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

export class DockerSource implements DataSource {
  readonly kind = "docker" as const;

  readonly #endpoint: string;
  readonly #client: DockerClient;
  readonly #readHost: () => Promise<HostMetrics>;

  constructor(options: DockerSourceOptions) {
    this.#endpoint = options.endpoint;
    this.#client =
      options.client ??
      (new Docker(dockerOptionsFor(options.endpoint, { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK })) as unknown as DockerClient);
    this.#readHost = options.readHost ?? readLocalHostMetrics;
  }

  async listContainers(): Promise<ContainerInfo[]> {
    const listed = await this.#call(() => this.#client.listContainers({ all: true }));
    const containers = await mapLimit(listed, STATS_CONCURRENCY, async (c): Promise<ContainerInfo> => {
      const name = containerName(c);
      const state = toContainerState(c.State);
      if (state !== "running") return { name, state, cpuPercent: 0, memoryBytes: 0 };
      try {
        const stats = (await this.#client.getContainer(c.Id).stats({ stream: false })) as DockerStats;
        return { name, state, cpuPercent: computeCpuPercent(stats), memoryBytes: computeMemoryBytes(stats) };
      } catch (err) {
        if (isUnavailable(err)) throw new DataSourceUnavailableError(this.#endpoint, err);
        // The container stopped or vanished between the list and the stats call.
        return { name, state, cpuPercent: 0, memoryBytes: 0 };
      }
    });
    return containers.sort((a, b) => a.name.localeCompare(b.name));
  }

  async readLogs(name: string, maxLines: number): Promise<LogLine[]> {
    const container = this.#client.getContainer(name);
    const info = await this.#call(() => container.inspect(), name);
    const raw = await this.#call(
      () => container.logs({ stdout: true, stderr: true, timestamps: true, tail: Math.max(0, maxLines), follow: false }),
      name,
    );
    const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    return parseDockerLogs(buf, info.Config?.Tty === true, maxLines);
  }

  readHostMetrics(): Promise<HostMetrics> {
    return this.#readHost();
  }

  async restart(name: string): Promise<void> {
    await this.#action(name, (c) => c.restart());
  }

  async stop(name: string): Promise<void> {
    await this.#action(name, (c) => c.stop());
  }

  async #action(name: string, run: (c: DockerContainerHandle) => Promise<unknown>): Promise<void> {
    try {
      await run(this.#client.getContainer(name));
    } catch (err) {
      const mapped = this.#mapError(err, name);
      if (mapped instanceof DataSourceUnavailableError || mapped instanceof ContainerNotFoundError) throw mapped;
      throw new DataSourceActionError(dockerMessage(err), err);
    }
  }

  async #call<T>(fn: () => Promise<T>, name?: string): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.#mapError(err, name);
    }
  }

  #mapError(err: unknown, name?: string): unknown {
    if (isUnavailable(err)) return new DataSourceUnavailableError(this.#endpoint, err);
    if (name !== undefined && statusCode(err) === 404) return new ContainerNotFoundError(name);
    return err;
  }
}

function containerName(c: { Id: string; Names?: string[] }): string {
  const first = c.Names?.[0];
  return first === undefined || first.length === 0 ? c.Id.slice(0, 12) : first.replace(/^\//, "");
}

function statusCode(err: unknown): number | undefined {
  const code = (err as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === "number" ? code : undefined;
}

function isUnavailable(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; level?: unknown };
  if (typeof e.code === "string" && UNAVAILABLE_CODES.has(e.code)) return true;
  // ssh2 marks connection and authentication failures with a `level`.
  return e.level === "client-socket" || e.level === "client-authentication" || e.level === "client-timeout";
}

/** The Docker daemon's own error text when present, else the client error message. */
export function dockerMessage(err: unknown): string {
  const json = (err as { json?: unknown } | null)?.json;
  if (typeof json === "object" && json !== null) {
    const message = (json as { message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) return message.trim();
  }
  if (err instanceof Error && err.message.length > 0) return err.message;
  return String(err);
}

/** Runs `fn` over `items` with at most `limit` calls in flight, preserving order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

async function readLocalHostMetrics(): Promise<HostMetrics> {
  const [load, mem, filesystems] = await Promise.all([si.currentLoad(), si.mem(), si.fsSize()]);
  const seen = new Set<string>();
  return {
    cpuPercent: Number.isFinite(load.currentLoad) ? load.currentLoad : 0,
    memoryUsedBytes: mem.active,
    memoryTotalBytes: mem.total,
    filesystems: filesystems
      .filter((f) => f.size > 0 && !seen.has(f.mount) && seen.add(f.mount))
      .map((f) => ({ mount: f.mount, usedBytes: f.used, totalBytes: f.size })),
  };
}
