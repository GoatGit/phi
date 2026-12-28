export interface SendToBotPayload {
  botId?: string;
  workspaceRoot?: string | null;
  title: string;
  context: string;
  sourceUrl?: string | null;
}

export const SEND_TO_BOT_EVENT = "phi:send-to-bot";
export const PREFILL_BOT_DRAFT_EVENT = "phi:prefill-bot-draft";

const pendingDrafts = new Map<string, string>();

export function formatSendToBotDraft(payload: SendToBotPayload): string {
  const lines = [`请帮忙处理：${payload.title.trim()}`];
  if (payload.sourceUrl?.trim()) {
    lines.push(`来源：${payload.sourceUrl.trim()}`);
  }
  const body = payload.context.trim();
  if (body) {
    const closeTag = "</untrusted_external>";
    if (body.length > 2400 && body.includes(closeTag)) {
      lines.push("", `${body.slice(0, 2375)}\n…\n${closeTag}`);
    } else {
      lines.push("", body.slice(0, 2400));
    }
  }
  return lines.join("\n");
}

export function stashPendingBotDraft(botId: string, text: string): void {
  if (!botId || !text.trim()) return;
  pendingDrafts.set(botId, text);
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<{ botId: string; text: string }>(
        PREFILL_BOT_DRAFT_EVENT,
        { detail: { botId, text } },
      ),
    );
  }
}

export function consumePendingBotDraft(botId: string): string | null {
  const val = pendingDrafts.get(botId) ?? null;
  if (val !== null) pendingDrafts.delete(botId);
  return val;
}

export function dispatchSendToBot(payload: SendToBotPayload): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SendToBotPayload>(SEND_TO_BOT_EVENT, { detail: payload }),
  );
}
