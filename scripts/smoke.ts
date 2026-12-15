// Exercises the provider against the real Sprites API, and deletes every
// Sprite it creates. First a blank session Sprite: commands and file
// operations through the connection. Then a template Sprite, checkpointed and
// forked into a second session, which needs provider-backed Sprites; set
// SMOKE_SKIP_FORK=1 to leave that part out.
//
//   SPRITES_TOKEN=... node scripts/smoke.ts
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { SandboxPrepareContext, SandboxSessionContext } from "eve/sandbox/provider";
import { createSpritesBackend } from "../src/backend.ts";
import { run } from "../src/connection.ts";
import { createSpritesImplementation } from "../src/provider.ts";

const token = process.env.SPRITES_TOKEN;
if (token === undefined || token === "") throw new Error("Set SPRITES_TOKEN.");

const backend = createSpritesBackend({
  token,
  ...(process.env.SPRITES_API_URL === undefined ? {} : { baseURL: process.env.SPRITES_API_URL }),
});
const sandbox = createSpritesImplementation({ namespace: "eve-smoke" }, () => backend);
const sessionContext = () =>
  ({
    session: { id: `smoke-${randomUUID()}` },
    kind: "session",
    storagePath: "/tmp",
    resolveProjectPath: (path: string) => path,
  }) as unknown as SandboxSessionContext;
const ctx = sessionContext();
const encode = (value: string) => new TextEncoder().encode(value);

const step = async (label: string, check: () => Promise<void>) => {
  process.stdout.write(`${label} ... `);
  await check();
  console.log("ok");
};

const { connection, state } = await sandbox.start(ctx, undefined, { kind: "blank" });
console.log(`Sprite ${state.name}`);
try {
  await step("start is idempotent", async () => {
    assert.equal((await sandbox.start(ctx, undefined, { kind: "blank" })).state.name, state.name);
  });
  await step("command output, exit code, cwd and env", async () => {
    const process = await connection.spawn({
      command: 'echo "$GREETING from $PWD as $AI_AGENT"; echo oops >&2; exit 7',
      env: { GREETING: "hello" },
      workingDirectory: "/workspace",
    });
    const [stdout, stderr, result] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.wait(),
    ]);
    assert.equal(stdout, "hello from /workspace as eve\n");
    assert.equal(stderr, "oops\n");
    assert.equal(result.exitCode, 7);
  });
  await step("a command over the inline limit", async () => {
    const payload = "x".repeat(20_000);
    const result = await run(connection, `printf %s ${payload} | wc -c`);
    assert.equal(result.stdout.trim(), "20000");
  });
  await step("stdin", async () => {
    const process = await connection.spawn({ command: "cat", env: {}, workingDirectory: "/", stdin: true });
    const writer = process.stdin!.getWriter();
    await writer.write(new TextEncoder().encode("piped"));
    await writer.close();
    assert.equal(await new Response(process.stdout).text(), "piped");
  });
  await step("a command that reads stdin gets EOF without stdin", async () => {
    assert.equal((await run(connection, "cat; echo done")).stdout, "done\n");
  });
  await step("abort kills the process tree", async () => {
    const controller = new AbortController();
    const process = await connection.spawn({
      command: "sleep 300 & sleep 300",
      env: {},
      workingDirectory: "/",
      signal: controller.signal,
    });
    controller.abort();
    await process.wait();
    // Matched by process name: `pgrep -f` would also match this shell.
    const survivors = await run(connection, "sleep 1; pgrep -x sleep | xargs -r ps -o pid=,ppid=,args= -p");
    assert.equal(survivors.stdout.trim(), "");
  });
  await step("batched files", async () => {
    const content = encode("contents");
    const binary = new Uint8Array(100_000).map((_, i) => i % 256);
    await connection.writeFiles({
      files: [
        { path: "/workspace/deep/dir/file.txt", content },
        { path: "/workspace/deep/dir/data file.bin", content: binary },
      ],
    });
    assert.deepEqual(await connection.readFile({ path: "/workspace/deep/dir/data file.bin" }), binary);
    const read = await connection.readFile({ path: "/workspace/deep/dir/file.txt" });
    assert.deepEqual(new Uint8Array(read as Uint8Array), content);
    assert.equal(await connection.readFile({ path: "/workspace/missing.txt" }), null);
    await assert.rejects(Promise.resolve(connection.readFile({ path: "/workspace/deep" })));
  });
  await step("the agent's commands can change files eve wrote", async () => {
    const result = await run(
      connection,
      'echo more >> /workspace/deep/dir/file.txt && touch /workspace/deep/dir/new.txt && [ "$(stat -c %U /workspace/deep/dir/file.txt)" = "$(id -un)" ]',
    );
    assert.equal(result.exitCode, 0, result.stderr);
  });
  await step("a large binary file", async () => {
    const content = new Uint8Array(300_000).map((_, index) => index % 251);
    await connection.writeFiles({ files: [{ path: "/workspace/blob.bin", content }] });
    const read = await connection.readFile({ path: "/workspace/blob.bin" });
    assert.deepEqual(new Uint8Array(read as Uint8Array), content);
  });
  await step("remove", async () => {
    await assert.rejects(connection.removePath({ path: "/workspace/deep" }));
    await connection.removePath({ path: "/workspace/deep", recursive: true });
    await connection.removePath({ path: "/workspace/deep", force: true });
    await assert.rejects(connection.removePath({ path: "/workspace/deep" }));
    assert.equal(await connection.readFile({ path: "/workspace/deep/dir/file.txt" }), null);
  });
  await step("resume reconnects", async () => {
    const resumed = await sandbox.resume(ctx, { kind: "blank" }, state);
    assert.equal((await run(resumed, "echo again")).stdout, "again\n");
  });
  await step("onSessionIdle suspends, and the next command wakes it with its files", async () => {
    await sandbox.onSessionIdle!(ctx, state, {});
    await sandbox.onSessionIdle!(ctx, state, {});
    const resumed = await sandbox.resume(ctx, { kind: "blank" }, state);
    assert.equal((await run(resumed, "wc -c < /workspace/blob.bin")).stdout.trim(), "300000");
  });
} finally {
  await sandbox.onSessionEnd(ctx, state, { reason: "deleted" });
  console.log(`Deleted ${state.name}`);
}
await step("onSessionIdle succeeds for a deleted Sprite", async () => {
  await sandbox.onSessionIdle!(ctx, state, {});
});

