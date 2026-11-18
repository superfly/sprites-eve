import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, toSpritesNetworkPolicy } from "../src/connection.ts";
import { FakeBackend, text } from "./fake-backend.ts";

function setup(options: { env?: Record<string, string>; suspendOnStop?: boolean } = {}) {
  const backend = new FakeBackend();
  backend.sprites.set("box", { files: new Map(), checkpoints: [], policy: undefined });
  const connection = connect(backend, "box", {
    workspaceRoot: "/workspace",
    env: options.env ?? {},
    suspendOnStop: options.suspendOnStop === true,
  });
  return { backend, connection };
}

test("spawn runs a bash login shell and returns output and the exit code", async () => {
  const { backend, connection } = setup();
  backend.onCommand = (call) => {
    call.process.emit("spawn");
    call.process.finish(3, "out", "err");
  };

  const process = await connection.spawn({ command: "echo hi", env: {}, workingDirectory: "/workspace/app" });
  const [stdout, stderr, result] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.wait(),
  ]);

  assert.deepEqual({ stdout, stderr, result }, { stdout: "out", stderr: "err", result: { exitCode: 3 } });
  const call = backend.spawns[0]!;
  assert.equal(call.file, "bash");
  assert.deepEqual(call.args, ["-lc", "echo hi"]);
  assert.equal(call.cwd, "/workspace/app");
});

test("spawn layers the agent marker, environment variables, then the call's env", async () => {
  const { backend, connection } = setup({ env: { REGION: "iad", AI_AGENT: "custom" } });

  await connection.spawn({ command: "true", env: { REGION: "ord" }, workingDirectory: "/" });

  assert.deepEqual(backend.spawns[0]!.env, { AI_AGENT: "custom", REGION: "ord" });
});

test("spawn sets the agent marker when nothing overrides it", async () => {
  const { backend, connection } = setup();

  await connection.spawn({ command: "true", env: {}, workingDirectory: "/" });

  assert.equal(backend.spawns[0]!.env.AI_AGENT, "eve");
});

