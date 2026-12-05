import type { ParsedPrompt } from "../dialogs/shared.ts";
import { codexQuestion } from "./codex.ts";
import { dshQuestion } from "./dsh.ts";
import { kiroApproval } from "./kiro.ts";
import { ompCard } from "./omp.ts";
import { openCodePermission, openCodeQuestion } from "./opencode.ts";
import { piAskUser, piDialog, piKeys } from "./pi.ts";
import type { ResponderAnswer } from "./shared.ts";

type Responder = ParsedPrompt["responder"];
/** every responder of an agent whose cards all take its checks: a new one fails the type check until it is listed */
type Family<Agent extends string> = Extract<Responder, `${Agent}-${string}`>;

/** Each responder's own part of an answer to its card; one not listed is answered by the shared path alone (prompt.ts). */
const RESPONDERS: Partial<Record<Responder, ResponderAnswer>> & Record<Family<"pi" | "omp">, ResponderAnswer> = {
  "opencode-permission": openCodePermission,
  "opencode-question": openCodeQuestion,
  "pi-ask-user": piAskUser,
  "pi-question": piDialog,
  "pi-confirm": piDialog,
  "pi-input": piKeys,
  "pi-model": piKeys,
  "pi-thinking": piKeys,
  "pi-ask-question": piKeys,
  "pi-ask-submit": piKeys,
  "pi-questionnaire-question": piKeys,
  "pi-questionnaire-submit": piKeys,
  "omp-question": ompCard,
  "omp-submit": ompCard,
  "omp-approval": ompCard,
  "omp-model": ompCard,
  "omp-handoff": ompCard,
  "omp-form": ompCard,
  "dsh-question": dshQuestion,
  "kiro-approval": kiroApproval,
  "codex-question": codexQuestion,
};

export function responderAnswer(responder: Responder): ResponderAnswer | undefined {
  return RESPONDERS[responder];
}
