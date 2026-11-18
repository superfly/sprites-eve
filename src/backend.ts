import type { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";
import { APIError, SpritesClient, type NetworkPolicy } from "@fly/sprites";

/** The part of a running Sprite command the connection uses. `SpriteCommand` satisfies it. */
export interface SpriteProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  kill(signal?: string): void;
  close(): void;
}

/**
 * Everything the provider needs from the Sprites API, behind one seam so the
 * lifecycle can be tested without a network. It has no file operations: the
 * connection does those over `spawn`, because the filesystem API differs
 * between Sprite runtimes and exec does not.
 */
export interface SpritesBackend {
  /** Creates the Sprite, or reports that one with this name already exists. */
  create(name: string): Promise<"created" | "exists">;
  exists(name: string): Promise<boolean>;
  /** Succeeds when the Sprite is already gone. */
  destroy(name: string): Promise<void>;
  spawn(
    name: string,
    file: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): SpriteProcess;
  setNetworkPolicy(name: string, policy: NetworkPolicy): Promise<void>;
  /** The id of the checkpoint whose comment is `comment`, or `null`. */
  findCheckpoint(name: string, comment: string): Promise<string | null>;
  /** Checkpoints the Sprite's filesystem under `comment` and returns the checkpoint id. */
  checkpoint(name: string, comment: string): Promise<string>;
  /** Creates `target` from a checkpoint of `source`. Provider-backed Sprites only. */
  fork(source: string, checkpointId: string, target: string): Promise<void>;
  /**
   * Suspends compute and keeps memory and files. Leaves a Sprite that is
   * already suspended or paused as it is, and succeeds when the Sprite is
   * gone or being deleted. Provider-backed Sprites only.
   */
  suspend(name: string, signal?: AbortSignal): Promise<void>;
}

export interface SpritesBackendOptions {
  readonly token: string;
  readonly baseURL?: string;
}

const NAME_BEING_DELETED_RETRIES = 30;
const NAME_BEING_DELETED_DELAY_MS = 2_000;
const CREATE_SERVER_ERROR_RETRIES = 3;

/** The Sprites API through `@fly/sprites`, plus raw calls for what the SDK doesn't wrap yet. */
export function createSpritesBackend(options: SpritesBackendOptions): SpritesBackend {
  const client = new SpritesClient(
    options.token,
    options.baseURL === undefined ? {} : { baseURL: options.baseURL },
  );

  const spriteURL = (name: string, path: string) =>
    `${client.baseURL}/v1/sprites/${encodeURIComponent(name)}${path}`;

  // fork and suspend answer with an NDJSON event stream whose last event is
  // the outcome; an `error` event carries a `reason`, or an `error` object
  // with a `message`, such as `sprite_deleted` for a Sprite being deleted.
  async function postEvents(name: string, path: string, body: unknown, signal?: AbortSignal): Promise<void> {
    const response = await fetch(spriteURL(name, path), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${client.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new SpritesOperationError(
        `Sprites ${path} failed for "${name}" (status ${response.status}): ${text.slice(0, 500)}`,
        response.status,
      );
    }
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let event: { type?: unknown; reason?: unknown; error?: { code?: unknown; message?: unknown } };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        continue;
      }
      if (event.type === "error") {
        const reason = String(event.reason ?? event.error?.message);
        const code = typeof event.error?.code === "string" ? event.error.code : undefined;
        throw new SpritesOperationError(
          `Sprites ${path} failed for "${name}": ${reason}`,
          response.status,
          reason,
          code,
        );
      }
    }
  }

  const backend: SpritesBackend = {
    async create(name) {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await client.createSprite(name);
          return "created";
        } catch (error) {
          const status = statusOf(error);
          // Creating by name is an upsert here, so a server error is safe to
          // retry: a create that did land answers 409 next time.
          if (status !== undefined && status >= 500 && attempt < CREATE_SERVER_ERROR_RETRIES) {
            await new Promise((resolve) => setTimeout(resolve, NAME_BEING_DELETED_DELAY_MS));
            continue;
          }
          if (status !== 409) throw error;
          if (await backend.exists(name)) return "exists";
          // A 409 for a name that doesn't resolve is one still being deleted.
          if (attempt >= NAME_BEING_DELETED_RETRIES) throw error;
          await new Promise((resolve) => setTimeout(resolve, NAME_BEING_DELETED_DELAY_MS));
        }
      }
    },

    async exists(name) {
      try {
        await client.getSprite(name);
        return true;
      } catch (error) {
        if (statusOf(error) === 404) return false;
        throw error;
      }
    },

    async destroy(name) {
      try {
        await client.deleteSprite(name);
      } catch (error) {
        if (statusOf(error) !== 404) throw error;
      }
    },

    spawn(name, file, args, { cwd, env }) {
      return client.sprite(name).spawn(file, [...args], { cwd, env: { ...env } });
    },

    async setNetworkPolicy(name, policy) {
      // Not the SDK's updateNetworkPolicy: it accepts only 204, and
      // provider-backed Sprites answer 200 with the stored policy.
      const response = await fetch(spriteURL(name, "/policy/network"), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${client.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(policy),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new SpritesOperationError(
          `Could not set the network policy of Sprite "${name}" (status ${response.status}): ${text.slice(0, 500)}`,
          response.status,
        );
      }
      await response.body?.cancel();
    },

    async findCheckpoint(name, comment) {
      const checkpoints = await client.sprite(name).listCheckpoints();
      return checkpoints.find((checkpoint) => checkpoint.comment === comment)?.id ?? null;
    },

    async checkpoint(name, comment) {
      const stream = await client.sprite(name).createCheckpoint(comment);
      await stream.processAll((message) => {
        if (message.type === "error") {
          throw new Error(`Checkpoint of Sprite "${name}" failed: ${JSON.stringify(message)}`);
        }
      });
      const id = await backend.findCheckpoint(name, comment);
      if (id === null) {
        throw new Error(`Checkpoint of Sprite "${name}" finished, but no checkpoint "${comment}" is listed.`);
      }
      return id;
    },

    async fork(source, checkpointId, target) {
      await postEvents(source, "/fork", { id: checkpointId, new_sprite_name: target });
    },

    async suspend(name, signal) {
      try {
        await postEvents(name, "/suspend", {}, signal);
      } catch (error) {
        // A missing Sprite answers 404. One still being deleted answers 200
        // with a `sprite_deleted` event, while GET goes on finding it.
        const deleted = error instanceof SpritesOperationError && error.code === "sprite_deleted";
        if (!deleted && statusOf(error) !== 404) throw error;
      }
    },
  };

  return backend;
}

/** A failed fork or suspend, with the HTTP status and the API's `reason` and `code` when it gave them. */
export class SpritesOperationError extends Error {
  readonly status: number;
  readonly reason: string | undefined;
  readonly code: string | undefined;

  constructor(message: string, status: number, reason?: string, code?: string) {
    super(message);
    this.name = "SpritesOperationError";
    this.status = status;
    this.reason = reason;
    this.code = code;
  }
}

function statusOf(error: unknown): number | undefined {
  if (error instanceof APIError) return error.statusCode;
  if (error instanceof SpritesOperationError) return error.status;
  // The SDK falls back to a plain Error that names the status.
  const match = error instanceof Error ? /\(status (\d{3})\)/.exec(error.message) : null;
  return match === null ? undefined : Number(match[1]);
}
