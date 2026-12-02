// Safe deploy to Cloudflare: `npm run deploy` (checks, deploys, then confirms the live site accepts the presenter PIN).
//   npm run deploy                 deploy the Worker named in wrangler.toml, check https://<PROD_URL>
//   npm run deploy -- --check      run every check, deploy nothing
//   npm run deploy -- --force      deploy even with uncommitted changes in the deployed files
// Before deploying, it refuses when:
//   - wrangler isn't logged in, or the account has no Worker by that name (a deploy would create a new, empty one)
//   - the Worker has no ADMIN_PIN or PRESENTER_KEY secret (the projector could never go Live)
//   - public/, worker/ or wrangler.toml have uncommitted changes (wrangler uploads the files on disk, not git)
// After deploying, it waits until the live site answers a wrong PIN with 401 (the PIN is set and the game instance
// has restarted with it; this can take about a minute) and the pages load. Otherwise it fails loudly.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const CHECK = args.includes("--check");
const FORCE = args.includes("--force");
const toml = readFileSync(ROOT + "wrangler.toml", "utf8");
const NAME = toml.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
const PROD_URL = (toml.match(/^#\s*production:\s*(\S+)/m)?.[1] || "").replace(/\/+$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => { console.error(`\n✗ ${msg}\n`); process.exit(1); };
const ok = (msg) => console.log(`✓ ${msg}`);
const wrangler = (...a) => {
  const r = spawnSync("npx", ["wrangler", ...a], { cwd: ROOT, encoding: "utf8", env: { ...process.env, CI: "1" } });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
};

if (!NAME) fail("wrangler.toml has no name.");
console.log(`Worker: ${NAME}${PROD_URL ? ` · live at ${PROD_URL}` : ""}${CHECK ? " · check only" : ""}\n`);

// 1. Logged in
const who = wrangler("whoami");
if (/not authenticated/i.test(who.out) || who.code) fail("wrangler isn't logged in. Run: npx wrangler login (with the Cloudflare account that owns the Worker).");
ok(`logged in (${who.out.match(/associated with the email (\S+)/)?.[1]?.replace(/\.$/, "") || "account"})`);

// 2. The Worker exists on this account, and it has the presenter PIN
const sec = wrangler("secret", "list", "--name", NAME);
if (/does not exist|10007/.test(sec.out)) fail(`This account has no Worker named "${NAME}". Check the name in wrangler.toml (the dashboard lists the account's Workers), or log in with the right account.`);
let names = [];
// The JSON list is the last thing wrangler prints (warnings before it can contain brackets too)
const list = sec.out.match(/^\[[\s\S]*\]\s*$/m)?.[0] || sec.out.slice(sec.out.lastIndexOf("\n[") + 1);
try { names = JSON.parse(list).map((s) => s.name); } catch {}
if (!names.includes("ADMIN_PIN") && !names.includes("PRESENTER_KEY"))
  fail(`The Worker "${NAME}" has no presenter PIN, so the projector could never go Live. Set it first:\n    npx wrangler secret put ADMIN_PIN --name ${NAME}`);
ok(`presenter secret set (${names.filter((n) => ["ADMIN_PIN", "PRESENTER_KEY"].includes(n)).join(", ")})`);

// 3. What's on disk is what's in git
const dirty = spawnSync("git", ["status", "--porcelain", "--", "public", "worker", "wrangler.toml"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
if (dirty && !FORCE) fail(`Uncommitted changes in the files that get deployed (wrangler uploads what's on disk):\n${dirty}\nCommit them, or deploy anyway with: npm run deploy -- --force`);
const head = spawnSync("git", ["log", "-1", "--format=%h %s"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
ok(dirty ? `deploying uncommitted changes (--force) on top of ${head}` : `clean: deploying ${head}`);

if (CHECK) { console.log("\nAll checks passed. Nothing deployed (--check)."); process.exit(0); }

// 4. Deploy
console.log("\nDeploying…");
const dep = wrangler("deploy", "--name", NAME);
if (dep.code) { console.error(dep.out); fail("wrangler deploy failed (output above)."); }
const devUrl = dep.out.match(/https:\/\/\S+\.workers\.dev/)?.[0];
const version = dep.out.match(/Current Version ID:\s*(\S+)/)?.[1];
ok(`deployed${version ? ` (version ${version})` : ""}`);

// 5. The live site: pages load, and the server knows the PIN (a wrong PIN gets 401, not 500)
const base = PROD_URL || devUrl;
if (!base) fail("Deployed, but there's no URL to check. Add a `# production: https://…` line to wrangler.toml.");
const page = await fetch(base + "/").then((r) => r.status).catch(() => 0);
if (page !== 200) fail(`${base}/ answered ${page || "nothing"}.`);
ok(`${base}/ loads`);
const check = () => fetch(base + "/api/admin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "check", pin: "not-the-pin" }) }).then((r) => r.status).catch(() => 0);
const t0 = Date.now();
let st = await check();
while (st !== 401 && st !== 403 && Date.now() - t0 < 180000) { await sleep(5000); st = await check(); }
if (st !== 401 && st !== 403) fail(`After 3 minutes the live server still doesn't accept the presenter PIN (a wrong PIN answers ${st}, not 401). The projector would stay in Host mode. Check the secret: npx wrangler secret list --name ${NAME}`);
ok(`the live server checks the presenter PIN (ready after ${Math.round((Date.now() - t0) / 1000)} s)`);
console.log(`\nDone. Open ${base}/ on the projector and enter the PIN.`);
