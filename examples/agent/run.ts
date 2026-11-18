// Drives the example over eve's HTTP API: one session, two turns, then ends
// the session so eve deletes its Sprite.
//
//   SPRITES_TOKEN=... npx eve dev --no-ui --port 2917     (in one terminal)
//   node run.ts                                            (in another)
//
// Against a built server, set EVE_EXAMPLE_PASSWORD for both `eve start` and
// this script, and point EVE_URL at it.
import { Client } from "eve/client";

const password = process.env.EVE_EXAMPLE_PASSWORD;
const client = new Client({
  baseUrl: process.env.EVE_URL ?? "http://127.0.0.1:2917",
  ...(password ? { auth: { basic: { username: "example", password } } } : {}),
});
console.log("health:", (await client.health()).status);

type Delivery = Awaited<ReturnType<typeof client.sessions.create>>["delivery"];

async function show(label: string, delivery: Delivery): Promise<void> {
  console.log(`\n== ${label}`);
  for await (const event of delivery.stream()) {
    const data = JSON.stringify((event as { data?: unknown }).data ?? {});
    if (event.type.startsWith("call.") || event.type.startsWith("sandbox.")) {
      console.log(`  ${event.type} ${data.slice(0, 600)}`);
    } else if (event.type === "content.completed") {
      console.log(`  ${event.type} ${data.slice(0, 2500)}`);
    } else if (event.type.endsWith(".failed") || event.type.includes("error")) {
      console.log(`  ${event.type} ${data.slice(0, 1500)}`);
    }
  }
  const result = await delivery.result();
  console.log(`  -> ${result.status}`);
  if (result.status === "failed") console.log(`  ${JSON.stringify(result.error)}`);
}

const { session, delivery } = await client.sessions.create({ message: "Take the sandbox tour." });
console.log("session:", session.id);
await show("turn 1: tour", delivery);
await show("turn 2: persist", await session.send("Check that the file persists."));

if (process.env.KEEP_SESSION !== "1") {
  // Ending closes the stream, which can beat the delivery's own settle event.
  await (await session.end({ reason: "example finished" })).result().catch(() => {});
  console.log("\nsession ended");
}