test("spawn sends stdin EOF unless the caller asked for stdin", async () => {
  const { backend, connection } = setup();
  backend.onCommand = (call) => call.process.emit("spawn");

  const closed = await connection.spawn({ command: "cat", env: {}, workingDirectory: "/" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed.stdin, undefined);
  assert.equal(backend.spawns[0]!.process.stdinEnded, true);

  const open = await connection.spawn({ command: "cat", env: {}, workingDirectory: "/", stdin: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(open.stdin, undefined);
  assert.equal(backend.spawns[1]!.process.stdinEnded, false);
});

test("spawn sends a long command through a file", async () => {
  const { backend, connection } = setup();
  const command = `echo ${"x".repeat(5_000)}`;

  await connection.spawn({ command, env: {}, workingDirectory: "/" });

  const [path, content] = [...backend.sprites.get("box")!.files.entries()][0]!;
  assert.match(path, /^\/tmp\/\.eve-command-.+\.sh$/);
  assert.equal(new TextDecoder().decode(content), command);
  const script = backend.spawns.at(-1)!.args[1]!;
  assert.ok(script.includes(path) && script.includes("eval"));
  assert.ok(Buffer.byteLength(script) < 4_096);
});

test("aborting kills the process and closes its connection", async () => {
  const { backend, connection } = setup();
  backend.onCommand = (call) => call.process.emit("spawn");
  const controller = new AbortController();

  const process = await connection.spawn({
    command: "sleep 100",
    env: {},
    workingDirectory: "/",
    signal: controller.signal,
  });
  controller.abort();

  await process.wait();
  assert.equal(backend.spawns[0]!.process.killedWith, "SIGKILL");
  assert.equal(backend.spawns[0]!.process.closed, true);
});

test("spawn rejects when the Sprite can't start the command", async () => {
  const { backend, connection } = setup();
  backend.onCommand = (call) => call.process.emit("error", new Error("connection refused"));

  await assert.rejects(
    connection.spawn({ command: "true", env: {}, workingDirectory: "/" }),
    /connection refused/,
  );
});

test("spawn does not start a command for an aborted signal", async () => {
  const { backend, connection } = setup();

  await assert.rejects(
    connection.spawn({ command: "true", env: {}, workingDirectory: "/", signal: AbortSignal.abort() }),
  );
  assert.equal(backend.spawns.length, 0);
});

test("files round-trip, and a missing file reads as null", async () => {
  const { connection } = setup();

  await connection.writeFiles({
    files: Array.from({ length: 20 }, (_, index) => ({ path: `/workspace/${index}.txt`, content: text(`${index}`) })),
  });

  assert.deepEqual(await connection.readFile({ path: "/workspace/19.txt" }), text("19"));
  assert.equal(await connection.readFile({ path: "/workspace/missing.txt" }), null);

  await connection.removePath({ path: "/workspace/19.txt" });
  assert.equal(await connection.readFile({ path: "/workspace/19.txt" }), null);
  await connection.removePath({ path: "/workspace/19.txt", force: true });
  await assert.rejects(connection.removePath({ path: "/workspace/19.txt" }), /No such file/);
});

test("file operations run as commands, so files belong to the user the agent runs as", async () => {
  const { backend, connection } = setup();

  await connection.writeFiles({ files: [{ path: "/workspace/a.txt", content: text("a") }] });
  await connection.readFile({ path: "/workspace/a.txt" });

  for (const call of backend.spawns) {
    assert.equal(call.file, "bash");
    assert.equal(call.env.EVE_PATH, "/workspace/a.txt");
  }
  assert.equal(backend.spawns.length, 2);
});

test("a large binary file round-trips", async () => {
  const { connection } = setup();
  const content = new Uint8Array(300_000).map((_, index) => index % 251);

  await connection.writeFiles({ files: [{ path: "/workspace/blob.bin", content }] });

  assert.deepEqual(await connection.readFile({ path: "/workspace/blob.bin" }), content);
});

test("reading a directory rejects, and removing one needs recursive", async () => {
  const { connection } = setup();
  await connection.writeFiles({ files: [{ path: "/workspace/dir/file.txt", content: text("x") }] });

  await assert.rejects(Promise.resolve(connection.readFile({ path: "/workspace/dir" })), /Is a directory/);
  await assert.rejects(connection.removePath({ path: "/workspace/dir" }), /Directory not empty/);
  await connection.removePath({ path: "/workspace/dir", recursive: true });
  assert.equal(await connection.readFile({ path: "/workspace/dir/file.txt" }), null);
});

test("stop leaves the Sprite to pause on its own unless asked to suspend", async () => {
  const idle = setup();
  await idle.connection.stop();
  assert.deepEqual(idle.backend.suspended, []);

  const suspending = setup({ suspendOnStop: true });
  await suspending.connection.stop();
  assert.deepEqual(suspending.backend.suspended, ["box"]);
});

test("setNetworkPolicy is an extension that translates eve's policy", async () => {
  const { backend, connection } = setup();

  await connection.extensions!.setNetworkPolicy("deny-all");

  assert.deepEqual(backend.sprites.get("box")!.policy, { rules: [{ domain: "*", action: "deny" }] });
});

test("network policies map to domain rules", () => {
  assert.deepEqual(toSpritesNetworkPolicy("allow-all"), { rules: [] });
  assert.deepEqual(toSpritesNetworkPolicy("deny-all"), { rules: [{ domain: "*", action: "deny" }] });
  assert.deepEqual(toSpritesNetworkPolicy({ allow: ["github.com", "*.npmjs.org"] }), {
    rules: [
      { domain: "github.com", action: "allow" },
      { domain: "*.npmjs.org", action: "allow" },
      { domain: "*", action: "deny" },
    ],
  });
});

test("network policies Sprites can't enforce throw instead of weakening", () => {
  assert.throws(() => toSpritesNetworkPolicy({ subnets: { deny: ["10.0.0.0/8"] } }), /subnets/);
  assert.throws(
    () => toSpritesNetworkPolicy({ allow: { "api.example.com": [{ forwardURL: "https://proxy.example.com" }] } }),
    /per-request rules/,
  );
});
