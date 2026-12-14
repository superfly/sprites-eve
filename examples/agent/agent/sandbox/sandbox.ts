import { defineSandbox } from "eve/sandbox";
import { SpritesSandbox } from "@flydotio/sprites-eve";

// Reads SPRITES_TOKEN. The files under ./workspace and this prepare step are
// baked into a template Sprite at build time; each session forks it.
export const environment = SpritesSandbox.environment({
  namespace: "eve-example",
  prepare: async (sandbox) => {
    const result = await sandbox.run({ command: "echo 'made by prepare' > prepared.txt" });
    if (result.exitCode !== 0) throw new Error(result.stderr);
  },
});

export default defineSandbox(() => environment.open());
