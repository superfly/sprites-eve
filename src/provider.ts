import { createHash } from "node:crypto";
import type { SandboxNetworkPolicy } from "eve/sandbox";
import {
  defineSandboxProvider,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type SandboxConnection,
  type SandboxProviderImplementation,
} from "eve/sandbox/provider";
import { createSpritesBackend, type SpritesBackend } from "./backend.ts";
import { connect, run, toSpritesNetworkPolicy, type SpritesExtensions } from "./connection.ts";

export interface SpritesEnvironmentOptions {
  /** A Sprites API token. Defaults to the `SPRITES_TOKEN` environment variable. */
  readonly token?: string;
  /** Defaults to the SDK's `https://api.sprites.dev`. */
  readonly baseURL?: string;
  /**
   * Prefix for every Sprite this environment creates, so agents that share a
   * Sprites organization don't collide. Lowercase letters, digits and hyphens,
   * at most 16 characters. Defaults to `"eve"`.
   */
  readonly namespace?: string;
  /** Where commands start and relative paths resolve. Defaults to `/workspace`. */
  readonly workspaceRoot?: string;
  /** Variables set on every command, beneath a call's own `env`. */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Suspend the Sprite when eve stops the sandbox, rather than letting it
   * pause once idle. Needs a provider-backed Sprite. Defaults to `false`.
   */
  readonly suspendOnStop?: boolean;
}

export interface SpritesOpenOptions {
  /** Egress policy applied when the session's Sprite is created. */
  readonly networkPolicy?: SandboxNetworkPolicy;
}

/** `blank` creates an empty Sprite per session; `fork` forks the template's checkpoint. */
export type SpritesArtifact =
  | { readonly kind: "blank" }
  | { readonly kind: "fork"; readonly sprite: string; readonly checkpointId: string };

export type SpritesState = { readonly name: string; readonly version: 1 };

export type SpritesImplementation = SandboxProviderImplementation<
  SpritesOpenOptions | undefined,
  SpritesArtifact,
  SpritesState,
  SpritesExtensions
>;

