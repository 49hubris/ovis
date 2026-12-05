import type { HerdrPane, PromptAnswer } from "../../shared/protocol.ts";
import type { ParsedPrompt } from "../dialogs/shared.ts";
import { jsonResponse } from "../http.ts";
import type { OpenCodePromptState } from "../opencode-prompt.ts";

/** A key an answer must not send: the card it was for is no longer the one asked, or no longer the agent's. */
export class KeyRefused extends Error {}

/** The request a card read from its agent's record is no longer the one the record holds open (record-cards.ts). */
export class RecordChanged extends KeyRefused {}

export function promptChanged(): Response {
  return jsonResponse({ error: { code: "prompt_changed", message: "The interactive prompt changed; reopen it and try again." } }, 409);
}

export function untilAborted<T>(look: Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  const settled = look.catch(() => undefined);
  if (!signal) return settled;
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const stop = (): void => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    void settled.then((value) => { signal.removeEventListener("abort", stop); resolve(value); });
  });
}

/**
 * One answer to the card a pane shows, read again and matched in the pane's queue (prompt.ts answerPrompt): what a
 * responder's own part of it reads, and the marks it leaves on the pane's asking.
 */
export interface AnswerTurn {
  readonly body: PromptAnswer;
  readonly agent: string;
  readonly pane: HerdrPane;
  readonly parsed: ParsedPrompt;
  /** the request's own: its client gave up on the answer */
  readonly signal: AbortSignal;
  /** the request's, or the answer's deadline */
  readonly deadline: AbortSignal;
  readonly deadlineAt: number;
  readonly openCodeState: OpenCodePromptState;
  readonly openCodeStateDir: string | undefined;
  /** the pane's asking now, compared by identity with the one the answer began under */
  asking(): { readonly content: string | null } | undefined;
  /** the pane's asking ended: the same drawing read after this is asked anew */
  endAsking(): void;
  /** the answer went to the agent with no key: a command the chat sent that opened this card has that as its evidence */
  delivered(): void;
  /** a form was answered: what the pane draws while it closes is no card for a moment */
  formAnswered(): void;
}

/**
 * A responder's own part of an answer to its card (prompt-answer/index.ts). The read, the match and the keys are the
 * shared path's; beforeKey and beforeWrite throw KeyRefused for a key that must not go.
 */
export interface ResponderAnswer {
  /** the card's answer with no key, through the agent's own service or extension; null leaves the card to its keys */
  answer?(turn: AnswerTurn): Promise<Response | null>;
  /** right before each key, after the agent's own look (beforeKey in prompt.ts) */
  beforeKey?(turn: AnswerTurn, signal: AbortSignal): Promise<void>;
  /** after the read that showed the card still asked (`same`), right before its key is written */
  beforeWrite?(turn: AnswerTurn, last: {
    same: (shown: ParsedPrompt | null, screen: string, settled: ParsedPrompt | null) => boolean;
    readUntil: number;
  }): Promise<void>;
}
