import { describe, expect, it, vi } from "vitest";
import {
  DockerSource,
  type DockerClient,
  type DockerContainerHandle,
} from "../../../../src/server/datasource/docker/DockerSource.js";
import { dockerOptionsFor } from "../../../../src/server/datasource/docker/endpoint.js";
import { computeCpuPercent, computeMemoryBytes, type DockerStats } from "../../../../src/server/datasource/docker/stats.js";
import {
  ContainerNotFoundError,
  DataSourceActionError,
  DataSourceUnavailableError,
} from "../../../../src/server/datasource/types.js";
import type { HostMetrics } from "../../../../src/shared/types.js";

const ENDPOINT = "unix:///var/run/docker.sock";
const MiB = 1024 ** 2;

const stats = (cpu: number, preCpu: number, sys: number, preSys: number, usage: number, cache: number): DockerStats => ({
  cpu_stats: { cpu_usage: { total_usage: cpu }, system_cpu_usage: sys, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: preCpu }, system_cpu_usage: preSys },
  memory_stats: { usage, stats: { inactive_file: cache } },
});

function dockerError(statusCode: number, message: string): Error {
  return Object.assign(new Error(`(HTTP code ${statusCode}) - ${message}`), { statusCode, json: { message } });
}

function handle(overrides: Partial<DockerContainerHandle> = {}): DockerContainerHandle {
  return {
    stats: async () => stats(200, 100, 2000, 1000, 600 * MiB, 88 * MiB),
    inspect: async () => ({ Config: { Tty: false } }),
    logs: async () => Buffer.alloc(0),
    restart: async () => undefined,
    stop: async () => undefined,
    ...overrides,
  };
}

function client(containers: Record<string, DockerContainerHandle>, list?: DockerClient["listContainers"]): DockerClient {
  return {
    listContainers:
      list ??
      (async () => [
        { Id: "aaaaaaaaaaaaaaaa", Names: ["/plex"], State: "running" },
        { Id: "bbbbbbbbbbbbbbbb", Names: ["/pihole"], State: "exited" },
        { Id: "cccccccccccccccc", Names: [], State: "dead" },
      ]),
    getContainer: (id) => {
      const h = containers[id];
      if (h !== undefined) return h;
      const missing = async () => {
        throw dockerError(404, `No such container: ${id}`);
      };
      return handle({ stats: missing, inspect: missing, logs: missing, restart: missing, stop: missing });
    },
  };
}

const host: HostMetrics = { cpuPercent: 5, memoryUsedBytes: 1, memoryTotalBytes: 2, filesystems: [] };

