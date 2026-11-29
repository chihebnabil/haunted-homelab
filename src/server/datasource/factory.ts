import type { Clock } from "../../shared/types.js";
import type { Config } from "../config/schema.js";
import type { Logger } from "../logging/logger.js";
import { DockerSource } from "./docker/DockerSource.js";
import { SimulatorSource } from "./simulator/SimulatorSource.js";
import type { DataSource } from "./types.js";

/** Builds the configured data source. The simulator stays the default so the demo runs anywhere. */
export function createDataSource(config: Config, clock: Clock, logger: Logger): DataSource {
  switch (config.dataSource) {
    case "simulator":
      return new SimulatorSource(config.simulator.seed, clock);
    case "docker":
      logger.info({ endpoint: config.docker.endpoint }, "using the Docker data source");
      return new DockerSource({ endpoint: config.docker.endpoint });
  }
}
