import { laterFixture } from "./later";

// Disposable browser demo: every read and write stays in synthetic temp data.
const fixture = await laterFixture();
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 4318,
  fetch: fixture.handler,
});
console.log(`Synthetic cabinet: ${server.url}consideration`);
console.log(`Later library folder: ${fixture.root}`);
console.log(
  "Use http://127.0.0.1:8766 as the Later address; links are examples.",
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  server.stop(true);
  await fixture.close();
  process.exit(0);
}
process.on("SIGINT", close);
process.on("SIGTERM", close);
