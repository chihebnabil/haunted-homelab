/**
 * Maps a configured Docker endpoint URL to dockerode connection options (design: DockerSource).
 *
 * Every connection field is set explicitly, including `undefined`, because docker-modem merges
 * its own defaults from DOCKER_HOST first. Without this, a DOCKER_HOST in the environment could
 * silently override the configured endpoint.
 */

import type { DockerOptions } from "dockerode";

export interface EndpointEnv {
  /** Path of the SSH agent socket, used for `ssh://` endpoints. */
  SSH_AUTH_SOCK?: string | undefined;
}

export function dockerOptionsFor(endpoint: string, env: EndpointEnv = {}): DockerOptions {
  if (endpoint.startsWith("unix://")) {
    return socketOptions(endpoint.slice("unix://".length) || "/var/run/docker.sock");
  }
  if (endpoint.startsWith("npipe://")) {
    return socketOptions(endpoint.slice("npipe://".length) || "//./pipe/docker_engine");
  }

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`Invalid Docker endpoint: ${endpoint}`);
  }
  if (url.hostname === "") throw new Error(`Docker endpoint has no host: ${endpoint}`);

  switch (url.protocol) {
    case "tcp:":
    case "http:":
      return remoteOptions(url.hostname, url.port || "2375", "http");
    case "https:":
      return remoteOptions(url.hostname, url.port || "2376", "https");
    case "ssh:":
      return {
        ...remoteOptions(url.hostname, url.port || "22", "ssh"),
        username: url.username === "" ? undefined : decodeURIComponent(url.username),
        sshOptions: env.SSH_AUTH_SOCK === undefined ? {} : { agent: env.SSH_AUTH_SOCK },
      };
    default:
      throw new Error(`Unsupported Docker endpoint scheme: ${url.protocol}`);
  }
}

function socketOptions(socketPath: string): DockerOptions {
  return { socketPath, host: undefined, port: undefined, protocol: undefined };
}

function remoteOptions(host: string, port: string, protocol: "http" | "https" | "ssh"): DockerOptions {
  // IPv6 literals arrive bracketed from URL.hostname; Node's http client wants them bare.
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return { socketPath: undefined, host: bare, port: Number(port), protocol };
}
