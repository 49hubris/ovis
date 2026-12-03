import { FAP_CONTRACT, FAP_FACE, LEGACY_CONTRACT, LEGACY_TOOL_SCHEMAS, TOOL_SCHEMAS, fapCallName, harnessVerb, isRecord, legacyVerb, refuse, type Contract } from "../shared/harness-tool.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mergeEnvLayers } from "../server/legacy-env.ts";
import { callAsPane, callHarness, streamEvents, type NoOvis, type ToolDoor } from "../server/agent-tools/mcp.ts";
import { defaultStateDir } from "../server/update-state.ts";
import { readPluginSettings } from "./plugin-settings.ts";

const ANSWER_FLAGS = ["question_id", "choice", "choices", "text"];
/**
 * This command has no fallback to the owner's HTTP door or another run. With a launch's token (OVIS_AGENT_SOCKET and
 * OVIS_AGENT_TOKEN_FILE, even one alone) it uses that run only; with neither it asks as the hc pane it runs in, which
 * the server proves on every call while local starts are enabled (docs/harness-tool.md).
 * `ovis agent call <name> [--params '<json>']` makes one call of FAP as its spec names it (thread_create, thread_send,
 * ..., and `events`), with its parameters as JSON on stdin or in --params, and prints the JSON answer (docs/fap.md).
 * Ovis's earlier fap/1 calls (`open`, `send`, `read`, `interrupt`, `close`) and ovis-harness/0 verbs (`start`, `wait`,
 * `result`, `ask`, `answer`, `stop`) still work for one release and answer as they did.
 */
export async function runAgent(words: readonly string[]): Promise<number> {
  const [word, ...rest] = words;
  const verb = word === "list" ? "ls" : word === "cancel" ? "stop" : word;
  const bad = () => { console.log(JSON.stringify(refuse("bad_request", "Invalid command. See ovis agent --help."))); return 2; };
  if (verb === undefined) return bad();
  if (verb === "call") return call(rest);
  if (verb === "events") return events(rest, bad);
  const contract: Contract = verb === "scope" || harnessVerb(verb) ? FAP_CONTRACT : LEGACY_CONTRACT;
  const schema = verb === "scope" ? { properties: {} } : harnessVerb(verb) ? TOOL_SCHEMAS[verb] : legacyVerb(verb) ? LEGACY_TOOL_SCHEMAS[verb] : null;
  if (!schema) return bad();
  const properties: Record<string, unknown> = schema.properties;
  // fap/1 send takes an answer to the child's question as its second body
  const nested = contract === FAP_CONTRACT && verb === "send";
  const args: Record<string, unknown> = {};
  const answer: Record<string, unknown> = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg) return bad();
    if (arg === "--") { positional.push(...rest.slice(i + 1)); break; }
    if (arg === "--json") continue;
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    let name = arg.slice(2).replaceAll("-", "_");
    let value: unknown;
    if (verb === "read" && ["screen","state","result","transcript"].includes(name)) { value = name; name = "what"; }
    else { value = rest[++i]; if (value === undefined) return bad(); }
    const target = nested && ANSWER_FLAGS.includes(name) ? answer : args;
    if (target === args && !Object.hasOwn(properties, name) || Object.hasOwn(target, name)) return bad();
    if (name === "choice" || name === "choices") {
      const indexes = String(value).split(",");
      if (!indexes.every(v => /^\d+$/.test(v)) || name === "choice" && indexes.length !== 1) return bad();
      target[name] = name === "choice" ? Number(value) : indexes.map(Number);
    } else if (name === "timeout_s" || name === "wait_s") target[name] = Number(value);
    else if (name === "env") { try { target[name] = JSON.parse(String(value)); } catch { return bad(); } }
    else if (name === "place") {
      if (value === "parent" || value === "other") target[name] = { in: value };
      else { try { target[name] = JSON.parse(String(value)); } catch { return bad(); } }
    } else target[name] = value;
  }
  if (Object.keys(answer).length) args.answer = answer;
  for (const key of ["session","task"]) if (positional.length && Object.hasOwn(properties, key) && !(key in args)) args[key] = positional.shift();
  if (positional.length) return bad();
  const to = door();
  const value = "refused" in to ? refuse("not_granted", `${to.refused.message} ${to.refused.next_action}`)
    : "door" in to ? await callHarness(to.door, verb, args, contract) : await callAsPane(to.pane, verb, args, to.hint, contract, to.absent);
  console.log(JSON.stringify(value));
  return value.kind === "refusal" ? 1 : 0;
}

type Door = { door: ToolDoor } | { pane: string; hint: string | undefined; absent: NoOvis } | { refused: NoOvis };

/**
 * The socket and authority this shell calls with: its launch's token, or the hc pane it runs in. Each refusal made
 * here names what to change: an agent reads it, in a shell that may run another `ovis` than the app's, and left to
 * guess it tried a socket without its token.
 */
