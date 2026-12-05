import { badRequest, jsonResponse } from "../http.ts";
import { opencodeSessionId } from "../opencode.ts";
import type { OpenCodePromptState } from "../opencode-prompt.ts";
import { openCodePermissionsRead, openCodeService, replyOpenCodeForm, replyOpenCodePermission } from "../opencode-service.ts";
import { promptChanged, type ResponderAnswer } from "./shared.ts";

/** Whether herdr reports the pane running OpenCode on this session now: a card's binding, read again after an awaited lookup. */
async function openCodePaneOn(paneId: string, sessionID: string, openCodeState: OpenCodePromptState, deadlineAt: number): Promise<boolean> {
  const before = openCodeState.checkpoint();
  const snapshot = await openCodeState.snapshot(Math.max(1, deadlineAt - Date.now())).catch(() => null);
  if (!snapshot) return false;
  openCodeState.reconcile(snapshot.panes, before);
  const live = snapshot.panes.find((candidate) => candidate.pane_id === paneId);
  return !!live && live.agent === "opencode" && opencodeSessionId(live) === sessionID;
}

/** OpenCode 2's permission request, answered through its service by the request's id (dialogs/opencode.ts). */
export const openCodePermission: ResponderAnswer = {
  async answer(turn) {
    const { body, parsed: parsedPrompt, deadline, deadlineAt, openCodeState } = turn;
    if (!parsedPrompt.openCodePermission) return null;
    const { requestID, sessionID, decisions } = parsedPrompt.openCodePermission;
    const decision = Number.isInteger(body.option_index) ? decisions[body.option_index!] : undefined;
    if (decision === undefined || body.option_indices !== undefined || body.custom_text !== undefined || body.step_back !== undefined
      || body.step_index !== undefined || body.draft !== undefined) return badRequest("invalid_answer", "A valid option index is required.");
    const asking = turn.asking();
    if (!(await openCodePaneOn(body.pane_id, sessionID, openCodeState, deadlineAt)) || deadline.aborted) return promptChanged();
    // the service as it is right before the reply: still the one service.json names, and still a 2.x one
    const service = await openCodeService(turn.openCodeStateDir, deadline, { onWindows: true });
    const config = service && openCodePermissionsRead(service.version) ? service.config : null;
    if (!config) return jsonResponse({ error: { code: "service_unavailable", message: "OpenCode service is not available. Your answer has not been sent." } }, 502);
    const replied = await replyOpenCodePermission(config, sessionID, requestID, decision, deadline);
    if (replied.ok) {
      turn.delivered();
      turn.formAnswered();
      if (turn.asking() === asking) turn.endAsking();
      // answered: no read listing it from before the reply shows it again
      const entry = openCodeState.entries.get(body.pane_id);
      if (entry?.sessionID === sessionID && entry.permissions) entry.permissions = entry.permissions.filter((request) => request.id !== requestID);
      return jsonResponse({ ok: true });
    }
    if (replied.status === 0) return jsonResponse({ error: { code: "reply_unconfirmed", message: "OpenCode may have received your answer, but its reply did not arrive. Check the request before sending again." } }, 504);
    // answered meanwhile, from its terminal or another client
    if (replied.status === 404) return promptChanged();
    return jsonResponse({ error: { code: "reply_failed", message: `Failed to reply to OpenCode's permission request (HTTP ${replied.status}).` } }, 502);
  },
};

