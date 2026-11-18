import { defineAgent } from "eve";
import { anthropic } from "eve/models/anthropic";
import { scriptedModel } from "./lib/scripted-model";

// With ANTHROPIC_API_KEY set, a real model drives the agent. Without it, a
// scripted stand-in plays a fixed sequence of tool calls, which is enough to
// exercise the sandbox.
export default defineAgent({
  model: process.env.ANTHROPIC_API_KEY ? anthropic() : scriptedModel(),
  modelContextWindowTokens: 64_000,
  // The Sprites SDK reads its own package.json when it loads, which fails
  // once it is bundled into the agent. Keeping it external avoids that.
  build: { externalDependencies: ["@fly/sprites"] },
});
