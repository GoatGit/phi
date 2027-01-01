/**
 * 插件统一稳定会话 ID 解析原语（I-049）。
 * 优先使用底层供应商会话 ID，避免 UI 视图 UUID 与实际 CLI 会话失配。
 */

export interface SessionIdCandidate {
  id?: string | null;
  providerSessionId?: string | null;
  resumeId?: string | null;
}

export function resolveStableProviderSessionId(
  session: SessionIdCandidate | null | undefined,
): string | null {
  if (!session) return null;
  const candidate =
    session.providerSessionId?.trim() ||
    session.resumeId?.trim() ||
    session.id?.trim() ||
    "";
  return candidate || null;
}