describe("DockerSource", () => {
  it("lists every container, strips the leading slash, and reads stats only for running ones", async () => {
    const plexStats = vi.fn(handle().stats);
    const piholeStats = vi.fn(handle().stats);
    const source = new DockerSource({
      endpoint: ENDPOINT,
      client: client({ aaaaaaaaaaaaaaaa: handle({ stats: plexStats }), bbbbbbbbbbbbbbbb: handle({ stats: piholeStats }) }),
      readHost: async () => host,
    });

    expect(await source.listContainers()).toEqual([
      { name: "cccccccccccc", state: "exited", cpuPercent: 0, memoryBytes: 0 },
      { name: "pihole", state: "exited", cpuPercent: 0, memoryBytes: 0 },
      { name: "plex", state: "running", cpuPercent: 40, memoryBytes: 512 * MiB },
    ]);
    expect(plexStats).toHaveBeenCalledOnce();
    expect(piholeStats).not.toHaveBeenCalled();
    expect(await source.readHostMetrics()).toBe(host);
  });

  it("reports zero usage for a container that stops between the list and the stats call", async () => {
    const source = new DockerSource({
      endpoint: ENDPOINT,
      client: client({ aaaaaaaaaaaaaaaa: handle({ stats: async () => Promise.reject(dockerError(409, "not running")) }) }),
    });
    expect((await source.listContainers()).find((c) => c.name === "plex")).toEqual({
      name: "plex",
      state: "running",
      cpuPercent: 0,
      memoryBytes: 0,
    });
  });

  it("demultiplexes logs for containers without a TTY", async () => {
    const payload = Buffer.from("2025-10-31T23:00:00Z boo\n", "utf8");
    const header = Buffer.from([2, 0, 0, 0, 0, 0, 0, payload.length]);
    const logs = vi.fn(async () => Buffer.concat([header, payload]));
    const source = new DockerSource({ endpoint: ENDPOINT, client: client({ plex: handle({ logs }) }) });

    expect(await source.readLogs("plex", 50)).toEqual([
      { timestamp: "2025-10-31T23:00:00.000Z", text: "boo", stream: "stderr" },
    ]);
    expect(logs).toHaveBeenCalledWith({ stdout: true, stderr: true, timestamps: true, tail: 50, follow: false });
  });

  it("runs restart and stop on the named container and passes Docker's error text through", async () => {
    const restart = vi.fn(async () => undefined);
    const stop = vi.fn(async () => Promise.reject(dockerError(500, "container is locked")));
    const source = new DockerSource({ endpoint: ENDPOINT, client: client({ plex: handle({ restart, stop }) }) });

    await source.restart("plex");
    expect(restart).toHaveBeenCalledOnce();
    const err = await source.stop("plex").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataSourceActionError);
    expect((err as Error).message).toBe("container is locked");
  });

  it("maps 404 to ContainerNotFoundError naming the container", async () => {
    const source = new DockerSource({ endpoint: ENDPOINT, client: client({}) });
    await expect(source.restart("ghost")).rejects.toEqual(new ContainerNotFoundError("ghost"));
    await expect(source.readLogs("ghost", 10)).rejects.toBeInstanceOf(ContainerNotFoundError);
  });

  it("maps socket errors to DataSourceUnavailableError naming the endpoint", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    const source = new DockerSource({
      endpoint: ENDPOINT,
      client: client({ plex: handle({ restart: async () => Promise.reject(refused) }) }, async () => Promise.reject(refused)),
    });
    const err = await source.listContainers().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DataSourceUnavailableError);
    expect((err as Error).message).toBe(`Data source unavailable at ${ENDPOINT}`);
    await expect(source.restart("plex")).rejects.toBeInstanceOf(DataSourceUnavailableError);
  });
});

describe("Docker stats", () => {
  it("computes per-core CPU percent and returns 0 for zero deltas", () => {
    expect(computeCpuPercent(stats(200, 100, 2000, 1000, 0, 0))).toBe(40);
    expect(computeCpuPercent(stats(100, 100, 2000, 1000, 0, 0))).toBe(0);
    expect(computeCpuPercent(stats(200, 100, 1000, 1000, 0, 0))).toBe(0);
  });

  it("subtracts page cache from memory usage and never goes negative", () => {
    expect(computeMemoryBytes(stats(0, 0, 0, 0, 100, 30))).toBe(70);
    expect(computeMemoryBytes(stats(0, 0, 0, 0, 10, 30))).toBe(0);
  });
});

describe("dockerOptionsFor", () => {
  it("maps sockets, TCP, HTTPS, and SSH endpoints", () => {
    expect(dockerOptionsFor("unix:///run/user/1000/docker.sock")).toMatchObject({
      socketPath: "/run/user/1000/docker.sock",
      host: undefined,
    });
    expect(dockerOptionsFor("npipe:////./pipe/docker_engine")).toMatchObject({ socketPath: "//./pipe/docker_engine" });
    expect(dockerOptionsFor("tcp://192.168.1.10:2375")).toMatchObject({
      socketPath: undefined,
      host: "192.168.1.10",
      port: 2375,
      protocol: "http",
    });
    expect(dockerOptionsFor("https://docker.lan")).toMatchObject({ host: "docker.lan", port: 2376, protocol: "https" });
    expect(dockerOptionsFor("ssh://pi@nas.lan:2222", { SSH_AUTH_SOCK: "/tmp/agent.sock" })).toMatchObject({
      host: "nas.lan",
      port: 2222,
      protocol: "ssh",
      username: "pi",
      sshOptions: { agent: "/tmp/agent.sock" },
    });
  });

  it("rejects endpoints without a host", () => {
    expect(() => dockerOptionsFor("tcp://")).toThrow();
  });
});
