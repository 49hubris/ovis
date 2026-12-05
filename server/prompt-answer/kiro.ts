import { kiroRecord } from "../dialogs/kiro-record.ts";
import { liveScreen, parsePrompt } from "../dialogs/live.ts";
import { withRecord } from "../dialogs/record.ts";
import { kiroRecordStillOpenInFile } from "../kiro.ts";
import { KeyRefused, RecordChanged, type ResponderAnswer } from "./shared.ts";

/**
 * Kiro's approval with the command its session record holds (record-cards.ts). The record lookup right before the key
 * yields: the live screen and cursor are read again right after it, then the bound messages file is read synchronously
 * as the last step before the write, so a cursor move during the lookup cannot commit the wrong option and a record
 * change during the final screen read cannot take the key either.
 */
export const kiroApproval: ResponderAnswer = {
  async beforeWrite(turn, { same, readUntil }) {
    const record = turn.parsed.record;
    if (record === undefined) return;
    const afterRecord = await Promise.race([liveScreen(turn.body.pane_id).catch(() => null), Bun.sleep(Math.max(0, readUntil - Date.now())).then(() => null)]);
    if (turn.signal.aborted || afterRecord === null || Date.now() > readUntil) throw new KeyRefused();
    const reparsed = parsePrompt("kiro", afterRecord);
    const rebound = reparsed?.responder === "kiro-approval" ? withRecord(reparsed, record, afterRecord, kiroRecord) : null;
    if (!same(rebound, afterRecord, rebound)) throw new KeyRefused();
    if (!kiroRecordStillOpenInFile(record.id, kiroRecord.pending)) throw new RecordChanged();
  },
};
