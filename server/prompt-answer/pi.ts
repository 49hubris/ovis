import { agentProcesses } from "../conversation.ts";
import { paneProcessInfo } from "../herdr/client.ts";
import { isPiProcess } from "../pi.ts";
import { answerPiAskUser } from "../pi-ask-bridge.ts";
import { type AnswerTurn, KeyRefused, type ResponderAnswer } from "./shared.ts";

class PiNotInFront extends KeyRefused {}

/**
 * Whether pi itself holds the pane's input, as ompOwnsInput asks for omp: the screen pi leaves behind
 * when it ends, its last dialog with one line of the shell's under it, reads like a dialog over an
 * extension's status line (piFooterLines), and a key answered there would go to the shell. herdr
 * names an omo pane pi too, and omo is pi's own build. Unknown (herdr did not answer) is not pi's.
 * Windows lists no foreground process group: read as before. A cancelled answer's signal is not
 * awaited here: its moves end as they did before this look (the answer path decides on cancelling).
 */
export async function piOwnsInput(paneId: string): Promise<boolean> {
  if (process.platform === "win32") return true;
  const info = await paneProcessInfo(paneId).catch(() => null);
  return (info?.foreground_processes ?? []).some((entry) => isPiProcess(entry.argv ?? [])
    || agentProcesses([entry], "pi").length > 0 || agentProcesses([entry], "omo").length > 0);
}

/** a key-driven card of pi's own goes to pi only while pi holds the pane */
async function beforeKey(turn: AnswerTurn): Promise<void> {
  if (!(await piOwnsInput(turn.body.pane_id))) throw new PiNotInFront();
}

/** pi's other cards, answered by keys */
export const piKeys: ResponderAnswer = { beforeKey };

/**
 * pi's select and confirm compare by the dialog drawn, which pi leaves on the screen when it ends, and a dialog moved
 * off its first row has no card to compare: pi must still hold the pane after the read right before the key too
 */
export const piDialog: ResponderAnswer = {
  beforeKey,
  async beforeWrite(turn) {
    if (!(await piOwnsInput(turn.body.pane_id))) throw new KeyRefused();
  },
};

/** @eko24ive/pi-ask's ask_user form, answered through pi-ask's own submit event (pi-ask-bridge.ts), never by a key. */
export const piAskUser: ResponderAnswer = {
  beforeKey,
  async answer(turn) {
    const { body, parsed } = turn;
    if (!parsed.piAskUser) return null;
    const { response, answered } = await answerPiAskUser(body.pane_id, parsed, body, turn.deadline);
    if (response.ok) turn.endAsking();
    if (answered) {
      turn.delivered();
      turn.formAnswered();
    }
    return response;
  },
};
