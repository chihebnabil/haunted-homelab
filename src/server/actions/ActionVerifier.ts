/**
 * Re-checks a container after a confirmed action ran, so the ghost reports what the machine
 * actually did instead of assuming the action worked.
 *
 * A restart counts as recovered once the container reports `running` on `settleChecks`
 * consecutive reads. That catches a container that starts and then crashes straight away.
 * A stop counts as done once the container reports `exited`. Reads only; this module never
 * runs actions.
 */

import type { ActionKind, ContainerState } from "../../shared/types.js";
import type { DataSource } from "../datasource/types.js";

export type VerifyOutcome =
  /** The container reached the expected state. */
  | { kind: "confirmed"; state: ContainerState; elapsedMs: number }
  /** The deadline passed first. `state` is the last state seen, or undefined if the container vanished. */
  | { kind: "unconfirmed"; state: ContainerState | undefined; elapsedMs: number }
  /** The data source could not be read. */
  | { kind: "unreachable"; error: string; elapsedMs: number };

export interface VerifyOptions {
  /** Give up after this long. */
  timeoutMs: number;
  /** Delay between reads. */
  intervalMs: number;
  /** Consecutive `running` reads needed after a restart. */
  settleChecks: number;
}

export const DEFAULT_VERIFY_OPTIONS: VerifyOptions = { timeoutMs: 20_000, intervalMs: 1_500, settleChecks: 2 };

export function expectedState(action: ActionKind): ContainerState {
  return action === "restart" ? "running" : "exited";
}

export interface ActionVerifierDeps {
  ds: Pick<DataSource, "listContainers">;
  now: () => number;
  options?: Partial<VerifyOptions>;
  /** Defaults to a timer. Tests pass an instant sleep. */
  sleep?: (ms: number) => Promise<void>;
}

export class ActionVerifier {
  readonly #ds: Pick<DataSource, "listContainers">;
  readonly #now: () => number;
  readonly #options: VerifyOptions;
  readonly #sleep: (ms: number) => Promise<void>;
  #stopped = false;

  constructor(deps: ActionVerifierDeps) {
    this.#ds = deps.ds;
    this.#now = deps.now;
    this.#options = { ...DEFAULT_VERIFY_OPTIONS, ...deps.options };
    this.#sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()));
  }

  /** Stops checks in flight at their next read (used on shutdown). They resolve as unconfirmed. */
  stop(): void {
    this.#stopped = true;
  }

  async verify(p: { action: ActionKind; container: string }): Promise<VerifyOutcome> {
    const { timeoutMs, intervalMs } = this.#options;
    const settle = p.action === "restart" ? Math.max(1, this.#options.settleChecks) : 1;
    const want = expectedState(p.action);
    const start = this.#now();
    // Bounded by read count, not wall time, so a slow or fake clock cannot loop forever.
    const attempts = Math.max(settle, Math.floor(timeoutMs / intervalMs) + 1);
    let streak = 0;
    let last: ContainerState | undefined;

    for (let attempt = 1; ; attempt++) {
      if (this.#stopped) return { kind: "unconfirmed", state: last, elapsedMs: this.#now() - start };
      try {
        const containers = await this.#ds.listContainers();
        last = containers.find((c) => c.name === p.container)?.state;
      } catch (err) {
        return { kind: "unreachable", error: err instanceof Error ? err.message : String(err), elapsedMs: this.#now() - start };
      }

      streak = last === want ? streak + 1 : 0;
      const elapsedMs = this.#now() - start;
      if (streak >= settle) return { kind: "confirmed", state: want, elapsedMs };
      if (attempt >= attempts) return { kind: "unconfirmed", state: last, elapsedMs };
      await this.#sleep(intervalMs);
    }
  }
}