const PROVIDER_NAME = "sprites";
const NAMESPACE_FORMAT = /^[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?$/;

/**
 * The provider's lifecycle over a backend. `SpritesSandbox` wires it to the
 * real API; tests pass a fake.
 */
export function createSpritesImplementation(
  options: SpritesEnvironmentOptions,
  getBackend: () => SpritesBackend,
): SpritesImplementation {
  const namespace = options.namespace ?? "eve";
  if (!NAMESPACE_FORMAT.test(namespace)) {
    throw new Error(
      `Sprites sandbox namespace must be 1-16 lowercase letters, digits or hyphens, but received "${namespace}".`,
    );
  }
  const workspaceRoot = options.workspaceRoot ?? "/workspace";
  const env = options.env ?? {};

  // Sprite names allow 64 bytes; session ids can be longer, so hash them.
  const nameFor = (sessionId: string) =>
    `${namespace}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`;

  const connectTo = (name: string) =>
    connect(getBackend(), name, {
      workspaceRoot,
      env,
      suspendOnStop: options.suspendOnStop === true,
    });

  return {
    async prepare(ctx) {
      // Nothing to bake in: each session gets an empty Sprite, which needs
      // no template and works on every Sprite.
      if (ctx.isEmpty) return { kind: "blank" };

      const backend = getBackend();
      const key = ctx.templateKey({ provider: PROVIDER_NAME, workspaceRoot, env, version: 1 });
      const template = `${namespace}-tpl-${key.slice(0, 32)}`;
      const marker = `eve-template-${key.slice(0, 32)}`;

      if (await backend.exists(template)) {
        const cached = await backend.findCheckpoint(template, marker);
        if (cached !== null) {
          ctx.log(`Reusing Sprites template ${template} (checkpoint ${cached}).`);
          return { kind: "fork", sprite: template, checkpointId: cached };
        }
        // An earlier build stopped partway. Start from a clean Sprite.
        await backend.destroy(template);
      }

      ctx.log(`Building Sprites template ${template}.`);
      await backend.create(template);
      const connection = connectTo(template);
      await ensureWorkspaceRoot(connection, workspaceRoot);
      await ctx.populate(connection);
      const checkpointId = await backend.checkpoint(template, marker);
      // The template Sprite stays: its checkpoint is what sessions fork from.
      return { kind: "fork", sprite: template, checkpointId };
    },

    async start(ctx, open, artifact) {
      const backend = getBackend();
      const name = nameFor(ctx.session.id);

      const created =
        artifact.kind === "fork"
          ? await forkIfAbsent(backend, artifact, name)
          : (await backend.create(name)) === "created";

      const connection = connectTo(name);
      // Repeated on every start, since a concurrent caller may reach the
      // Sprite before the one that created it has made the directory.
      if (artifact.kind === "blank") await ensureWorkspaceRoot(connection, workspaceRoot);

      if (created && open?.networkPolicy !== undefined) {
        try {
          await backend.setNetworkPolicy(name, toSpritesNetworkPolicy(open.networkPolicy));
        } catch (error) {
          // A later start would find this Sprite and skip the policy, leaving
          // it unrestricted. Remove it, so the next start creates it again.
          await backend.destroy(name).catch(() => {});
          throw error;
        }
      }
      return { connection, state: { name, version: 1 } };
    },

    async resume(_ctx, _artifact, state) {
      const name = recordedName(state);
      if (name === undefined) {
        throw new Error(`Sprites sandbox state has no Sprite name: ${JSON.stringify(state)}`);
      }
      if (!(await getBackend().exists(name))) {
        throw new SandboxSessionGoneError(`Sprite "${name}" is gone.`);
      }
      return connectTo(name);
    },

    async onSessionIdle(ctx, state, { signal }) {
      // Never wakes the Sprite: suspending one that is paused, suspended or
      // gone leaves it as it is.
      await getBackend().suspend(recordedName(state) ?? nameFor(ctx.session.id), signal);
    },

    async onSessionEnd(ctx, state) {
      await getBackend().destroy(recordedName(state) ?? nameFor(ctx.session.id));
    },
  };
}

/** Runs eve sandboxes on Fly.io Sprites: one Sprite per session. */
export const SpritesSandbox = defineSandboxProvider({
  name: PROVIDER_NAME,
  environment(options: SpritesEnvironmentOptions) {
    // Resolved on first use, so importing a sandbox file never needs a token.
    let backend: SpritesBackend | undefined;
    return createSpritesImplementation(options, () => {
      if (backend === undefined) {
        const token = options.token ?? process.env.SPRITES_TOKEN;
        if (token === undefined || token === "") {
          throw new Error(
            "The Sprites sandbox needs an API token: set SPRITES_TOKEN or pass `token` to SpritesSandbox.environment().",
          );
        }
        backend = createSpritesBackend({
          token,
          ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
        });
      }
      return backend;
    });
  },
});

async function forkIfAbsent(
  backend: SpritesBackend,
  artifact: Extract<SpritesArtifact, { kind: "fork" }>,
  name: string,
): Promise<boolean> {
  if (await backend.exists(name)) return false;
  try {
    await backend.fork(artifact.sprite, artifact.checkpointId, name);
    return true;
  } catch (error) {
    // Another caller for the same session may have forked first.
    if (await backend.exists(name)) return false;
    if (!(await backend.exists(artifact.sprite))) {
      throw new SandboxTemplateNotProvisionedError({
        providerName: PROVIDER_NAME,
        reason: `The template Sprite "${artifact.sprite}" no longer exists.`,
        templateKey: artifact.sprite,
      });
    }
    throw new Error(
      `Could not fork Sprite "${artifact.sprite}" at checkpoint ${artifact.checkpointId} into "${name}". ` +
        "Forking needs provider-backed Sprites; without it, only agents with no workspace files, skills or prepare step can use this provider.",
      { cause: error },
    );
  }
}

async function ensureWorkspaceRoot(
  connection: SandboxConnection<object>,
  workspaceRoot: string,
): Promise<void> {
  const result = await run(
    connection,
    'mkdir -p "$EVE_WORKSPACE_ROOT" 2>/dev/null || ' +
      '{ sudo -n mkdir -p "$EVE_WORKSPACE_ROOT" && sudo -n chown "$(id -u):$(id -g)" "$EVE_WORKSPACE_ROOT"; }',
    { EVE_WORKSPACE_ROOT: workspaceRoot },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Could not create the workspace root ${workspaceRoot} (exit ${result.exitCode}): ${result.stderr.trim()}`,
    );
  }
}

function recordedName(state: unknown): string | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const name = (state as { name?: unknown }).name;
  return typeof name === "string" && name !== "" ? name : undefined;
}