function door(): Door {
  const env = process.env, socket = env["OVIS_AGENT_SOCKET"], tokenFile = env["OVIS_AGENT_TOKEN_FILE"];
  if (socket !== undefined || tokenFile !== undefined) {
    if (socket && tokenFile) return { door: { socket, tokenFile } };
    const half = socket ? "OVIS_AGENT_SOCKET is set without OVIS_AGENT_TOKEN_FILE" : "OVIS_AGENT_TOKEN_FILE is set without OVIS_AGENT_SOCKET";
    return { refused: { message: `This shell has no Ovis agent run: ${half}, and a run's door takes both.`, next_action: "Unset OVIS_AGENT_SOCKET and OVIS_AGENT_TOKEN_FILE, then call again: the call is made as the terminal of Ovis this shell runs in." } };
  }
  // the state folder the running Ovis uses: a settings file may set OVIS_STATE_DIR over the environment, as plugin.ts reads it
  const settings = mergeEnvLayers([env, readPluginSettings(env, homedir())]);
  const pane = join(defaultStateDir(settings), "agent-tools", "hub.sock");
  return { pane, hint: env["HC_TERMINAL_ID"], absent: settings["OVIS_STATE_DIR"] ? notRunning(pane) : notThisOvis(pane, env) };
}

/** the state folder was named (the app's own `ovis` names its app's): that Ovis is not running, or its agent tools did not start */
const notRunning = (pane: string): NoOvis => ({
  message: `No Ovis answers at ${pane}: Ovis is not running, or its agent tools did not start. Nothing was sent.`,
  next_action: "Do not retry now: a person opens Ovis, or quits and reopens it.",
});

/**
 * No state folder was named, so this `ovis` looked where an install.sh install keeps its own: the desktop app keeps
 * its elsewhere, and only its own `ovis` (app/electron/src/terminalCommand.ts) names it. OVIS_CLI names that command
 * in the app's terminals; else the app's usual place on this PC, where it is there.
 */
function notThisOvis(pane: string, env: Record<string, string | undefined>): NoOvis {
  const usual = process.platform === "darwin" ? join(homedir(), "Library", "Application Support", "Ovis", "cli", "ovis")
    : join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "Ovis", "cli", "ovis");
  const app = env["OVIS_CLI"] || (existsSync(usual) ? usual : null);
  return {
    message: `No Ovis answers at ${pane}, where this ovis command looks when nothing names Ovis's state folder: it is not the ovis command of the Ovis app. Nothing was sent.`,
    next_action: app ? `Run the same command with "${app}" in place of ovis.` : "Run the same command with the Ovis app's own ovis command (Settings > About > Terminal command puts it on the PATH), in a terminal of Ovis.",
  };
}

/** `ovis agent call <name> [--params '<json>']`: one FAP call; `events` prints one line per event until its stream ends. */
async function call(words: readonly string[]): Promise<number> {
  const [name, flag, text, ...extra] = words;
  const error = (message: string) => { console.log(JSON.stringify({ kind: "error", error: { code: "invalid_arguments", message } })); return 2; };
  if (!name || extra.length > 0 || flag !== undefined && (flag !== "--params" || text === undefined)) return error("Usage: ovis agent call <name> [--params '<json>'] (or the JSON on stdin).");
  if (name !== "events" && name !== "scope" && !fapCallName(name)) {
    console.log(JSON.stringify({ kind: "error", error: { code: "unsupported", message: `Ovis does not offer ${name}.`, next_action: "Call one of the calls scope lists.", details: { op: name } } }));
    return 1;
  }
  let params: unknown;
  try { params = JSON.parse(text ?? (process.stdin.isTTY ? "{}" : (await Bun.stdin.text()).trim() || "{}")); } catch { return error("The parameters are not JSON."); }
  if (!isRecord(params)) return error("The parameters are not a JSON object.");
  if (name === "events") {
    const to = door();
    let failed = false;
    const print = (line: Record<string, unknown>) => { if (line.kind === "error") failed = true; console.log(JSON.stringify(line)); };
    if ("refused" in to) print(shellRefusal(to.refused));
    else await streamEvents(to, params, print, FAP_FACE);
    return failed ? 1 : 0;
  }
  const value = await callFace(name, params);
  console.log(JSON.stringify(value));
  return value.kind === "error" ? 1 : 0;
}

/** One FAP call (`ovis agent call`, `ovis browser`) with this shell's authority: its launch's token, or the hc pane it runs in. */
export async function callFace(name: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const to = door();
  if ("refused" in to) return shellRefusal(to.refused);
  return "door" in to ? await callHarness(to.door, name, params, FAP_FACE) : await callAsPane(to.pane, name, params, to.hint, FAP_FACE, to.absent);
}

const shellRefusal = (why: NoOvis): Record<string, unknown> => ({ kind: "error", error: { code: "scope_denied", ...why, details: { ovis_code: "not_granted" } } });

/** `ovis agent events [--session s] [--after-epoch e --after-seq n] --json`: one JSON line per event until the stream ends. */
async function events(words: readonly string[], bad: () => number): Promise<number> {
  const args: Record<string, unknown> = {};
  let epoch: string | undefined, seq: number | undefined;
  for (let i = 0; i < words.length; i++) {
    const word = words[i], value = words[i + 1];
    if (word === "--json") continue;
    if (value === undefined) return bad();
    if (word === "--session") args.session = value;
    else if (word === "--after-epoch") epoch = value;
    else if (word === "--after-seq" && /^\d+$/.test(value)) seq = Number(value);
    else return bad();
    i++;
  }
  if ((epoch === undefined) !== (seq === undefined)) return bad();
  if (epoch !== undefined) args.after = { epoch, seq };
  const to = door();
  let refused = false;
  const print = (line: Record<string, unknown>) => { if (line.kind === "refusal") refused = true; console.log(JSON.stringify(line)); };
  if ("refused" in to) { print(refuse("not_granted", `${to.refused.message} ${to.refused.next_action}`)); return 1; }
  await streamEvents(to, args, print);
  return refused ? 1 : 0;
}
