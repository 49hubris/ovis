import { paneGet } from "../herdr/client.ts";
import { KeyRefused, type ResponderAnswer, untilAborted } from "./shared.ts";

class DshNotAsking extends KeyRefused {}

async function dshAsks(paneId: string, signal: AbortSignal): Promise<boolean> {
  const pane = await untilAborted(paneGet(paneId), signal);
  return pane?.agent === "dsh-tui" && pane.agent_status === "blocked";
}

/**
 * dsh-tui's question card goes to dsh only while herdr still reports it waiting on the user: a dsh that died under the
 * answer can leave its panel on the screen, with the shell after it taking the keys (a picker card at rest keeps main's keys)
 */
export const dshQuestion: ResponderAnswer = {
  async beforeKey(turn, signal) {
    if (!(await dshAsks(turn.body.pane_id, signal))) throw new DshNotAsking();
  },
};