if (process.env.SMOKE_SKIP_FORK !== "1") {
  const key = createHash("sha256").update(randomUUID()).digest("hex");
  const prepareContext = {
    isEmpty: false,
    storagePath: "/tmp",
    log: (message: string) => console.log(`  ${message}`),
    templateKey: () => key,
    resolveProjectPath: (path: string) => path,
    resourcesDirectory: async () => undefined,
    populate: async (target: typeof connection) => {
      await target.writeFiles({ files: [{ path: "/workspace/seed.txt", content: encode("seed") }] });
      const prepared = await run(target, "echo prepared > /workspace/prepared.txt");
      assert.equal(prepared.exitCode, 0, prepared.stderr);
    },
  } as unknown as SandboxPrepareContext;

  console.log("Template");
  const artifact = await sandbox.prepare(prepareContext);
  assert.equal(artifact.kind, "fork");
  if (artifact.kind !== "fork") throw new Error("unreachable");
  try {
    await step("prepare reuses the checkpointed template", async () => {
      assert.deepEqual(await sandbox.prepare(prepareContext), artifact);
    });
    const forkContext = sessionContext();
    try {
      const forked = await sandbox.start(forkContext, { networkPolicy: "deny-all" }, artifact);
      console.log(`Forked ${forked.state.name} from ${artifact.sprite}@${artifact.checkpointId}`);
      await step("the fork starts with the template's files", async () => {
        const result = await run(forked.connection, "cat /workspace/seed.txt /workspace/prepared.txt");
        assert.equal(result.stdout, "seedprepared\n", result.stderr);
      });
      await step("starting the same session again returns the fork", async () => {
        assert.equal((await sandbox.start(forkContext, undefined, artifact)).state.name, forked.state.name);
      });
      await step("the fork is its own copy", async () => {
        await run(forked.connection, "echo changed > /workspace/seed.txt");
        const template = await sandbox.resume(forkContext, artifact, { name: artifact.sprite, version: 1 });
        assert.equal((await run(template, "cat /workspace/seed.txt")).stdout, "seed");
      });
      await step("deny-all blocks name resolution", async () => {
        const result = await run(forked.connection, "getent hosts example.com >/dev/null 2>&1; echo $?");
        assert.notEqual(result.stdout.trim(), "0");
      });
    } finally {
      // By session id, so a start that failed partway is cleaned up too.
      await sandbox.onSessionEnd(forkContext, null, { reason: "deleted" });
      console.log("Deleted the fork");
    }
  } finally {
    await backend.destroy(artifact.sprite);
    console.log(`Deleted ${artifact.sprite}`);
  }
}
