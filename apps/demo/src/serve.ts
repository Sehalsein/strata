// The demo server as an ordinary Bun process.
//
//   bun src/serve.ts [--port 8460] [--home]
//
// --home: as a server on your home network, which shows "Who's watching?" (Alex, Sam and
// Kids) instead of asking to sign in. For the App Store screenshots.
import { createDemo, DEMO_ACCOUNT } from "./app";
import { bucketFrom } from "./links";
import { MemoryStore } from "./store";

const at = process.argv.indexOf("--port");
const port = Number(at > 0 ? process.argv[at + 1] : (process.env.PORT ?? 8460));
const home = process.argv.includes("--home");

const demo = createDemo({ store: new MemoryStore(), bucket: bucketFrom(process.env), home });
Bun.serve({ hostname: "0.0.0.0", port, fetch: (request) => demo.fetch(request) });
console.log(`Strata demo on http://localhost:${port}. ${home ? "Pick Alex, Sam or Kids" : `Sign in as ${DEMO_ACCOUNT.username} / ${DEMO_ACCOUNT.password}`}.`);
