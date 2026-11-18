import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxPrepareContext,
  type SandboxSessionContext,
} from "eve/sandbox/provider";
import {
  createSpritesImplementation,
  SpritesSandbox,
  type SpritesArtifact,
  type SpritesEnvironmentOptions,
} from "../src/provider.ts";
import { FakeBackend, text } from "./fake-backend.ts";

const TEMPLATE_KEY = "ab".repeat(32);

function setup(options: SpritesEnvironmentOptions = {}) {
  const backend = new FakeBackend();
  return { backend, sandbox: createSpritesImplementation(options, () => backend) };
}

function session(id: string): SandboxSessionContext {
  return {
    session: { id },
    kind: "session",
    storagePath: "/tmp/eve",
    resolveProjectPath: (path: string) => path,
  } as unknown as SandboxSessionContext;
}

function prepareContext(overrides: Partial<SandboxPrepareContext> = {}): SandboxPrepareContext {
  return {
    isEmpty: false,
    storagePath: "/tmp/eve",
    log: () => {},
    templateKey: () => TEMPLATE_KEY,
    resolveProjectPath: (path: string) => path,
    resourcesDirectory: async () => undefined,
    populate: async (connection) => {
      await connection.writeFiles({ files: [{ path: "/workspace/seed.txt", content: text("seed") }] });
    },
    ...overrides,
  } as SandboxPrepareContext;
}

test("prepare builds no template for an agent with nothing to bake in", async () => {
  const { backend, sandbox } = setup();

  const artifact = await sandbox.prepare(prepareContext({ isEmpty: true }));

  assert.deepEqual(artifact, { kind: "blank" });
  assert.deepEqual(backend.calls, []);
});

test("prepare seeds a template Sprite and checkpoints it", async () => {
  const { backend, sandbox } = setup();

  const artifact = await sandbox.prepare(prepareContext());

  const template = `eve-tpl-${TEMPLATE_KEY.slice(0, 32)}`;
  assert.deepEqual(artifact, { kind: "fork", sprite: template, checkpointId: "v1" });
  assert.deepEqual(backend.sprites.get(template)!.checkpoints[0]!.files.get("/workspace/seed.txt"), text("seed"));
  // The workspace root is made before eve writes into it.
  assert.equal(backend.spawns[0]!.env.EVE_WORKSPACE_ROOT, "/workspace");
});

test("prepare reuses a template that is already checkpointed", async () => {
  const { backend, sandbox } = setup();
  const first = await sandbox.prepare(prepareContext());
  backend.calls.length = 0;

  const second = await sandbox.prepare(
    prepareContext({ populate: async () => assert.fail("a cached template is not rebuilt") }),
  );

  assert.deepEqual(second, first);
  assert.deepEqual(backend.calls, []);
});

test("prepare rebuilds a template Sprite an earlier build left without a checkpoint", async () => {
  const { backend, sandbox } = setup();
  const template = `eve-tpl-${TEMPLATE_KEY.slice(0, 32)}`;
  backend.sprites.set(template, {
    files: new Map([["/workspace/stale.txt", text("stale")]]),
    checkpoints: [],
    policy: undefined,
  });

  await sandbox.prepare(prepareContext());

  const files = backend.sprites.get(template)!.checkpoints[0]!.files;
  assert.equal(files.has("/workspace/stale.txt"), false);
  assert.equal(files.has("/workspace/seed.txt"), true);
});

test("start creates one Sprite per session and returns it again on later calls", async () => {
  const { backend, sandbox } = setup();
  const blank: SpritesArtifact = { kind: "blank" };

  const first = await sandbox.start(session("session-1"), undefined, blank);
  const again = await sandbox.start(session("session-1"), undefined, blank);
  const other = await sandbox.start(session("session-2"), undefined, blank);

  assert.match(first.state.name, /^eve-[0-9a-f]{40}$/);
  assert.equal(again.state.name, first.state.name);
  assert.notEqual(other.state.name, first.state.name);
  assert.equal(backend.sprites.size, 2);
  assert.equal(first.connection.workspaceRoot, "/workspace");
});

test("start keeps Sprite names within the 64 bytes Sprites allow", async () => {
  const { sandbox } = setup({ namespace: "a-long-namespace" });

  const { state } = await sandbox.start(session("x".repeat(500)), undefined, { kind: "blank" });

  assert.ok(state.name.length <= 64);
  assert.ok(state.name.startsWith("a-long-namespace-"));
});

test("start applies the network policy only when it creates the Sprite", async () => {
  const { backend, sandbox } = setup();
  const blank: SpritesArtifact = { kind: "blank" };

  const { state } = await sandbox.start(session("s"), { networkPolicy: "deny-all" }, blank);
  await sandbox.start(session("s"), { networkPolicy: "allow-all" }, blank);

  assert.deepEqual(backend.sprites.get(state.name)!.policy, { rules: [{ domain: "*", action: "deny" }] });
  assert.equal(backend.calls.filter((call) => call.startsWith("policy")).length, 1);
});

