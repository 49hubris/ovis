/**
 * The G3 card (FAP design 5.1, stage 5): a person's approval for one start on another PC, asked each time. The card shows
 * on the caller's own pane through the existing card surface (GET /api/pane/prompt, the prompt watch, the waiting status)
 * and is answered only by POST /api/pane/prompt/answer from the owner (access.ts ownerAccess). Its id is a fresh random
 * nonce, and it is tied to exactly what it shows: one run, one PC, one harness, folder and task, under the caller's key.
 * An answer settles that card once; a start runs at most once for it. Cards are kept on disk with their outcome, so a
 * restart neither forgets a start that went nor lets a key ask twice.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { CardText, InteractivePrompt, PromptAnswer } from "../../shared/protocol.ts";
import { isRecord } from "../../shared/harness-tool.ts";
import { englishOf, own } from "../dialogs/shared.ts";
import { showable } from "../approvals/hub.ts";
import { writePrivate } from "./runs.ts";

/** how long a card waits for a person before it lapses */
export const CARD_LIFETIME_MS = 10 * 60_000;
/** cards that wait at once on this PC; a run asks one thing at a time */
export const CARDS_PENDING_MAX = 8;
/** a run whose last card was denied or lapsed asks nothing more for this long: a person is not asked over and over */
export const CARD_COOLDOWN_MS = 2 * 60_000;
/** an Allow this soon after the card showed is refused: a click meant for the card before it lands on nothing */
export const CARD_SETTLE_MS = 1_000;
/** settled cards kept so that a repeated call with the same key gets the same outcome */
const CARDS_KEPT = 256;
/** the most of a task the card shows: a longer one is refused before a card is raised (hub.ts) */
export const CARD_TASK_MAX = 4_000;

export interface CardAsk {
  /** the run that asked, and the pane it asked from (where the card shows) */
  readonly run: string;
  readonly pane: string;
  readonly caller: string;
  readonly machine: { readonly id: string; readonly name: string; readonly kind: string; readonly server_id: string | null };
  readonly harness: string;
  readonly cwd: string | null;
  readonly task: string | null;
  readonly wire: string | null;
  readonly key: string;
}
export type CardState =
  | { readonly state: "pending" }
  | { readonly state: "approved" | "denied"; readonly by: string }
  | { readonly state: "lapsed" | "withdrawn"; readonly why: string };
export interface Card {
  readonly id: string;
  readonly ask: CardAsk;
  readonly created: number;
  state: CardState;
  /** when it stopped waiting, null while it waits */
  settledAt: number | null;
  /** the answer the start gave, once it ran: what a repeated call with the same key answers */
  outcome: object | null;
  /** settles once the card is no longer pending */
  readonly decided: Promise<void>;
}
type Answered = (card: Card) => void;

/** The fields a repeated ask must match for its key to stand for the same card. */
const same = (a: CardAsk, b: CardAsk) => a.machine.id === b.machine.id && a.harness === b.harness && a.cwd === b.cwd && a.task === b.task && a.wire === b.wire;

export class CrossPcCards {
  private readonly cards = new Map<string, Card>();
  private readonly settle = new Map<string, () => void>();
  private readonly listeners = new Set<Answered>();
  private readonly raised = new Set<Answered>();
  private file: string | null = null;
  constructor(private readonly now: () => number = Date.now) {}

