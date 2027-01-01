import { useCallback, useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { exit } from "@tauri-apps/plugin-process";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";
import { terminalApi, type TerminalSession } from "@/lib/api/terminal";
import { dispatchGoldenFinger } from "@/lib/goldenFinger";
import type { AppId } from "@/lib/api";
import { hideNativeTerminal } from "./TerminalPane";
import { useTerminalTheme } from "./TerminalThemeMenu";
import {
  loadTerminalLayout,
  saveTerminalLayout,
  type SavedSplitNode,
} from "./layoutPersistence";
import {
  childPaneIds,
  contains,
  navigatePane,
  paneIds,
  pickSmartSplitDirection,
  rebalanceSplitTree,
  removePane,
  setRatioAtPath,
  splitAt,
  type DividerPath,
  type SplitDirection,
  type SplitNode,
} from "./splitTree";

/** 每个标签页一棵窗格树，键 `${appId}:${rootSessionId}`；没有键 = 单窗格标签页 */
type TreeMap = Record<string, SplitNode>;
const treeKey = (appId: AppId, rootId: string) => `${appId}:${rootId}`;

export function mergeTerminalSession(
  sessions: TerminalSession[],
  next: TerminalSession,
) {
  const prior = sessions.find((session) => session.id === next.id);
  if (
    prior &&
    (prior.generation > next.generation ||
      (prior.generation === next.generation && prior.sequence >= next.sequence))
  )
    return sessions;
  return prior
    ? sessions.map((session) => (session.id === next.id ? next : session))
    : [...sessions, next];
}
export const terminalAlive = (session: TerminalSession) =>
  ["checking", "starting", "running"].includes(session.phase);
const cwdKey = (app: AppId) => `phi.terminal.cwd.${app}`;
export interface TerminalLaunchDraft {
  appId: AppId;
  cwd: string;
  arguments: string;
}

export function useTerminalWorkspace(
  app: AppId,
  visible: boolean,
  canLeave: (proceed: () => void) => boolean,
  workspaceActionHandler?: ((action: string, id?: string) => boolean) | null,
) {
  const { t } = useTranslation();
  const [terminalTheme] = useTerminalTheme();
  const [supportedApps, setSupportedApps] = useState<AppId[]>([]);
  const [sessions, setSessions] = useState<TerminalSession[]>([]);
  const [selected, setSelected] = useState<Partial<Record<AppId, string>>>({});
  const [closeTarget, setCloseTarget] = useState<TerminalSession | null>(null);
  /** 确认框确认的是关一个窗格还是整棵树（页签 ×） */
  const closeTargetWholeTree = useRef(false);
  /** 工作区自定义分屏树关闭根标签时附带一并关闭的子窗格 */
  const closeTargetExtras = useRef<TerminalSession[]>([]);
  const [closing, setClosing] = useState(false);
  const [trees, setTrees] = useState<TreeMap>({});
  const [activePanes, setActivePanes] = useState<
    Partial<Record<AppId, string>>
  >({});
  const treesRef = useRef<TreeMap>({});
  treesRef.current = trees;
  const [hasSavedLayout, setHasSavedLayout] = useState(
    () => loadTerminalLayout().length > 0,
  );
  // 只有本次会话里实际创建/恢复过分屏树后，才允许持久化或清空 localStorage，避免启动水合阶段误删上次布局
  const treesEverNonEmptyRef = useRef(false);
  useEffect(() => {
    if (!isTauri()) return;
    if (Object.keys(trees).length > 0) {
      treesEverNonEmptyRef.current = true;
    }
    if (!treesEverNonEmptyRef.current) return;
    saveTerminalLayout(trees, sessions);
    setHasSavedLayout(loadTerminalLayout().length > 0);
  }, [trees, sessions]);
  const [defaultDirectory, setDefaultDirectory] = useState("");
  const [launchDraft, setLaunchDraft] = useState<TerminalLaunchDraft | null>(
    null,
  );
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [launchPending, setLaunchPending] = useState(false);
  const launching = useRef(false);
  const tombstones = useRef(new Set<string>());
  const current = sessions.find(
    (session) => session.appId === app && session.id === selected[app],
  );
  const upsert = useCallback((next: TerminalSession) => {
    if (tombstones.current.has(next.id)) return;
    setSessions((previous) => mergeTerminalSession(previous, next));
    if (next.phase === "running")
      localStorage.setItem(cwdKey(next.appId), next.launchCwd);
  }, []);
  useEffect(() => {
    if (!isTauri()) return;
    const hide = () => {
      void hideNativeTerminal().catch(() => {});
    };
    hide();
    window.addEventListener("pagehide", hide);
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const capabilities = await terminalApi.capabilities();
        if (disposed) return;
        setSupportedApps(capabilities.supported ? capabilities.apps : []);
        setDefaultDirectory(capabilities.defaultCwd);
        if (!capabilities.supported) return;
        unlisten = await listen<TerminalSession>(
          "terminal://changed",
          (event) => {
            if (!disposed) upsert(event.payload);
          },
        );
        if (disposed) {
          unlisten();
          return;
        }
        const existing = await terminalApi.list();
        if (!disposed) existing.forEach(upsert);
      } catch {
        if (!disposed) toast.error(t("terminal.unavailable"));
      }
    })();
    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("pagehide", hide);
      hide();
    };
  }, [upsert, t]);

  const newTerminal = (directory?: string) => {
    if (!supportedApps.includes(app)) return;
    const proceed = () => {
      if (launching.current) return;
      setLaunchError(null);
      setLaunchDraft({
        appId: app,
        cwd:
          directory ??
          current?.launchCwd ??
          localStorage.getItem(cwdKey(app)) ??
          defaultDirectory,
        arguments: current?.launchArgs ?? "",
      });
    };
    if (!canLeave(proceed)) proceed();
  };
  /**
   * 在指定应用、指定目录开一个会话并切到它（任务看板用）。
   * 与 `newTerminal` 的区别：不走启动弹窗，不依赖当前侧栏应用。
   * `argumentsText` 是已经按 shell 规则转义好的 CLI 参数——任务看板把任务内容
   * 直接交给 worker，否则会话开起来只是个空终端，还得人再打一遍。
   */
  const launchSession = async (
    targetApp: AppId,
    cwd: string,
    argumentsText = "",
  ) => {
    if (!supportedApps.includes(targetApp)) {
      throw new Error("terminal-unsupported");
    }
    const session = await terminalApi.create(targetApp, cwd, argumentsText, {
      theme: terminalTheme,
      dark: document.documentElement.classList.contains("dark"),
    });
    upsert(session);
    setSelected((previous) => ({ ...previous, [targetApp]: session.id }));
    return session;
  };
  /**
   * 从别处（任务详情）跳到一个已经存在的会话。
   *
   * 会话表只是本地镜像：应用重启后后端不再持有那个会话，表里的旧记录也可能
   * 已经过期。所以先跟后端对一次，对不上就返回 false，让调用方说清「会话已结束」，
   * 而不是把人切到一个空白终端页。
   */
  const openSession = async (targetApp: AppId, sessionId: string) => {
    try {
      const existing = await terminalApi.list();
      existing.forEach(upsert);
      if (!existing.some((session) => session.id === sessionId)) return false;
    } catch {
      return false;
    }
    setSelected((previous) => ({ ...previous, [targetApp]: sessionId }));
    return true;
  };
  const cancelLaunch = () => {
    if (!launching.current) setLaunchDraft(null);
  };
  const startTerminal = async (cwd: string, argumentsText: string) => {
    if (!launchDraft || launching.current) return;
    launching.current = true;
    setLaunchPending(true);
    setLaunchError(null);
    try {
      const session = await terminalApi.create(
        launchDraft.appId,
        cwd,
        argumentsText,
        {
          theme: terminalTheme,
          dark: document.documentElement.classList.contains("dark"),
        },
      );
      upsert(session);
      setSelected((previous) => ({ ...previous, [session.appId]: session.id }));
      setLaunchDraft(null);
    } catch (error) {
      const code = String(error);
      setLaunchError(
        ["invalid-directory", "invalid-arguments"].includes(code)
          ? code
          : "createFailed",
      );
    } finally {
      launching.current = false;
      setLaunchPending(false);
    }
  };
  /** 会话所属标签页的根会话：在树里则取树根，否则它自己 */
  const rootIdOf = (sessionId: string): string => {
    for (const [key, tree] of Object.entries(treesRef.current)) {
      if (contains(tree, sessionId)) return key.split(":")[1];
    }
    return sessionId;
  };
  const treeContaining = (sessionId: string): SplitNode | null => {
    for (const tree of Object.values(treesRef.current)) {
      if (contains(tree, sessionId)) return tree;
    }
    return null;
  };
  const noteFocus = (sessionId: string) => {
    const session = sessions.find((item) => item.id === sessionId);
    if (session)
      setActivePanes((previous) => ({
        ...previous,
        [session.appId]: sessionId,
      }));
  };
  const focusPane = (sessionId: string) => {
    const proceed = () => noteFocus(sessionId);
    if (!canLeave(proceed)) proceed();
  };
  const focusRelative = (sessionId: string, delta: 1 | -1) => {
    const tree = treeContaining(sessionId);
    const next = tree ? navigatePane(tree, sessionId, delta) : null;
    if (next) focusPane(next);
  };
  const splitPane = (sessionId: string, direction: SplitDirection) => {
    const source = sessions.find((session) => session.id === sessionId);
    if (!source || !supportedApps.includes(source.appId) || launching.current)
      return;
    launching.current = true;
    // 分屏新窗格沿用源窗格的目录与参数（Ghostty 的 new_split 语义：不弹对话框）
    terminalApi
      .create(source.appId, source.launchCwd, source.launchArgs, {
        theme: terminalTheme,
        dark: document.documentElement.classList.contains("dark"),
      })
      .then((session) => {
        upsert(session);
        const rootId = rootIdOf(sessionId);
        setTrees((previous) => {
          const key = treeKey(source.appId, rootId);
          const tree = previous[key] ?? { kind: "pane", id: rootId };
          return {
            ...previous,
            [key]: rebalanceSplitTree(
              splitAt(tree, sessionId, direction, session.id),
            ),
          };
        });
        setActivePanes((previous) => ({
          ...previous,
          [source.appId]: session.id,
        }));
      })
      .catch(() => toast.error(t("terminal.createFailed")))
      .finally(() => {
        launching.current = false;
      });
  };
  const resizeDivider = (
    sessionId: string,
    path: DividerPath,
    ratio: number,
  ) => {
    setTrees((previous) => {
      for (const [key, tree] of Object.entries(previous)) {
        if (!contains(tree, sessionId)) continue;
        return { ...previous, [key]: setRatioAtPath(tree, path, ratio) };
      }
      return previous;
    });
  };
  const tabSessionsOf = (appId: AppId): TerminalSession[] => {
    const children = new Set<string>();
    for (const [key, tree] of Object.entries(treesRef.current)) {
      if (!key.startsWith(`${appId}:`)) continue;
      childPaneIds(key.split(":")[1], tree).forEach((id) => children.add(id));
    }
    return sessions.filter(
      (session) => session.appId === appId && !children.has(session.id),
    );
  };

  const select = (id: string | undefined) => {
    const proceed = () =>
      setSelected((previous) => ({ ...previous, [app]: id }));
    if (!canLeave(proceed)) proceed();
  };
  const showConfig = (appId: AppId) =>
    setSelected((previous) => ({ ...previous, [appId]: undefined }));
  const close = async (
    session: TerminalSession,
    confirmed = false,
    wholeTree = false,
    extraVictims?: TerminalSession[],
  ) => {
    setClosing(true);
    try {
      // 页签 ×：关掉这棵树上的全部窗格；⌘W：只关焦点窗格（根窗格被关时树重新生根）
      const asRoot = treesRef.current[treeKey(session.appId, session.id)];
      const baseVictims =
        wholeTree && asRoot
          ? paneIds(asRoot)
              .map((id) => sessions.find((item) => item.id === id))
              .filter((item): item is TerminalSession => !!item)
          : [session];
      const extras = extraVictims ?? closeTargetExtras.current;
      const seen = new Set<string>();
      const victims = [...baseVictims, ...extras].filter((v) => {
        if (seen.has(v.id)) return false;
        seen.add(v.id);
        return true;
      });
      const closedIds = new Set<string>();
      let closeError: unknown = null;
      for (const victim of victims) {
        try {
          await terminalApi.close(victim, confirmed);
          tombstones.current.add(victim.id);
          closedIds.add(victim.id);
        } catch (err) {
          closeError = err;
          break;
        }
      }
      if (closedIds.size > 0) {
        const nextTrees: TreeMap = {};
        let collapsedRootId: string | undefined;
        let rerootTo: string | undefined;
        for (const [key, tree] of Object.entries(treesRef.current)) {
          let updated: SplitNode | null = tree;
          let changed = false;
          for (const cid of closedIds) {
            if (updated && contains(updated, cid)) {
              updated = removePane(updated, cid);
              changed = true;
            }
          }
          if (!changed) {
            nextTrees[key] = tree;
            continue;
          }
          if (!updated) continue;
          if (updated.kind === "pane") {
            collapsedRootId = updated.id;
            continue;
          }
          const appId = key.split(":")[0] as AppId;
          rerootTo = paneIds(updated)[0];
          nextTrees[treeKey(appId, rerootTo)] = rebalanceSplitTree(updated);
        }
        setTrees(nextTrees);
        const group = sessions.filter((item) => item.appId === session.appId);
        const left =
          group[group.findIndex((item) => item.id === session.id) - 1];
        setSessions((previous) =>
          previous.filter((item) => !closedIds.has(item.id)),
        );
        setSelected((previous) => {
          if (
            !previous[session.appId] ||
            !closedIds.has(previous[session.appId]!)
          )
            return previous;
          if (collapsedRootId && !closedIds.has(collapsedRootId))
            return { ...previous, [session.appId]: collapsedRootId };
          if (rerootTo && !closedIds.has(rerootTo))
            return { ...previous, [session.appId]: rerootTo };
          const fallback =
            left && !closedIds.has(left.id) ? left.id : undefined;
          return { ...previous, [session.appId]: fallback };
        });
        setActivePanes((previous) =>
          previous[session.appId] && closedIds.has(previous[session.appId]!)
            ? { ...previous, [session.appId]: undefined }
            : previous,
        );
      }
      if (closeError) {
        closeTargetExtras.current = closeTargetExtras.current.filter(
          (e) => !closedIds.has(e.id),
        );
        throw closeError;
      }
      setCloseTarget(null);
      closeTargetExtras.current = [];
    } catch (error) {
      if (String(error).includes("terminal-confirm-required"))
        setCloseTarget(session);
      else toast.error(t("terminal.closeFailed"));
    } finally {
      setClosing(false);
    }
  };
  const requestClose = (
    session: TerminalSession,
    wholeTree = false,
    extraVictims: TerminalSession[] = [],
  ) => {
    const anyRunning = [session, ...extraVictims].some((s) =>
      ["starting", "running"].includes(s.phase),
    );
    if (anyRunning) {
      closeTargetWholeTree.current = wholeTree;
      closeTargetExtras.current = extraVictims;
      setCloseTarget(session);
    } else void close(session, false, wholeTree, extraVictims);
  };
  const restart = (session: TerminalSession) => {
    void terminalApi
      .restart(session)
      .then(upsert)
      .catch(() => toast.error(t("terminal.createFailed")));
  };
  const handlers = useRef({
    newTerminal,
    requestClose,
    splitPane,
    focusRelative,
    noteFocus,
    current,
    sessions,
    select,
    visible,
    app,
    workspaceActionHandler,
  });
  handlers.current = {
    newTerminal,
    requestClose,
    splitPane,
    focusRelative,
    noteFocus,
    current,
    sessions,
    select,
    visible,
    app,
    workspaceActionHandler,
  };
  useEffect(() => {
    if (!isTauri() || !supportedApps.length) return;
    let disposed = false;
    const act = (action: string, id?: string) => {
      const value = handlers.current;
      if (
        !value.visible ||
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      )
        return;
      if (action.startsWith("golden-finger:")) {
        const target = id
          ? value.sessions.find((session) => session.id === id)
          : value.current;
        const selPrefix = "golden-finger:selection:";
        const rawSelection = action.startsWith(selPrefix)
          ? action.slice(selPrefix.length).trim()
          : "";
        const hasSel = rawSelection.length > 0;
        const label = `${target?.title || target?.appId || "终端"}${
          hasSel ? " · 选中输出" : target?.phase === "exited" ? " · 已退出" : ""
        }`;
        dispatchGoldenFinger({
          sourceKind: "terminal",
          sourceLabel: label,
          rawContent: rawSelection,
          trusted: false,
          workspaceRoot: target?.launchCwd || null,
          originTag: "from-terminal",
        });
        return;
      }
      // 工作区终端页优先由工作区专属控制器处理快捷键，严防跨上下文误杀 App 页终端
      if (value.workspaceActionHandler?.(action, id)) {
        return;
      }
      const target = id
        ? value.sessions.find((session) => session.id === id)
        : value.current;
      if (action === "new") value.newTerminal();
      if (action.startsWith("split:") && target) {
        const rawDir = action.slice(6);
        const dir: SplitDirection =
          rawDir === "smart"
            ? pickSmartSplitDirection(window.innerWidth, window.innerHeight)
            : (rawDir as SplitDirection);
        value.splitPane(target.id, dir);
      }
      if ((action === "pane-previous" || action === "pane-next") && target)
        value.focusRelative(target.id, action === "pane-next" ? 1 : -1);
      if (action === "focus" && target) value.noteFocus(target.id);
      if (action === "close" && target) value.requestClose(target);
      if (action === "quit") void exit(0);
      if (action === "previous" || action === "next") {
        const ids: (string | undefined)[] = [
          undefined,
          ...value.sessions
            .filter((session) => session.appId === value.app)
            .map((session) => session.id),
        ];
        value.select(
          ids[
            (ids.indexOf(value.current?.id) +
              (action === "next" ? 1 : -1) +
              ids.length) %
              ids.length
          ],
        );
      }
    };
    const listening = listen<{ id: string; action: string }>(
      "terminal://action",
      ({ payload }) => {
        if (!disposed) act(payload.action, payload.id);
      },
    );
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      )
        return;
      if (
        !event.metaKey ||
        !handlers.current.visible ||
        !(
          supportedApps.includes(handlers.current.app) ||
          handlers.current.workspaceActionHandler
        )
      )
        return;
      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      )
        return;
      if (!event.shiftKey && !event.altKey && event.key.toLowerCase() === "t") {
        event.preventDefault();
        act("new");
      }
      if (
        event.key.toLowerCase() === "w" &&
        (handlers.current.current || handlers.current.workspaceActionHandler)
      ) {
        event.preventDefault();
        act("close");
      }
      // 分屏：⌘D 右 / ⇧⌘D 下 / ⌥⌘D 左 / ⌥⇧⌘D 上（与原生侧一致）
      if (event.key.toLowerCase() === "d") {
        event.preventDefault();
        act(
          event.altKey
            ? event.shiftKey
              ? "split:up"
              : "split:left"
            : event.shiftKey
              ? "split:down"
              : "split:right",
        );
      }
      if (
        event.shiftKey &&
        ["BracketLeft", "BracketRight"].includes(event.code)
      ) {
        event.preventDefault();
        act(event.code === "BracketLeft" ? "previous" : "next");
      }
      if (
        !event.shiftKey &&
        !event.altKey &&
        ["BracketLeft", "BracketRight"].includes(event.code)
      ) {
        event.preventDefault();
        act(event.code === "BracketLeft" ? "pane-previous" : "pane-next");
      }
    };
    document.addEventListener("keydown", keydown);
    return () => {
      disposed = true;
      void listening.then((unlisten) => unlisten()).catch(() => {});
      document.removeEventListener("keydown", keydown);
    };
  }, [supportedApps]);

  // A destroyed/recreated WebView can reconnect to backend sessions. Never
  // stop them on React unmount; only hide the native presentation.
  // 当前标签页的窗格树与会话（没有分屏时为 null，渲染普通 TerminalPane）
  const currentTree = current
    ? (trees[treeKey(current.appId, current.id)] ?? null)
    : null;
  const currentTreeSessions = currentTree
    ? paneIds(currentTree)
        .map((id) => sessions.find((session) => session.id === id))
        .filter((session): session is TerminalSession => !!session)
    : [];
  const activePaneId =
    currentTree && activePanes[app] && contains(currentTree, activePanes[app]!)
      ? activePanes[app]!
      : (currentTreeSessions[0]?.id ?? null);
  const restoreSavedLayout = useCallback(async () => {
    if (!isTauri() || launching.current) return 0;
    const savedTabs = loadTerminalLayout();
    if (savedTabs.length === 0) return 0;
    launching.current = true;
    let restoredCount = 0;
    const materialize = async (
      node: SavedSplitNode,
    ): Promise<SplitNode | null> => {
      if (node.kind === "pane") {
        if (!supportedApps.includes(node.appId)) return null;
        const session = await terminalApi.create(
          node.appId,
          node.cwd,
          node.args,
          {
            theme: terminalTheme,
            dark: document.documentElement.classList.contains("dark"),
          },
        );
        upsert(session);
        restoredCount += 1;
        return { kind: "pane", id: session.id };
      }
      const first = await materialize(node.first);
      const second = await materialize(node.second);
      if (!first && !second) return null;
      if (!first) return second;
      if (!second) return first;
      return {
        kind: "split",
        axis: node.axis,
        ratio: node.ratio,
        first,
        second,
      };
    };
    try {
      for (const tab of savedTabs) {
        const tree = await materialize(tab.tree);
        if (!tree) continue;
        const ids = paneIds(tree);
        if (ids.length === 0) continue;
        const rootId = ids[0];
        setTrees((prev) => ({
          ...prev,
          [treeKey(tab.appId, rootId)]: tree,
        }));
        setSelected((prev) => ({ ...prev, [tab.appId]: rootId }));
      }
    } catch {
      toast.error(t("terminal.createFailed"));
    } finally {
      launching.current = false;
    }
    return restoredCount;
  }, [supportedApps, t, terminalTheme, upsert]);

  return {
    supported: supportedApps.includes(app),
    supportedApps,
    restoreSavedLayout,
    hasSavedLayout,
    sessions,
    current,
    select,
    showConfig,
    newTerminal,
    launchSession,
    openSession,
    requestClose,
    close,
    restart,
    launchDraft,
    launchError,
    launchPending,
    cancelLaunch,
    startTerminal,
    closeTarget,
    closeTargetWholeTree,
    setCloseTarget,
    closing,
    trees,
    splitPane,
    focusPane,
    resizeDivider,
    tabSessions: tabSessionsOf,
    currentTree,
    currentTreeSessions,
    activePaneId,
  };
}
export type TerminalWorkspace = ReturnType<typeof useTerminalWorkspace>;
