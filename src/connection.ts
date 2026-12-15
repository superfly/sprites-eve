import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import type { NetworkPolicy } from "@fly/sprites";
import type { SandboxNetworkPolicy, SandboxProcess } from "eve/sandbox";
import { SANDBOX_AGENT_ENV, type SandboxConnection } from "eve/sandbox/provider";
import type { SpritesBackend } from "./backend.ts";

/** What a Sprites sandbox adds to eve's sandbox session. */
export type SpritesExtensions = {
  /**
   * Replaces the Sprite's egress policy. Sprites filter by domain, so
   * `"allow-all"`, `"deny-all"` and `{ allow: [...domains] }` are accepted;
   * per-request rules and subnets throw.
   */
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

export interface ConnectOptions {
  readonly workspaceRoot: string;
  /** Environment-level variables, beneath each call's `env`. */
  readonly env: Readonly<Record<string, string>>;
  /** Suspend the Sprite on `stop()` instead of leaving it to pause when idle. */
  readonly suspendOnStop: boolean;
}

/**
 * A command travels in the exec request's URL, and provider-backed Sprites
 * cap one argument at 8 KiB. Longer scripts go through a file instead.
 */
const INLINE_COMMAND_BYTES = 4_096;
const MAX_BATCH_FILES = 256;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const STDIN_CHUNK_BYTES = 64 * 1024;
const MISSING_PATH_EXIT_CODE = 44;

// File operations run as commands. Exec behaves
// the same on every Sprite runtime and acts as the user the agent's own
// commands run as, so the agent can change what eve wrote. The filesystem API
// does neither: provider-backed Sprites have no read or delete, and write
// files as root.

/** Exits 44 for a path that does not exist; fails for a directory. */
export const READ_FILE_SCRIPT =
  `if [ ! -e "$EVE_PATH" ] && [ ! -L "$EVE_PATH" ]; then exit ${MISSING_PATH_EXIT_CODE}; fi; exec cat -- "$EVE_PATH"`;

/** Writes stdin to the path, creating its parent directories. */
export const WRITE_FILE_SCRIPT = 'mkdir -p -- "$(dirname -- "$EVE_PATH")" && cat > "$EVE_PATH"';

// One JSON line lists paths and byte counts, followed by the raw file bytes.
// Neither filenames nor contents enter the shell command or the exec URL.
// Match the UTF-8 paths used by single-file commands regardless of the Sprite locale.
const WRITE_BATCH_SCRIPT = `exec python3 -I -X utf8 -c '
import json, os, sys
stream = sys.stdin.buffer
for path, size in json.loads(stream.readline()):
    data = stream.read(size)
    if len(data) != size:
        sys.exit(f"Incomplete transfer for {path!r}")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "wb") as target:
        target.write(data)
'`;

/** `-d` lets a non-recursive remove take an empty directory, as well as a file. */
export const removePathScript = (options: { force: boolean; recursive: boolean }) =>
  `rm ${options.recursive ? "-r" : "-d"}${options.force ? " -f" : ""} -- "$EVE_PATH"`;

export function connect(
  backend: SpritesBackend,
  name: string,
  options: ConnectOptions,
): SandboxConnection<SpritesExtensions> {
  const spawn: SandboxConnection["spawn"] = async ({ command, env, workingDirectory, signal, stdin }) => {
    signal?.throwIfAborted();

    let script = command;
    if (Buffer.byteLength(command) > INLINE_COMMAND_BYTES) {
      const path = `/tmp/.eve-command-${randomUUID()}.sh`;
      await writeFile(path, new TextEncoder().encode(command), signal);
      script = `__eve_script=$(cat ${path}) && rm -f ${path} && eval "$__eve_script"`;
    }

    // Sprites have no sandbox-level environment a fork inherits reliably,
    // so the agent marker and the environment's variables ride on each call.
    const child = backend.spawn(name, "bash", ["-lc", script], {
      cwd: workingDirectory,
      env: { ...SANDBOX_AGENT_ENV, ...options.env, ...env },
    });

    // Adapted before anything can fail, so an error destroying these
    // streams reaches their readers rather than going unhandled.
    const stdout = readableToWeb(child.stdout);
    const stderr = readableToWeb(child.stderr);

    const exited = new Promise<{ exitCode: number }>((resolve, reject) => {
      child.once("exit", (exitCode: number) => resolve({ exitCode }));
      // Stays attached for the life of the process: a dropped connection
      // must fail the readers rather than crash on an unhandled 'error'.
      child.on("error", (error: Error) => {
        reject(error);
        child.stdout.destroy(error);
        child.stderr.destroy(error);
      });
    });
    exited.catch(() => {});

    const abort = () => {
      child.kill("SIGKILL");
      child.close();
    };
    signal?.addEventListener("abort", abort, { once: true });
    void exited.then(
      () => signal?.removeEventListener("abort", abort),
      () => signal?.removeEventListener("abort", abort),
    );

    // Wait for the connection, so a Sprite that can't run the command
    // rejects here. A command that already exited counts as started.
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      exited.then(() => resolve(), reject);
    });

    // The exec socket always accepts input; without EOF a command that
    // reads stdin would wait forever.
    if (stdin !== true) child.stdin.end();

    const process: SandboxProcess = {
      stdout,
      stderr,
      wait: () => exited,
      kill: async () => abort(),
      ...(stdin === true ? { stdin: writableToWeb(child.stdin) } : {}),
    };
    return process;
  };

  /** Runs a file script and collects what it printed. */
  async function fileCommand(
    script: string,
    path: string | undefined,
    signal: AbortSignal | undefined,
    input?: Uint8Array,
  ): Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }> {
    const process = await spawn({
      command: script,
      env: path === undefined ? {} : { EVE_PATH: path },
      workingDirectory: "/",
      stdin: input !== undefined,
      ...(signal === undefined ? {} : { signal }),
    });
    const fed =
      input === undefined || process.stdin === undefined
        ? Promise.resolve()
        : // A command that fails before reading leaves the write to error;
          // its exit code is what reports the failure.
          feed(process.stdin, input).catch(() => {});
    const [stdout, stderr, { exitCode }] = await Promise.all([
      new Response(process.stdout).arrayBuffer(),
      new Response(process.stderr).text(),
      process.wait(),
      fed,
    ]);
    return { exitCode, stdout: new Uint8Array(stdout), stderr };
  }

  async function writeFile(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
    const result = await fileCommand(WRITE_FILE_SCRIPT, path, signal, content);
    if (result.exitCode !== 0) throw commandError(`write ${path}`, result);
  }

  return {
    workspaceRoot: options.workspaceRoot,
    spawn,

    async readFile({ path, signal }) {
      const result = await fileCommand(READ_FILE_SCRIPT, path, signal);
      if (result.exitCode === MISSING_PATH_EXIT_CODE) return null;
      if (result.exitCode !== 0) throw commandError(`read ${path}`, result);
      return result.stdout;
    },

    async writeFiles({ files, signal }) {
      for (let start = 0; start < files.length;) {
        signal?.throwIfAborted();
        const first = files[start]!;
        let bytes = first.content.byteLength;
        let end = start + 1;
        while (end < files.length && end - start < MAX_BATCH_FILES) {
          bytes += files[end]!.content.byteLength;
          if (bytes > MAX_BATCH_BYTES) break;
          end++;
        }
        if (end === start + 1) {
          // Stream single files, including files larger than a batch, without copying.
          await writeFile(first.path, first.content, signal);
        } else {
          const batch = files.slice(start, end);
          const header = JSON.stringify(batch.map(({ path, content }) => [path, content.byteLength]));
          const input = Buffer.concat([Buffer.from(header + "\n"), ...batch.map((file) => file.content)]);
          const result = await fileCommand(WRITE_BATCH_SCRIPT, undefined, signal, input);
          if (result.exitCode !== 0) throw commandError("write files", result);
        }
        start = end;
      }
    },

    async removePath({ path, force, recursive, signal }) {
      const script = removePathScript({ force: force === true, recursive: recursive === true });
      const result = await fileCommand(script, path, signal);
      if (result.exitCode !== 0) throw commandError(`remove ${path}`, result);
    },

    async stop() {
      // A Sprite pauses on its own once nothing is running in it, and keeps
      // its files, so there is nothing to release unless asked to suspend.
      if (options.suspendOnStop) await backend.suspend(name);
    },

    extensions: {
      setNetworkPolicy: (policy) => backend.setNetworkPolicy(name, toSpritesNetworkPolicy(policy)),
    },
  };
}

