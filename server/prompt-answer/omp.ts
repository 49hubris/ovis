import { ompTranscriptPath } from "../conversation.ts";
import { OmoAskReader, ompAsksAfter } from "../omo-ask.ts";
import { ompOpenCall } from "../omp-ask.ts";
import { KeyRefused, type ResponderAnswer, untilAborted } from "./shared.ts";

class OmpCallChanged extends KeyRefused {}

export const ompAskReader = new OmoAskReader(ompAsksAfter);

async function ompCallStillOpen(paneId: string, cwd: string, call: string, deadline: AbortSignal): Promise<boolean> {
  if (!cwd) return false;
  const open = await untilAborted((async () => {
    const path = (await ompTranscriptPath(paneId, cwd)).path;
    return ompOpenCall(ompAskReader.read(path), path);
  })(), deadline);
  return open === call;
}

/** an omp card read under an open ask call: that call is still the pane's one open call, as omp asking again takes none of its keys */
export const ompCard: ResponderAnswer = {
  async beforeKey(turn, signal) {
    const call = turn.agent === "omp" ? turn.parsed.ompCall : undefined;
    if (call !== undefined && !(await ompCallStillOpen(turn.body.pane_id, turn.pane.cwd ?? "", call, signal))) throw new OmpCallChanged();
  },
};
