import { questionClosed } from "../codex-question.ts";
import { type AnswerTurn, KeyRefused, type ResponderAnswer } from "./shared.ts";

/** a Codex question its server says is answered (from the terminal, or as data) takes no key, whatever the screen still shows */
function stillAsked(turn: AnswerTurn): void {
  if (turn.agent === "codex" && questionClosed(turn.body.pane_id, turn.parsed)) throw new KeyRefused();
}

/** Codex's question, answered by keys where its own server does not take the answer as data (codex-question.ts) */
export const codexQuestion: ResponderAnswer = {
  async beforeKey(turn) { stillAsked(turn); },
  // the reads before the key yield: a question its server said meanwhile is answered takes none
  async beforeWrite(turn) { stillAsked(turn); },
};