function commandError(action: string, result: { exitCode: number; stderr: string }): Error {
  return new Error(`Could not ${action} (exit ${result.exitCode}): ${result.stderr.trim()}`);
}

async function feed(stdin: WritableStream<Uint8Array>, content: Uint8Array): Promise<void> {
  const writer = stdin.getWriter();
  for (let offset = 0; offset < content.byteLength; offset += STDIN_CHUNK_BYTES) {
    await writer.write(content.subarray(offset, offset + STDIN_CHUNK_BYTES));
  }
  await writer.close();
}

// The SDK's process streams are PassThroughs it ends with `push(null)`, which
// leaves their writable half open. `Readable.toWeb()` waits for both halves of
// a duplex, so it would never close; these adapt one half each.
function readableToWeb(stream: Readable): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let settled = false;
      stream.on("data", (chunk: Buffer) => {
        if (!settled) controller.enqueue(new Uint8Array(chunk));
      });
      stream.once("end", () => {
        if (!settled) controller.close();
        settled = true;
      });
      stream.once("error", (error) => {
        if (!settled) controller.error(error);
        settled = true;
      });
    },
    cancel() {
      stream.destroy();
    },
  });
}

function writableToWeb(stream: Writable): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        stream.write(chunk, (error) => (error ? reject(error) : resolve()));
      }),
    close: () => new Promise<void>((resolve) => stream.end(() => resolve())),
    abort(reason) {
      stream.destroy(reason instanceof Error ? reason : new Error(String(reason)));
    },
  });
}

/**
 * Translates eve's policy into Sprites' domain rules, and throws for any part
 * Sprites can't enforce rather than weakening it.
 */
export function toSpritesNetworkPolicy(policy: SandboxNetworkPolicy): NetworkPolicy {
  // No rules means no enforcement.
  if (policy === "allow-all") return { rules: [] };
  if (policy === "deny-all") return { rules: [{ domain: "*", action: "deny" }] };

  if (policy.subnets !== undefined) {
    throw new Error("Sprites network policies filter by domain and cannot enforce subnets.");
  }
  const allow = policy.allow ?? [];
  if (!Array.isArray(allow)) {
    throw new Error(
      "Sprites network policies cannot apply per-request rules; pass allow as a list of domains.",
    );
  }
  return {
    rules: [
      ...(allow as readonly string[]).map((domain) => ({ domain, action: "allow" as const })),
      { domain: "*", action: "deny" },
    ],
  };
}

/** Runs a command over a connection and collects its output. */
export async function run(
  connection: SandboxConnection<object>,
  command: string,
  env: Readonly<Record<string, string>> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const process = await connection.spawn({ command, env, workingDirectory: "/" });
  const [stdout, stderr, { exitCode }] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.wait(),
  ]);
  return { exitCode, stdout, stderr };
}
