import { useSyncExternalStore } from "react";

export interface RemoteBotTurn {
  id: string;
  role: "user" | "assistant" | "error";
  content: string;
  attachments?: unknown[];
  model?: string;
  elapsedMs?: number;
  promptForRetry?: string;
}

export interface RemoteGroupTurn {
  id: string;
  role: "user" | "assistant" | "error";
  senderBotId?: string | null;
  senderName: string;
  content: string;
  attachments?: unknown[];
  durationMs?: number | null;
  promptForRetry?: string;
  modeForRetry?: "mention" | "arena" | "relay";
}

interface RemoteBotState {
  messages: RemoteBotTurn[];
  threadId: string | null;
  workspaceRoot?: string | null;
  sending: boolean;
  activeRequestId: string | null;
}

interface RemoteGroupState {
  messages: RemoteGroupTurn[];
  threadId: string | null;
  workspaceRoot?: string | null;
  awaitingUser: boolean;
  sending: boolean;
  activeRequestId: string | null;
}

const BOT_STORAGE_PREFIX = "phi-remote-bot-chat:";
const GROUP_STORAGE_PREFIX = "phi-remote-group-chat:";
const MAX_PERSISTED_MESSAGES = 80;

const botStates = new Map<string, RemoteBotState>();
const botListeners = new Map<string, Set<() => void>>();

const groupStates = new Map<string, RemoteGroupState>();
const groupListeners = new Map<string, Set<() => void>>();

function notify(map: Map<string, Set<() => void>>, key: string) {
  const subs = map.get(key);
  if (!subs) return;
  for (const fn of subs) fn();
}

function readJson<T>(storageKey: string): T | null {
  try {
    const raw = localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function writeJson(storageKey: string, value: unknown) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(value));
  } catch {
    // 忽略配额或隐私模式写入失败
  }
}

function removeKey(storageKey: string) {
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // ignore
  }
}

// ─── Remote Bot Store ──────────────────────────────────────────────────────

export function getBotState(key: string): RemoteBotState {
  let state = botStates.get(key);
  if (!state) {
    const saved = readJson<RemoteBotTurn[]>(`${BOT_STORAGE_PREFIX}${key}`);
    const savedThread = readJson<string>(`${BOT_STORAGE_PREFIX}${key}:thread`);
    const savedWs = readJson<string>(`${BOT_STORAGE_PREFIX}${key}:ws`);
    state = {
      messages: Array.isArray(saved) ? saved : [],
      threadId:
        typeof savedThread === "string" && savedThread ? savedThread : null,
      workspaceRoot: typeof savedWs === "string" && savedWs ? savedWs : null,
      sending: false,
      activeRequestId: null,
    };
    botStates.set(key, state);
  }
  return state;
}

export function patchBotState(
  key: string,
  updater: (prev: RemoteBotState) => RemoteBotState,
) {
  const prev = getBotState(key);
  const rawNext = updater(prev);
  const next: RemoteBotState = {
    ...rawNext,
    workspaceRoot:
      rawNext.workspaceRoot !== undefined
        ? rawNext.workspaceRoot
        : (prev.workspaceRoot ?? null),
  };
  botStates.set(key, next);
  if (next.messages !== prev.messages) {
    const trimmed = next.messages.slice(-MAX_PERSISTED_MESSAGES);
    if (trimmed.length === 0) {
      removeKey(`${BOT_STORAGE_PREFIX}${key}`);
    } else {
      writeJson(`${BOT_STORAGE_PREFIX}${key}`, trimmed);
    }
  }
  if (next.threadId !== prev.threadId) {
    if (!next.threadId) {
      removeKey(`${BOT_STORAGE_PREFIX}${key}:thread`);
    } else {
      writeJson(`${BOT_STORAGE_PREFIX}${key}:thread`, next.threadId);
    }
  }
  if (next.workspaceRoot !== prev.workspaceRoot) {
    if (!next.workspaceRoot) {
      removeKey(`${BOT_STORAGE_PREFIX}${key}:ws`);
    } else {
      writeJson(`${BOT_STORAGE_PREFIX}${key}:ws`, next.workspaceRoot);
    }
  }
  notify(botListeners, key);
}

export function useRemoteBotState(key: string): RemoteBotState {
  return useSyncExternalStore(
    (onStoreChange) => {
      let subs = botListeners.get(key);
      if (!subs) {
        subs = new Set();
        botListeners.set(key, subs);
      }
      subs.add(onStoreChange);
      return () => {
        subs?.delete(onStoreChange);
        if (subs && subs.size === 0) botListeners.delete(key);
      };
    },
    () => getBotState(key),
  );
}

// ─── Remote Group Store ────────────────────────────────────────────────────

export function getGroupState(key: string): RemoteGroupState {
  let state = groupStates.get(key);
  if (!state) {
    const saved = readJson<{
      messages?: RemoteGroupTurn[];
      threadId?: string | null;
      workspaceRoot?: string | null;
      awaitingUser?: boolean;
    }>(`${GROUP_STORAGE_PREFIX}${key}`);
    state = {
      messages: Array.isArray(saved?.messages) ? saved.messages : [],
      threadId: typeof saved?.threadId === "string" ? saved.threadId : null,
      workspaceRoot:
        typeof saved?.workspaceRoot === "string" && saved.workspaceRoot
          ? saved.workspaceRoot
          : null,
      awaitingUser: Boolean(saved?.awaitingUser),
      sending: false,
      activeRequestId: null,
    };
    groupStates.set(key, state);
  }
  return state;
}

export function patchGroupState(
  key: string,
  updater: (prev: RemoteGroupState) => RemoteGroupState,
) {
  const prev = getGroupState(key);
  const rawNext = updater(prev);
  const next: RemoteGroupState = {
    ...rawNext,
    workspaceRoot:
      rawNext.workspaceRoot !== undefined
        ? rawNext.workspaceRoot
        : (prev.workspaceRoot ?? null),
  };
  groupStates.set(key, next);
  if (
    next.messages !== prev.messages ||
    next.threadId !== prev.threadId ||
    next.workspaceRoot !== prev.workspaceRoot ||
    next.awaitingUser !== prev.awaitingUser
  ) {
    const trimmed = next.messages.slice(-MAX_PERSISTED_MESSAGES);
    if (trimmed.length === 0 && !next.threadId && !next.workspaceRoot) {
      removeKey(`${GROUP_STORAGE_PREFIX}${key}`);
    } else {
      writeJson(`${GROUP_STORAGE_PREFIX}${key}`, {
        messages: trimmed,
        threadId: next.threadId,
        workspaceRoot: next.workspaceRoot ?? null,
        awaitingUser: next.awaitingUser,
      });
    }
  }
  notify(groupListeners, key);
}

export function useRemoteGroupState(key: string): RemoteGroupState {
  return useSyncExternalStore(
    (onStoreChange) => {
      let subs = groupListeners.get(key);
      if (!subs) {
        subs = new Set();
        groupListeners.set(key, subs);
      }
      subs.add(onStoreChange);
      return () => {
        subs?.delete(onStoreChange);
        if (subs && subs.size === 0) groupListeners.delete(key);
      };
    },
    () => getGroupState(key),
  );
}