/** OpenCode 2's question form, a field at a time: each answer kept in the pane's draft, the last one sent through its service. */
export const openCodeQuestion: ResponderAnswer = {
  async answer(turn) {
    const { body, parsed: parsedPrompt, deadline, deadlineAt, openCodeState } = turn;
    const openCodeForm = parsedPrompt.openCodeForm;
    if (!openCodeForm) return null;
    if (!openCodeForm.available) return jsonResponse({ error: { code: "service_unavailable", message: "OpenCode service is not available. Your answer has not been sent." } }, 502);
    const state = openCodeForm.state;
    const asking = turn.asking();
    const current = (): boolean => !deadline.aborted
      && openCodeState.entries.get(body.pane_id) === state && state.revision === openCodeForm.revision
      && turn.asking() === asking && asking?.content === parsedPrompt.id;
    // The lookup above awaited HTTP. Neither its pane nor its form is a live binding now.
    const stillBound = async (): Promise<boolean> =>
      current() && await openCodePaneOn(body.pane_id, openCodeForm.sessionID, openCodeState, deadlineAt) && current();
    if (!(await stillBound())) return promptChanged();
    const navigating = body.step_back === true || body.step_index !== undefined;
    const supplied = [
      body.option_index !== undefined,
      body.option_indices !== undefined,
      body.custom_text !== undefined,
    ].filter(Boolean).length;
    const combined = parsedPrompt.multi_select && body.option_indices !== undefined && body.custom_text !== undefined && body.option_index === undefined;
    if (supplied !== 1 && !navigating && !combined) return badRequest("invalid_answer", "Exactly one answer is required.");
    if ((supplied > 1 && !combined) || (navigating && supplied !== 0) || (body.step_back === true && body.step_index !== undefined)
      || (!navigating && body.draft !== undefined)) return badRequest("invalid_answer", "Exactly one answer is required.");

    if (navigating) {
      let targetStep = openCodeForm.stepIndex - 1;
      if (body.step_index !== undefined) {
        if (!Number.isInteger(body.step_index) || body.step_index < 0 || body.step_index >= openCodeForm.stepIndex) {
          return badRequest("invalid_answer", "Invalid step index to step back to.");
        }
        targetStep = body.step_index;
      }
      if (targetStep < 0) {
        return badRequest("invalid_answer", "Cannot step back from the first step.");
      }

      const draft = state.draft ? { ...state.draft, answers: { ...state.draft.answers } } : {
        formId: openCodeForm.formId,
        stepIndex: targetStep,
        answers: {},
        updatedAt: openCodeState.now(),
      };
      if (body.draft !== undefined) {
        if (typeof body.draft !== "object" || body.draft === null
          || !Array.isArray(body.draft.option_indices) || typeof body.draft.custom_text !== "string"
          || body.draft.custom_text.length > 12_000
          || body.draft.option_indices.some((index) => !Number.isInteger(index) || index < 0 || index >= openCodeForm.options.length)
          || (!parsedPrompt.multi_select && body.draft.option_indices.length > 1)
          || (parsedPrompt.custom_option_index === null && body.draft.custom_text !== "")) return badRequest("invalid_answer", "Invalid draft.");
        const selected = body.draft.option_indices.map((index) => openCodeForm.options[index]!.value);
        const custom = body.draft.custom_text;
        draft.answers[openCodeForm.fieldKey] = parsedPrompt.multi_select ? [...selected, ...(custom ? [custom] : [])] : custom || selected[0] || "";
      }
      if (JSON.stringify(draft.answers).length > 65_536) return badRequest("invalid_answer", "The form answers are too large.");
      draft.stepIndex = targetStep;
      draft.updatedAt = openCodeState.now();
      state.draft = draft;
      state.updatedAt = draft.updatedAt;
      state.revision++;
      turn.endAsking();
      return jsonResponse({ ok: true });
    }

    let answerValue: string | string[];
    if (body.custom_text !== undefined && body.option_indices === undefined) {
      if (typeof body.custom_text !== "string") return badRequest("invalid_answer", "Custom text must be a string.");
      const text = body.custom_text.trim();
      if ((!text && !parsedPrompt.optional) || text.length > 12_000 || (text && parsedPrompt.custom_option_index === null)) return badRequest("invalid_answer", "This prompt does not accept a custom answer.");
      answerValue = parsedPrompt.multi_select ? (text ? [text] : []) : text;
    } else if (body.option_indices !== undefined) {
      if (!Array.isArray(body.option_indices)) return badRequest("invalid_answer", "Option indices must be an array.");
      if (!parsedPrompt.multi_select || (body.option_indices.length === 0 && !combined && !parsedPrompt.optional)) return badRequest("invalid_answer", "This prompt requires one or more selections.");
      const choices = [...new Set(body.option_indices)];
      if (choices.some((c) => !Number.isInteger(c) || c < 0 || c >= openCodeForm.options.length)) {
        return badRequest("invalid_answer", "An option index is outside the displayed range.");
      }
      answerValue = choices.map((i) => openCodeForm.options[i]!.value);
      if (body.custom_text !== undefined) {
        if (typeof body.custom_text !== "string" || !body.custom_text.trim() || body.custom_text.length > 12_000 || parsedPrompt.custom_option_index === null) return badRequest("invalid_answer", "This prompt does not accept a custom answer.");
        answerValue.push(body.custom_text.trim());
      }
    } else {
      const index = body.option_index;
      if (!Number.isInteger(index) || index! < 0 || index! >= openCodeForm.options.length || index === parsedPrompt.custom_option_index || parsedPrompt.multi_select) {
        return badRequest("invalid_answer", "A valid option index is required.");
      }
      answerValue = openCodeForm.options[index!]!.value;
    }

    const draft = state.draft ? { ...state.draft, answers: { ...state.draft.answers } } : {
      formId: openCodeForm.formId,
      stepIndex: openCodeForm.stepIndex,
      answers: {},
      updatedAt: openCodeState.now(),
    };
    draft.answers[openCodeForm.fieldKey] = answerValue;
    if (JSON.stringify(draft.answers).length > 65_536) return badRequest("invalid_answer", "The form answers are too large.");
    draft.updatedAt = openCodeState.now();
    state.updatedAt = draft.updatedAt;

    const isLastStep = openCodeForm.stepIndex >= openCodeForm.totalSteps - 1;
    if (!isLastStep) {
      draft.stepIndex += 1;
      state.draft = draft;
      state.revision++;
      turn.endAsking();
      return jsonResponse({ ok: true });
    }

    const config = (await openCodeService(turn.openCodeStateDir, deadline, { onWindows: true }))?.config ?? null;
    if (!config) {
      return jsonResponse({ error: { code: "service_unavailable", message: "OpenCode service is not available." } }, 502);
    }

    if (!(await stillBound())) return promptChanged();
    const replyResult = await replyOpenCodeForm(config, openCodeForm.sessionID, openCodeForm.formId, draft.answers, deadline);
    if (replyResult.ok) {
      turn.delivered();
      // Only clean up this asking: another form/session may already have replaced it.
      if (openCodeState.entries.get(body.pane_id) === state && state.revision === openCodeForm.revision) {
        state.draft = undefined;
        state.form = null;
        state.listed = null;
        state.revision++;
        turn.formAnswered();
        if (turn.asking() === asking) turn.endAsking();
      }
      return jsonResponse({ ok: true });
    }
    if (replyResult.status === 0) return jsonResponse({ error: { code: "reply_unconfirmed", message: "OpenCode may have received your answer, but its reply did not arrive. Check the question before sending again." } }, 504);
    if (!current()) return promptChanged();
    if (replyResult.status === 409) {
      state.draft = undefined;
      state.form = null;
      state.listed = null;
      state.revision++;
      return jsonResponse({ error: { code: "prompt_changed", message: "The form has already been settled." } }, 409);
    }
    return jsonResponse({ error: { code: "reply_failed", message: `Failed to reply to OpenCode form (HTTP ${replyResult.status}).` } }, 502);
  },
};