test("start removes a Sprite it created but could not restrict", async () => {
  const { backend, sandbox } = setup();
  backend.setNetworkPolicy = async () => {
    throw new Error("policy service unavailable");
  };

  await assert.rejects(
    sandbox.start(session("s"), { networkPolicy: "deny-all" }, { kind: "blank" }),
    /policy service unavailable/,
  );

  assert.equal(backend.sprites.size, 0);
});

test("start rejects a policy Sprites can't enforce and leaves no Sprite behind", async () => {
  const { backend, sandbox } = setup();

  await assert.rejects(
    sandbox.start(session("s"), { networkPolicy: { subnets: { deny: ["10.0.0.0/8"] } } }, { kind: "blank" }),
    /subnets/,
  );

  assert.equal(backend.sprites.size, 0);
});

test("start forks the template's checkpoint, once per session", async () => {
  const { backend, sandbox } = setup();
  const artifact = await sandbox.prepare(prepareContext());

  const { state, connection } = await sandbox.start(session("s"), undefined, artifact);
  await sandbox.start(session("s"), undefined, artifact);

  assert.deepEqual(await connection.readFile({ path: "/workspace/seed.txt" }), text("seed"));
  assert.equal(backend.calls.filter((call) => call.startsWith("fork")).length, 1);
  assert.ok(backend.calls.includes(`fork eve-tpl-${TEMPLATE_KEY.slice(0, 32)}@v1 -> ${state.name}`));
});

test("start reports a template Sprite that no longer exists", async () => {
  const { sandbox } = setup();

  await assert.rejects(
    sandbox.start(session("s"), undefined, { kind: "fork", sprite: "eve-tpl-gone", checkpointId: "v1" }),
    (error) => SandboxTemplateNotProvisionedError.is(error),
  );
});

test("start explains a fork the Sprite doesn't support", async () => {
  const { backend, sandbox } = setup();
  const artifact = await sandbox.prepare(prepareContext());
  backend.forkSupported = false;

  await assert.rejects(sandbox.start(session("s"), undefined, artifact), /provider-backed Sprites/);
});

test("resume reconnects to the recorded Sprite without creating one", async () => {
  const { backend, sandbox } = setup();
  const { state } = await sandbox.start(session("s"), undefined, { kind: "blank" });
  backend.calls.length = 0;

  const connection = await sandbox.resume(session("s"), { kind: "blank" }, state);
  await connection.writeFiles({ files: [{ path: "/workspace/a", content: text("a") }] });

  assert.deepEqual(backend.calls, []);
  assert.equal(backend.sprites.get(state.name)!.files.has("/workspace/a"), true);
});

test("resume reports a Sprite that is gone", async () => {
  const { sandbox } = setup();

  await assert.rejects(
    sandbox.resume(session("s"), { kind: "blank" }, { name: "eve-missing", version: 1 }),
    (error) => SandboxSessionGoneError.is(error),
  );
});

test("onSessionEnd deletes the session's Sprite, with or without recorded state", async () => {
  const { backend, sandbox } = setup();
  const { state } = await sandbox.start(session("s"), undefined, { kind: "blank" });

  await sandbox.onSessionEnd(session("s"), null, { reason: "completed" });
  assert.equal(backend.sprites.has(state.name), false);

  // Safe to repeat, and when nothing was ever created.
  await sandbox.onSessionEnd(session("s"), state, { reason: "completed" });
  await sandbox.onSessionEnd(session("never-started"), null, { reason: "failed" });
});

test("onSessionIdle suspends the session's Sprite, and succeeds when it is gone", async () => {
  const { backend, sandbox } = setup();
  const { state } = await sandbox.start(session("s"), undefined, { kind: "blank" });
  await sandbox.start(session("other"), undefined, { kind: "blank" });

  await sandbox.onSessionIdle!(session("s"), null, {});
  await sandbox.onSessionIdle!(session("s"), state, {});
  assert.deepEqual(backend.suspended, [state.name, state.name]);
  assert.equal(backend.sprites.has(state.name), true);

  await sandbox.onSessionIdle!(session("never-started"), null, {});
  assert.deepEqual(backend.suspended, [state.name, state.name]);
});

test("an invalid namespace is rejected when the environment is defined", () => {
  assert.throws(() => setup({ namespace: "Not_Valid" }), /namespace/);
  assert.throws(() => setup({ namespace: "this-namespace-is-too-long" }), /namespace/);
});

test("SpritesSandbox defines an environment without needing a token", () => {
  const environment = SpritesSandbox.environment({ namespace: "demo" });

  assert.equal(typeof environment.open, "function");
});