  /** Keeps the cards in `file`: those it holds come back settled, and one that waited is withdrawn, as no person can answer it now. */
  persist(file: string): void {
    this.file = file;
    if (!existsSync(file)) return;
    let rows: unknown;
    try { rows = JSON.parse(readFileSync(file, "utf8")); } catch { rows = []; }
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!isRecord(row) || typeof row.id !== "string" || !isRecord(row.ask) || !isRecord(row.state) || typeof row.created !== "number" || this.cards.has(row.id)) continue;
      const state = row.state.state === "pending" ? { state: "withdrawn" as const, why: "Ovis restarted before a person answered." } : row.state as CardState;
      // a start that was under way when Ovis stopped is never made again: it may have gone through there
      const outcome = isRecord(row.outcome) ? row.outcome : state.state === "approved"
        ? { contract: "fap/1", kind: "refusal", error: { code: "unavailable", message: "Ovis restarted while starting on that PC: it may or may not have started there. Look at that PC." } } : null;
      this.cards.set(row.id, { id: row.id, ask: row.ask as unknown as CardAsk, created: row.created, state, settledAt: typeof row.settledAt === "number" ? row.settledAt : row.created, outcome, decided: Promise.resolve() });
    }
  }
  save(): void {
    if (this.file) writePrivate(this.file, JSON.stringify([...this.cards.values()].map(({ decided: _decided, ...card }) => card)));
  }

  /** The card this run raised under `key`, or "other" when the key was used for another ask. */
  find(ask: CardAsk): Card | "other" | undefined {
    this.lapse();
    const card = [...this.cards.values()].find(c => c.ask.run === ask.run && c.ask.key === ask.key);
    return card && !same(card.ask, ask) ? "other" : card;
  }
  raise(ask: CardAsk): Card | "run_waits" | "full" {
    this.lapse();
    const cards = [...this.cards.values()];
    if (cards.some(c => c.ask.run === ask.run && c.state.state === "pending")) return "run_waits";
    if (cards.some(c => c.ask.run === ask.run && c.state.state !== "approved" && c.settledAt !== null && this.now() - c.settledAt < CARD_COOLDOWN_MS)) return "full";
    if (cards.filter(c => c.state.state === "pending").length >= CARDS_PENDING_MAX) return "full";
    const { promise, resolve } = Promise.withResolvers<void>();
    const card: Card = { id: `fap-on.${randomBytes(16).toString("hex")}`, ask, created: this.now(), state: { state: "pending" }, settledAt: null, outcome: null, decided: promise };
    this.cards.set(card.id, card);
    this.settle.set(card.id, resolve);
    this.trim();
    this.save();
    for (const listener of this.raised) listener(card);
    return card;
  }
  shown(pane: string): Card | undefined {
    this.lapse();
    return [...this.cards.values()].find(c => c.ask.pane === pane && c.state.state === "pending");
  }
  /** A person's answer from the card (`by`: the device that answered): option 0 denies, option 1 allows once. */
  answer(body: PromptAnswer, by: string): "answered" | "changed" | "invalid" {
    this.lapse();
    const card = this.cards.get(body.prompt_id);
    if (!card || card.ask.pane !== body.pane_id || card.state.state !== "pending") return "changed";
    const { option_index: index } = body;
    if (body.option_indices !== undefined || body.custom_text !== undefined || body.step_back !== undefined || body.step_next !== undefined
      || body.step_index !== undefined || body.draft !== undefined || (index !== 0 && index !== 1)) return "invalid";
    // a task the card cannot show in full is never allowed from it, nor an Allow that came before the card could be read
    if (index === 1 && (!shownWhole(card.ask) || this.now() - card.created < CARD_SETTLE_MS)) return "invalid";
    this.decide(card, { state: index === 1 ? "approved" : "denied", by });
    return "answered";
  }
  /** Withdraws every pending card `which` names: the grant it was asked under is gone. */
  withdraw(which: (card: Card) => boolean, why: string): void {
    for (const card of this.cards.values()) if (card.state.state === "pending" && which(card)) this.decide(card, { state: "withdrawn", why });
  }
  onAnswer(listener: Answered): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  /** Told of each card as it is raised: the pane it shows on is read again at once, not at the next tick. */
  onRaise(listener: Answered): () => void { this.raised.add(listener); return () => { this.raised.delete(listener); }; }

  private decide(card: Card, state: CardState): void {
    card.state = state;
    card.settledAt = this.now();
    this.settle.get(card.id)?.();
    this.settle.delete(card.id);
    this.save();
    if (state.state === "approved" || state.state === "denied") for (const listener of this.listeners) listener(card);
  }
  private lapse(): void {
    for (const card of this.cards.values()) {
      if (card.state.state === "pending" && this.now() - card.created >= CARD_LIFETIME_MS) this.decide(card, { state: "lapsed", why: "No person answered in time." });
    }
  }
  private trim(): void {
    for (const card of this.cards.values()) {
      if (this.cards.size <= CARDS_KEPT) return;
      if (card.state.state !== "pending") this.cards.delete(card.id);
    }
  }
}

function shownWhole(ask: CardAsk): boolean {
  return ask.task === null || ask.task.length <= CARD_TASK_MAX && showable(ask.task);
}

const TITLE = own("Start an agent on another PC");
const ALLOW = own("Allow once");
const DENY = own("Deny");
const INCOMPLETE = own("This request cannot be shown in full. Press F4 in the terminal to read it.");

/** The card as the chat draws it: who asks, which PC, which agent, the folder and the task, with Deny first and Allow once. */
export function crossPcCard(card: Card): InteractivePrompt {
  const { ask } = card;
  const whole = shownWhole(ask);
  const reach = own(ask.machine.kind === "hc" ? "no Ovis there: the terminal only" : "its own Ovis runs it");
  const body: CardText = whole
    ? own("Asked by: {caller}\nPC: {pc} ({reach})\nAgent: {harness}\nFolder: {folder}\nTask: {task}\n\nAllowing opens one session there; what the agent sends it later needs no card.", {
      caller: ask.caller, pc: ask.machine.name, reach, harness: ask.wire ? `${ask.harness} (${ask.wire})` : ask.harness,
      folder: ask.cwd ?? own("the PC's home folder"), task: ask.task ?? own("(none)") })
    : INCOMPLETE;
  const question = own("Start {harness} on {pc}?", { harness: ask.harness, pc: ask.machine.name });
  const options = whole ? [DENY, ALLOW] : [DENY];
  return {
    id: card.id, agent: "ovis", kind: "approval", title: englishOf(TITLE), question: englishOf(question), body: englishOf(body),
    options: options.map(label => ({ label: englishOf(label), description: null })), multi_select: false, custom_option_index: null,
    own_text: { title: TITLE, question, body, labels: Object.fromEntries(options.map((label, i) => [i, label])) },
  };
}

export const crossPcCards = new CrossPcCards();
