import { MockLanguageModelV4 } from "ai/test";

// A stand-in for a language model: it plays a fixed sequence of tool calls,
// one per step, then answers with what the tools returned. It lets the
// example run through eve's real session, tool and sandbox machinery without
// model credentials. The prompt decides the sequence:
//
//   any prompt           the full tour below
//   "... persist ..."    one command, to check a later turn sees earlier files

type ToolCall = { readonly toolName: string; readonly input: Record<string, unknown> };

const TOUR: readonly ToolCall[] = [
  {
    toolName: "bash",
    input: { command: 'echo "user: $(id -un)"; echo "cwd: $PWD"; echo "agent marker: $AI_AGENT"; uname -sm' },
  },
  { toolName: "write_file", input: { filePath: "notes/hello.txt", content: "written by write_file\n" } },
  {
    toolName: "bash",
    input: { command: 'echo "appended by bash" >> notes/hello.txt && stat -c "owner: %U" notes/hello.txt' },
  },
  {
    toolName: "edit_file",
    input: { path: "notes/hello.txt", edits: [{ oldText: "written by write_file", newText: "written by write_file, then edited" }] },
  },
  { toolName: "read_file", input: { filePath: "notes/hello.txt" } },
  { toolName: "bash", input: { command: "cat seed.txt prepared.txt 2>&1 || true" } },
];

const PERSIST: readonly ToolCall[] = [
  { toolName: "bash", input: { command: 'cat notes/hello.txt; echo "host: $(hostname)"' } },
];

type PromptMessage = { readonly role: string; readonly content: unknown };

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

function nextStep(prompt: readonly PromptMessage[]) {
  const lastUser = prompt.findLastIndex((message) => message.role === "user");
  const userText = JSON.stringify(prompt[lastUser]?.content ?? "");
  const script = /persist/i.test(userText) ? PERSIST : TOUR;

  // Each tool message since the user's prompt is one completed step.
  const results = prompt
    .slice(lastUser + 1)
    .filter((message) => message.role === "tool")
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((part) => part?.type === "tool-result");

  const call = script[results.length];
  if (call !== undefined) return { call, index: results.length };

  const report = results
    .map((part, index) => `[${index + 1}] ${part.toolName}: ${JSON.stringify(part.output).slice(0, 700)}`)
    .join("\n");
  return { text: `Scripted run finished. Tool results:\n${report}` };
}

export function scriptedModel() {
  return new MockLanguageModelV4({
    provider: "scripted",
    modelId: "scripted-tour",
    doStream: async ({ prompt }) => {
      const step = nextStep(prompt as readonly PromptMessage[]);
      const parts =
        step.call !== undefined
          ? [
              {
                type: "tool-call" as const,
                toolCallId: `scripted-${step.index}-${Date.now()}`,
                toolName: step.call.toolName,
                input: JSON.stringify(step.call.input),
              },
              { type: "finish" as const, usage, finishReason: { unified: "tool-calls" as const, raw: undefined } },
            ]
          : [
              { type: "text-start" as const, id: "text" },
              { type: "text-delta" as const, id: "text", delta: step.text },
              { type: "text-end" as const, id: "text" },
              { type: "finish" as const, usage, finishReason: { unified: "stop" as const, raw: undefined } },
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of parts) controller.enqueue(part);
            controller.close();
          },
        }),
      };
    },
    doGenerate: async () => ({
      content: [{ type: "text", text: "Scripted model" }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    }),
  });
}
