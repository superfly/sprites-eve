import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { NetworkPolicy } from "@fly/sprites";
import type { SpriteProcess, SpritesBackend } from "../src/backend.ts";
import { READ_FILE_SCRIPT, WRITE_FILE_SCRIPT } from "../src/connection.ts";

export class FakeProcess extends EventEmitter implements SpriteProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killedWith: string | undefined;
  closed = false;
  stdinEnded = false;
  readonly stdinChunks: Buffer[] = [];
  private done = false;

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.stdinChunks.push(chunk));
    this.stdin.on("end", () => {
      this.stdinEnded = true;
    });
  }

  kill(signal?: string): void {
    this.killedWith = signal ?? "SIGTERM";
  }

  close(): void {
    this.closed = true;
    this.finish(-1);
  }

  finish(exitCode: number, stdout: string | Uint8Array = "", stderr = ""): void {
    if (this.done) return;
    this.done = true;
    // As the SDK does: output is pushed onto the readable half, and the
    // writable half is never ended.
    if (stdout.length > 0) this.stdout.push(Buffer.from(stdout));
    if (stderr !== "") this.stderr.push(Buffer.from(stderr));
    this.stdout.push(null);
    this.stderr.push(null);
    this.emit("exit", exitCode);
  }
}

export interface SpawnCall {
  readonly sprite: string;
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly process: FakeProcess;
}

interface FakeSprite {
  files: Map<string, Uint8Array>;
  checkpoints: { id: string; comment: string; files: Map<string, Uint8Array> }[];
  policy: NetworkPolicy | undefined;
}

/**
 * An in-memory Sprites API: Sprites are file maps, checkpoints are copies of
 * them. It carries out the connection's file scripts against the map; any
 * other command goes to `onCommand`.
 */
export class FakeBackend implements SpritesBackend {
  readonly sprites = new Map<string, FakeSprite>();
  readonly calls: string[] = [];
  readonly spawns: SpawnCall[] = [];
  readonly suspended: string[] = [];
  /** Decides how a command that isn't a file script behaves. The default exits 0 at once. */
  onCommand: (call: SpawnCall) => void = (call) => {
    call.process.emit("spawn");
    call.process.finish(0);
  };
  forkSupported = true;

  private sprite(name: string): FakeSprite {
    const sprite = this.sprites.get(name);
    if (sprite === undefined) throw new Error(`no Sprite "${name}" (status 404)`);
    return sprite;
  }

  async create(name: string): Promise<"created" | "exists"> {
    this.calls.push(`create ${name}`);
    if (this.sprites.has(name)) return "exists";
    this.sprites.set(name, { files: new Map(), checkpoints: [], policy: undefined });
    return "created";
  }

  async exists(name: string): Promise<boolean> {
    return this.sprites.has(name);
  }

  async destroy(name: string): Promise<void> {
    this.calls.push(`destroy ${name}`);
    this.sprites.delete(name);
  }

  spawn(
    name: string,
    file: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): SpriteProcess {
    const call: SpawnCall = { sprite: name, file, args, ...options, process: new FakeProcess() };
    this.spawns.push(call);
    setImmediate(() => this.handle(call));
    return call.process;
  }

  private handle(call: SpawnCall): void {
    const files = this.sprites.get(call.sprite)?.files;
    const script = call.args[1] ?? "";
    const path = call.env.EVE_PATH ?? "";
    const { process } = call;
    if (files === undefined) {
      process.emit("error", new Error(`no Sprite "${call.sprite}"`));
      return;
    }
    const children = [...files.keys()].filter((key) => key.startsWith(`${path}/`));

    if (script === READ_FILE_SCRIPT) {
      process.emit("spawn");
      const content = files.get(path);
      if (content !== undefined) process.finish(0, content);
      else if (children.length > 0) process.finish(1, "", `cat: ${path}: Is a directory`);
      else process.finish(44);
    } else if (script === WRITE_FILE_SCRIPT) {
      process.emit("spawn");
      process.stdin.once("end", () => {
        files.set(path, new Uint8Array(Buffer.concat(process.stdinChunks)));
        process.finish(0);
      });
    } else if (script.startsWith("rm ")) {
      process.emit("spawn");
      const recursive = script.includes(" -r");
      const force = script.includes(" -f");
      if (children.length > 0 && !recursive) {
        process.finish(1, "", `rm: cannot remove '${path}': Directory not empty`);
      } else if (!files.has(path) && children.length === 0 && !force) {
        process.finish(1, "", `rm: cannot remove '${path}': No such file or directory`);
      } else {
        for (const key of [path, ...children]) files.delete(key);
        process.finish(0);
      }
    } else {
      this.onCommand(call);
    }
  }

  async setNetworkPolicy(name: string, policy: NetworkPolicy): Promise<void> {
    this.calls.push(`policy ${name}`);
    this.sprite(name).policy = policy;
  }

  async findCheckpoint(name: string, comment: string): Promise<string | null> {
    return this.sprite(name).checkpoints.find((checkpoint) => checkpoint.comment === comment)?.id ?? null;
  }

  async checkpoint(name: string, comment: string): Promise<string> {
    this.calls.push(`checkpoint ${name}`);
    const sprite = this.sprite(name);
    const id = `v${sprite.checkpoints.length + 1}`;
    sprite.checkpoints.push({ id, comment, files: new Map(sprite.files) });
    return id;
  }

  async fork(source: string, checkpointId: string, target: string): Promise<void> {
    this.calls.push(`fork ${source}@${checkpointId} -> ${target}`);
    if (!this.forkSupported) throw new Error("fork failed (status 404)");
    const checkpoint = this.sprite(source).checkpoints.find((candidate) => candidate.id === checkpointId);
    if (checkpoint === undefined) throw new Error(`no checkpoint ${checkpointId}`);
    if (this.sprites.has(target)) throw new Error("already_exists");
    this.sprites.set(target, { files: new Map(checkpoint.files), checkpoints: [], policy: undefined });
  }

  async suspend(name: string): Promise<void> {
    if (this.sprites.has(name)) this.suspended.push(name);
  }
}

export const text = (value: string) => new TextEncoder().encode(value);
