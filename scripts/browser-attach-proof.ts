/**
 * Prototype proof (lane browser-user-attach, not shipped): `ovis browser open/snapshot/click` drive the browser the
 * person uses, through the path the server's own browser has: the words as `ovis browser` reads them, the browser calls
 * (server/agent-tools/browser-calls.ts) with a launch's token, the CDP door, and ServerBrowser attached to a browser the
 * person opened to debugging (server/browser-host/chrome.ts ChromeSocket). Only the hop from the CLI to the server's hub,
 * which this does not change, is left out.
 *
 *   bun scripts/browser-attach-proof.ts <its DevToolsActivePort file | http://127.0.0.1:<port>>
 *
 * Run it only against a browser started with a profile of its own (--user-data-dir), never a person's real one.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserCalls } from "../server/agent-tools/browser-calls.ts";
import { ChromeSocket } from "../server/browser-host/chrome.ts";
import { ServerBrowser } from "../server/browser-host/host.ts";
import { browserWords } from "./plugin-browser.ts";

type Json = Record<string, unknown>;

const attach = process.argv[2];
if (attach === undefined) {
  console.error("usage: bun scripts/browser-attach-proof.ts <DevToolsActivePort file | http://127.0.0.1:<port>>");
  process.exit(2);
}

const PAGE = `<!doctype html><title>Attach proof</title><button onclick="document.getElementById('state').textContent = 'Saved'">Save</button><p id="state">Not saved</p>`;
const site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
const root = mkdtempSync(join(tmpdir(), "ovis-attach-proof-"));
const tokensDir = join(root, "tokens"), key = `claude-${randomBytes(16).toString("hex")}`, token = randomBytes(32).toString("base64url");
mkdirSync(tokensDir, { mode: 0o700 });
writeFileSync(join(tokensDir, `${key}.token`), token, { mode: 0o600 });
writeFileSync(join(tokensDir, `${key}.pane`), "p1", { mode: 0o600 });

const host = new ServerBrowser({
  dir: join(root, "browser"), tokensDir, program: () => null, attach: () => attach, enabled: () => true,
  rules: { policy: () => ({ blocked: ["example.com"], ovis: [] }), ownAddresses: () => [] },
});
await host.start();
const door = `http://127.0.0.1:${host.door.address}`;
const calls = new BrowserCalls({ grant: () => ({ key, url: door, token }), refusal: () => null, shots: join(root, "shots") });
const caller = { pane: "p1", kind: "claude" };
const ovis = async (...words: string[]): Promise<Json> => {
  const call = browserWords(words);
  if (typeof call === "string") throw new Error(call);
  return await calls.call(caller, call.name, call.params) as Json;
};

let failed = 0;
const check = (step: string, ok: boolean, seen: unknown): void => {
  if (!ok) failed++;
  console.log(JSON.stringify({ step, result: ok ? "PASS" : "FAIL", seen }));
};
const snapshotOf = (answer: Json): string => JSON.stringify(answer["snapshot"] ?? "");

// the person's own tab, open before any agent comes, over a connection of their own
const person = await ChromeSocket.connect(attach);
const { targetId: personTab } = await person.send("Target.createTarget", { url: `${site.url}person` }) as { targetId: string };
try {
  const version = await person.send("Browser.getVersion") as { product: string };
  check("browser", true, version.product);

  const opened = await ovis("open", `${site.url}agent`);
  check("ovis browser open", opened["kind"] === "ok" && snapshotOf(opened).includes('button \\"Save\\"'), opened);
  const agentTab = String(opened["tab"]);

  const snapshot = await ovis("snapshot");
  const ref = /button \\"Save\\" \[ref=(e\d+)\]/.exec(snapshotOf(snapshot))?.[1];
  check("ovis browser snapshot", ref !== undefined, snapshot["snapshot"]);

  const clicked = await ovis("click", ref ?? "e1");
  check("ovis browser click", snapshotOf(clicked).includes("Saved") && !snapshotOf(clicked).includes("Not saved"), clicked["snapshot"]);

  const tabs = await ovis("tabs", "list") as { tabs?: { tab: string }[] };
  check("agent sees only its own tabs", tabs.tabs?.length === 1 && tabs.tabs[0]?.tab === agentTab, tabs.tabs?.map((tab) => tab.tab));

  const windowOf = async (targetId: string) => (await person.send("Browser.getWindowForTarget", { targetId }) as { windowId: number }).windowId;
  const [agentWindow, personWindow] = [await windowOf(agentTab), await windowOf(personTab)];
  check("agent tab is in a window of its own", agentWindow !== personWindow, { agentWindow, personWindow });

  const blocked = await ovis("open", "https://example.com/");
  check("blocked site does not open", blocked["kind"] === "error", blocked["error"]);

  const reach = async (url: string) => String(((await ovis("evaluate", `fetch(${JSON.stringify(url)}, { mode: "no-cors" }).then(() => "loaded", () => "refused")`))["result"] as Json | undefined)?.["text"] ?? "");
  const [allowed, refusedSite, refusedOvis] = [await reach("https://example.org/"), await reach("https://example.com/"), await reach(`${door}/json/version`)];
  check("a page's request to a blocked site is refused", allowed.includes("loaded") && refusedSite.includes("refused"), { allowed, refusedSite });
  check("a page's request to Ovis itself is refused", refusedOvis.includes("refused"), refusedOvis);

  await host.stop(false);
  const { targetInfos } = await person.send("Target.getTargets") as { targetInfos: { targetId: string }[] };
  const left = targetInfos.map((info) => info.targetId);
  check("turning it off closes only the agent's tab", !left.includes(agentTab) && left.includes(personTab), { agentTab, personTab, left: left.length });
  check("the person's browser keeps running", (await person.send("Browser.getVersion").then(() => true, () => false)), null);
} finally {
  await host.stop(false);
  await person.send("Target.closeTarget", { targetId: personTab }).catch(() => {});
  person.close();
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
}
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
