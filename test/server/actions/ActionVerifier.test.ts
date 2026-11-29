import { describe, expect, it } from "vitest";
import { ActionVerifier } from "../../../src/server/actions/ActionVerifier.js";
import { verificationReply } from "../../../src/server/agent/replyTemplates.js";
import type { ContainerInfo, ContainerState } from "../../../src/shared/types.js";

/** A data source that reports `states` for plex, one per read, repeating the last one. */
function verifierFor(states: (ContainerState | undefined)[], options = {}) {
  let reads = 0;
  let now = 0;
  const ds = {
    listContainers: async (): Promise<ContainerInfo[]> => {
      const state = states[Math.min(reads++, states.length - 1)];
      return state === undefined ? [] : [{ name: "plex", state, cpuPercent: 0, memoryBytes: 0 }];
    },
  };
  const verifier = new ActionVerifier({
    ds,
    now: () => now,
    options: { intervalMs: 1000, timeoutMs: 5000, settleChecks: 2, ...options },
    sleep: async (ms) => {
      now += ms;
    },
  });
  return { verifier, reads: () => reads };
}

describe("ActionVerifier", () => {
  it("confirms a restart only after consecutive running reads", async () => {
    const { verifier, reads } = verifierFor(["restarting", "running", "running"]);
    expect(await verifier.verify({ action: "restart", container: "plex" })).toEqual({
      kind: "confirmed",
      state: "running",
      elapsedMs: 2000,
    });
    expect(reads()).toBe(3);
  });

  it("does not confirm a restart that crashes straight after starting", async () => {
    const { verifier } = verifierFor(["running", "exited"]);
    expect(await verifier.verify({ action: "restart", container: "plex" })).toEqual({
      kind: "unconfirmed",
      state: "exited",
      elapsedMs: 5000,
    });
  });

  it("confirms a stop on the first exited read", async () => {
    const { verifier, reads } = verifierFor(["exited"]);
    expect((await verifier.verify({ action: "stop", container: "plex" })).kind).toBe("confirmed");
    expect(reads()).toBe(1);
  });

  it("reports a vanished container and an unreadable data source", async () => {
    const { verifier } = verifierFor([undefined]);
    expect(await verifier.verify({ action: "restart", container: "plex" })).toMatchObject({
      kind: "unconfirmed",
      state: undefined,
    });

    const broken = new ActionVerifier({
      ds: { listContainers: async () => Promise.reject(new Error("Data source unavailable at unix:///x")) },
      now: () => 0,
    });
    expect(await broken.verify({ action: "stop", container: "plex" })).toEqual({
      kind: "unreachable",
      error: "Data source unavailable at unix:///x",
      elapsedMs: 0,
    });
  });
});

describe("verificationReply", () => {
  const p = { action: "restart" as const, container: "plex" };

  it("announces recovery, a failed recovery, and an unverifiable result", () => {
    expect(verificationReply(p, { kind: "confirmed", state: "running", elapsedMs: 3000 })).toContain("plex walks again");
    const failed = verificationReply(p, { kind: "unconfirmed", state: "exited", elapsedMs: 20_000 });
    expect(failed).toContain("20 seconds");
    expect(failed).toContain("still reports exited, not running");
    expect(verificationReply(p, { kind: "unreachable", error: "boom", elapsedMs: 0 })).toContain("The machine answered: boom");
    expect(verificationReply({ action: "stop", container: "plex" }, { kind: "confirmed", state: "exited", elapsedMs: 0 })).toContain(
      "exited",
    );
  });
});
