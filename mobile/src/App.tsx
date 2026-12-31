import { label } from "./lib/labels";
import { listenForWake, requestPushToken } from "./lib/nativePush";
import { mergeWakeInbox, wakeRoutes, permittedWakeEvents } from "./lib/wakeInbox";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Equal,
  GitPullRequest,
  Laptop,
  MessageSquare,
  Monitor,
  Moon,
  Search,
  SquareKanban,
  SquarePen,
  Sun,
  Terminal,
  Users,
  X,
} from "./components/icons/phiIconSet";
import {
  mobileApi,
  readMobileCache,
  removeMobileCache,
  writeMobileCache,
  type MobilePrefs,
  type NetStatus,
  type RemoteBot,
  type RemoteGroup,
  type TrustedNode,
  type WakeEvent,
} from "./lib/api";
import { ChatTab, type ChatTarget } from "./components/ChatTab";
import { TasksTab, type TaskDraft } from "./components/TasksTab";
import { ReviewTab } from "./components/ReviewTab";
import { TerminalTab } from "./components/TerminalTab";
import { DevicesTab } from "./components/DevicesTab";
import { WelcomeScreen } from "./components/WelcomeScreen";
import phiLogoLight from "./assets/phi/phi-logo-light.png";
import phiLogoDark from "./assets/phi/phi-logo-dark.png";

type TabId = "chat" | "tasks" | "review" | "terminal" | "devices";
export type ThemeMode = "system" | "light" | "dark";
const THEME_KEY = "phi-mobile-theme";
const ONBOARDED_KEY = "phi-mobile-onboarded";

function readOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return false;
  }
}

function readThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // 忽略隐私模式异常
  }
  return "system";
}

const PAGE_TITLES: Record<TabId, string> = {
  chat: label("对话"),
  tasks: label("任务"),
  review: "审阅",
  terminal: "终端",
  devices: label("设备"),
};

export function App() {
  const [tab, setTab] = useState<TabId>("chat");
  const [theme, setTheme] = useState<ThemeMode>(readThemeMode);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerQuery, setDrawerQuery] = useState("");
  const [drawerSearchOpen, setDrawerSearchOpen] = useState(false);

  const [status, setStatus] = useState<NetStatus | null>(null);
  const [nodes, setNodes] = useState<TrustedNode[]>(
    () => readMobileCache<TrustedNode[]>("nodes") ?? [],
  );
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    () => readMobileCache<string>("selected-node"),
  );
  const [prefs, setPrefs] = useState<MobilePrefs>({ pushEnabled: false });
  const [nodesLoaded, setNodesLoaded] = useState(
    () => (readMobileCache<TrustedNode[]>("nodes")?.length ?? 0) > 0,
  );
  const [onboarded, setOnboarded] = useState<boolean>(readOnboarded);

  // 抽屉里的 Bots / 群组列表与选中目标（与 ChatTab 实时共享）
  const [bots, setBots] = useState<RemoteBot[]>([]);
  const [groups, setGroups] = useState<RemoteGroup[]>([]);
  const [selectedTarget, setSelectedTarget] = useState<ChatTarget | null>(null);
  const [newChatToken, setNewChatToken] = useState(0);

  const statusRunningRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const visibilityInFlightRef = useRef(false);
  const drawerRef = useRef<HTMLElement | null>(null);
  const [initError, setInitError] = useState<string | null>(null);

  useEffect(() => {
    statusRunningRef.current = Boolean(status?.running);
  }, [status?.running]);

  useEffect(() => {
    const el = drawerRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (el) el.inert = !drawerOpen;
  }, [drawerOpen, onboarded, nodesLoaded, nodes.length]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const [s, list, p] = await Promise.all([
      mobileApi.status(),
      mobileApi.listNodes(),
      mobileApi.getPrefs(),
    ]);
    if (seq !== refreshSeqRef.current) return;
    setInitError(null);
    setStatus(s);
    setNodes(list);
    setNodesLoaded(true);
    setPrefs(p);
    writeMobileCache("nodes", list);
    setSelectedNodeId((prev) => {
      if (prev && list.some((n) => n.nodeId === prev)) return prev;
      const fallback = list[0]?.nodeId ?? null;
      if (fallback) writeMobileCache("selected-node", fallback);
      else removeMobileCache("selected-node");
      return fallback;
    });
  }, []);

  useEffect(() => {
    void refresh().catch((e) => {
      setInitError(e instanceof Error ? e.message : String(e));
    });
  }, [refresh]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") delete root.dataset.theme;
    else root.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // 忽略
    }
  }, [theme]);

  const cycleTheme = () =>
    setTheme((t) => (t === "system" ? "light" : t === "light" ? "dark" : "system"));

  const mountedRef = useRef(true);
  const [tappedId, setTappedId] = useState("");
  const [chatWake, setChatWake] = useState<WakeEvent | null>(null);
  const taskDrafts = useRef(new Map<string, TaskDraft>());
  useEffect(() => {
    for (const key of taskDrafts.current.keys()) {
      const [nodeId] = JSON.parse(key);
      if (!nodes.some((n) => n.nodeId === nodeId && n.permissions.tasks)) taskDrafts.current.delete(key);
    }
  }, [nodes]);
  const [wakeAttempt, setWakeAttempt] = useState(0);
  const [taskWake, setTaskWake] = useState<WakeEvent | null>(null);
  const [wakeInbox, setWakeInbox] = useState<WakeEvent[]>([]);
  const wakeTarget = useRef({ localId: "", trusted: [] as string[], devices: [] as typeof nodes });
  useEffect(() => {
    const localId = prefs.pushEnabled ? status?.nodeId ?? "" : "";
    const trusted = nodes.map((n) => n.nodeId);
    wakeTarget.current = { localId, trusted, devices: nodes };
    const now = Date.now();
    setWakeInbox((old) => old.length ? mergeWakeInbox(permittedWakeEvents(old, nodes), [], localId, trusted, now) : old);
  }, [nodes, status?.nodeId, prefs.pushEnabled]);
  const pollWakeInFlightRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const markConnected = useCallback(() => {
    if (statusRunningRef.current || !mountedRef.current) return;
    statusRunningRef.current = true;
    setStatus((prev) => (prev ? { ...prev, running: true } : prev));
    void mobileApi.status().then((next) => {
      if (mountedRef.current) setStatus(next);
    }).catch(() => undefined);
  }, []);

  const nodesCountRef = useRef(0);
  nodesCountRef.current = nodes.length;

  const canReceivePush = !!(prefs.pushEnabled && status?.nodeId && nodes.length);
  useEffect(() => {
    const previous = prefs.pushToken;
    if (!canReceivePush || !prefs.nativePushAvailable || !prefs.systemToken || !previous) return;
    let disposed = false;
    void requestPushToken(false).then(async (token) => {
      if (disposed || token === previous) return;
      await mobileApi.registerPushToken(token, true, true, previous);
      if (!disposed) await refresh();
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, [canReceivePush, prefs.nativePushAvailable, prefs.systemToken, prefs.pushToken, refresh]);

  // App 从后台切回前台时并行重建 QUIC 连接并拉取签名唤醒收件箱（I-061 / I-064）
  useEffect(() => {
    const pollWake = () => {
      if (!canReceivePush || pollWakeInFlightRef.current) return Promise.resolve();
      pollWakeInFlightRef.current = true;
      return mobileApi
        .pollWakeInbox()
        .then((events) => {
          if (mountedRef.current && Array.isArray(events) && events.length > 0) {
            const { localId, trusted, devices } = wakeTarget.current;
            const now = Date.now();
            const incoming = mergeWakeInbox([], permittedWakeEvents(events, devices), localId, trusted, now);
            if (!incoming.length) return refresh();
            setWakeInbox((old) => mergeWakeInbox(old, incoming, localId, trusted, now));
            const latest = incoming[0];
            const latency =
              typeof latest?.createdAt === "number" ? Math.max(0, Date.now() - latest.createdAt) : null;
            try {
              localStorage.setItem("phi-mobile-last-wake-at", String(Date.now()));
              if (latency !== null) {
                localStorage.setItem("phi-mobile-last-wake-latency-ms", String(latency));
              }
            } catch {
              // ignore storage errors
            }
            return refresh();
          }
        })
        .catch(() => console.warn("Wake inbox refresh failed"))
        .finally(() => { pollWakeInFlightRef.current = false; });
    };

    const stopListening = canReceivePush ? listenForWake((id) => {
      if (id) setTappedId(id);
      void pollWake();
    }) : undefined;
    if (canReceivePush) void pollWake();
    const onVisibility = () => {
      if (document.visibilityState !== "visible" || visibilityInFlightRef.current) return;
      visibilityInFlightRef.current = true;
      const startedAt = Date.now();
      const reconnectTask = mobileApi
        .reconnectAll()
        .then(() => {
          try {
            localStorage.setItem("phi-mobile-last-reconnect-ms", String(Date.now() - startedAt));
          } catch {
            // ignore storage errors
          }
          if (mountedRef.current) return refresh();
        })
        .catch(() => undefined);
      void Promise.allSettled([reconnectTask, pollWake()]).finally(() => {
        visibilityInFlightRef.current = false;
      });
    };
    document.addEventListener("visibilitychange", onVisibility);
    // App 停留前台时轻量刷新唤醒收件箱，保证驻留页也能感知新异常与新回复（F-064）
    const fgTimer = window.setInterval(() => {
      if (
        document.visibilityState !== "visible" ||
        pollWakeInFlightRef.current ||
        nodesCountRef.current === 0
      ) {
        return;
      }
      void pollWake();
    }, 20_000);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      stopListening?.();
      window.clearInterval(fgTimer);
    };
  }, [refresh, canReceivePush]);

  const activeNode = nodes.find((n) => n.nodeId === selectedNodeId) ?? null;
  const notices = prefs.pushEnabled ? permittedWakeEvents(wakeInbox, nodes) : [];
  const matches = notices.filter((event) => event.id === tappedId);
  const wake = tappedId ? (matches.length === 1 ? matches[0] : undefined) : notices[0];
  const sender = nodes.find((n) => n.nodeId === wake?.fromNodeId);
  const dismissNotice = useCallback((notice: WakeEvent) => {
    setTappedId((id) => id === notice.id ? "" : id);
    setWakeInbox((old) => old.filter((item) => item.id !== notice.id || item.fromNodeId !== notice.fromNodeId));
  }, []);
  const effectiveTab: TabId = activeNode ? tab : "devices";

  // 切换 PC 时清空旧目标列表（ChatTab 加载后会回传最新列表）
  const handleSelectNode = (nodeId: string) => {
    if (nodeId !== selectedNodeId) {
      setChatWake(null);
      setBots([]);
      setGroups([]);
      setSelectedTarget(null);
    }
    setSelectedNodeId(nodeId);
    writeMobileCache("selected-node", nodeId);
  };

  const handleTargetsLoaded = useCallback((nextBots: RemoteBot[], nextGroups: RemoteGroup[]) => {
    setBots(nextBots);
    setGroups(nextGroups);
  }, []);

  const handleOpenTab = (next: TabId) => {
    setTaskWake(null);
    setChatWake(null);
    setTab(next);
    setDrawerOpen(false);
  };

  const handlePickTarget = (target: ChatTarget) => {
    setSelectedTarget(target);
    setTab("chat");
    setDrawerOpen(false);
  };

  const handleNewChat = () => {
    setNewChatToken((n) => n + 1);
    setTab("chat");
    setDrawerOpen(false);
  };

  const q = drawerQuery.trim().toLowerCase();
  const drawerItems = useMemo<ChatTarget[]>(() => {
    const all: ChatTarget[] = [
      ...bots.map((b) => ({ kind: "bot" as const, id: b.id, name: b.name, appId: b.appId })),
      ...groups.map((g) => ({
        kind: "group" as const,
        id: g.id,
        name: g.name,
        mode: g.mode,
        maxHops: g.maxHops,
        memberBotIds: g.memberBotIds,
      })),
    ];
    if (!q) return all;
    return all.filter((i) => i.name.toLowerCase().includes(q));
  }, [bots, groups, q]);

  const centerTitle =
    effectiveTab === "chat"
      ? selectedTarget?.name ?? "PHI"
      : PAGE_TITLES[effectiveTab];

  const handleFinishWelcome = () => {
    setOnboarded(true);
    try {
      localStorage.setItem(ONBOARDED_KEY, "1");
    } catch {
      // 忽略隐私模式异常
    }
    setTab("devices");
  };

  if (nodesLoaded && nodes.length === 0 && !onboarded) {
    return (
      <WelcomeScreen
        theme={theme}
        onCycleTheme={cycleTheme}
        onStart={handleFinishWelcome}
      />
    );
  }

  return (
    <div className={`pm-app-frame ${drawerOpen ? "pm-drawer-is-open" : ""}`}>
      {/* 左侧滑出抽屉（ChatGPT iOS 风格） */}
      <aside ref={drawerRef} className="pm-drawer" aria-label="侧边导航" aria-hidden={!drawerOpen}>
        <div className="pm-drawer-top">
          <div className="pm-brand">
            <img src={phiLogoLight} alt="" className="pm-brand-logo pm-brand-logo-light" />
            <img src={phiLogoDark} alt="" className="pm-brand-logo pm-brand-logo-dark" />
            <span className="pm-brand-name">PHI</span>
            <span
              className={`pm-brand-dot ${status?.running ? "pm-brand-dot-live" : ""}`}
              aria-label={status?.running ? "直连已启动" : "待启动"}
            />
          </div>
          <button
            type="button"
            className="pm-drawer-icon-btn"
            aria-label={drawerSearchOpen ? "关闭搜索" : "搜索 Bot 与群组"}
            onClick={() => {
              setDrawerSearchOpen((o) => !o);
              setDrawerQuery("");
            }}
          >
            {drawerSearchOpen ? <X size={21} strokeWidth={1.9} /> : <Search size={21} strokeWidth={1.9} />}
          </button>
        </div>

        {drawerSearchOpen && (
          <div className="pm-drawer-search">
            <input
              type="search"
              className="pm-input"
              placeholder="搜索 Bot 或群组…"
              value={drawerQuery}
              onChange={(e) => setDrawerQuery(e.target.value)}
            />
          </div>
        )}

        <div className="pm-drawer-scroll">
          <nav className="pm-drawer-nav" aria-label="主功能">
            <button
              type="button"
              className={`pm-drawer-item ${effectiveTab === "chat" ? "pm-drawer-item-active" : ""}`}
              onClick={() => handleOpenTab("chat")}
            >
              <MessageSquare size={22} strokeWidth={1.9} />
              <span>{label("对话")}</span>
            </button>
            <button
              type="button"
              className={`pm-drawer-item ${effectiveTab === "tasks" ? "pm-drawer-item-active" : ""}`}
              onClick={() => handleOpenTab("tasks")}
            >
              <SquareKanban size={22} strokeWidth={1.9} />
              <span>{label("任务")}</span>
            </button>
            <button
              type="button"
              className={`pm-drawer-item ${effectiveTab === "review" ? "pm-drawer-item-active" : ""}`}
              onClick={() => handleOpenTab("review")}
            >
              <GitPullRequest size={22} strokeWidth={1.9} />
              <span>审阅</span>
            </button>
            <button
              type="button"
              className={`pm-drawer-item ${effectiveTab === "terminal" ? "pm-drawer-item-active" : ""}`}
              onClick={() => handleOpenTab("terminal")}
            >
              <Terminal size={22} strokeWidth={1.9} />
              <span>终端</span>
            </button>
            <button
              type="button"
              className={`pm-drawer-item ${effectiveTab === "devices" ? "pm-drawer-item-active" : ""}`}
              onClick={() => handleOpenTab("devices")}
            >
              <Laptop size={22} strokeWidth={1.9} />
              <span>{label("设备")}</span>
            </button>
          </nav>

          {activeNode && (
            <>
              <div className="pm-drawer-heading">Bots & 群组</div>
              <div className="pm-drawer-list">
                {drawerItems.length === 0 ? (
                  <div className="pm-drawer-empty">
                    {q ? "没有匹配的目标" : "进入对话后自动加载"}
                  </div>
                ) : (
                  drawerItems.map((item) => {
                    const isCur =
                      effectiveTab === "chat" &&
                      selectedTarget?.kind === item.kind &&
                      selectedTarget?.id === item.id;
                    return (
                      <button
                        key={`${item.kind}:${item.id}`}
                        type="button"
                        className={`pm-drawer-item ${isCur ? "pm-drawer-item-active" : ""}`}
                        onClick={() => handlePickTarget(item)}
                      >
                        {item.kind === "group" ? (
                          <span className="pm-drawer-leading" aria-hidden>
                            <Users size={19} strokeWidth={1.85} />
                          </span>
                        ) : (
                          <span className="pm-drawer-avatar" aria-hidden>
                            {item.name.slice(0, 1)}
                          </span>
                        )}
                        <span className="pm-truncate">{item.name}</span>
                      </button>
                    );
                  })
                )}
              </div>
            </>
          )}

          {nodes.length > 0 && (
            <>
              <div className="pm-drawer-heading">已配对电脑</div>
              <div className="pm-drawer-list">
                {nodes.map((n) => (
                  <button
                    key={n.nodeId}
                    type="button"
                    className={`pm-drawer-item ${n.nodeId === selectedNodeId ? "pm-drawer-item-active" : ""}`}
                    onClick={() => {
                      handleSelectNode(n.nodeId);
                      setDrawerOpen(false);
                    }}
                  >
                    <span className="pm-drawer-leading" aria-hidden>
                      <Laptop size={19} strokeWidth={1.85} />
                    </span>
                    <span className="pm-truncate">{n.displayName}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="pm-drawer-footer">
          <button type="button" className="pm-drawer-cta" onClick={handleNewChat}>
            <SquarePen size={20} strokeWidth={1.9} />
            <span>新对话</span>
          </button>
          <button
            type="button"
            className="pm-drawer-theme"
            aria-label={
              theme === "light"
                ? "当前浅色，点击切换深色"
                : theme === "dark"
                  ? "当前深色，点击跟随系统"
                  : "当前跟随系统，点击切换浅色"
            }
            onClick={cycleTheme}
          >
            {theme === "light" ? (
              <Sun size={21} strokeWidth={1.9} />
            ) : theme === "dark" ? (
              <Moon size={21} strokeWidth={1.9} />
            ) : (
              <Monitor size={21} strokeWidth={1.9} />
            )}
          </button>
        </div>
      </aside>

      {/* 主画布（抽屉展开时向右轻推并圆角化，点击遮罩收起） */}
      <div className="pm-shell">
        {drawerOpen && (
          <button
            type="button"
            className="pm-scrim"
            aria-label="收起菜单"
            onClick={() => setDrawerOpen(false)}
          />
        )}

        {/* 悬浮毛玻璃顶栏（极简，最大化内容区高度） */}
        <header className="pm-float-header">
          <button
            type="button"
            className="pm-float-btn"
            aria-label="打开菜单"
            onClick={() => setDrawerOpen(true)}
          >
            <Equal size={23} strokeWidth={2} />
          </button>

          <div className="pm-float-center">
            <span className="pm-float-title">{centerTitle}</span>
            {activeNode && (
              <span className="pm-float-sub">
                <span
                  className={`pm-brand-dot ${status?.running ? "pm-brand-dot-live" : ""}`}
                  aria-hidden
                />
                <span className="pm-truncate" title={activeNode.displayName}>
                  {activeNode.displayName}
                </span>
              </span>
            )}
          </div>

          {effectiveTab === "chat" && activeNode ? (
            <button
              type="button"
              className="pm-float-btn"
              aria-label="新对话"
              onClick={handleNewChat}
            >
              <SquarePen size={21} strokeWidth={1.9} />
            </button>
          ) : (
            <button
              type="button"
              className="pm-float-btn"
              aria-label="切换主题"
              onClick={cycleTheme}
            >
              {theme === "light" ? (
                <Sun size={21} strokeWidth={1.9} />
              ) : theme === "dark" ? (
                <Moon size={21} strokeWidth={1.9} />
              ) : (
                <Monitor size={21} strokeWidth={1.9} />
              )}
            </button>
          )}
        </header>

        {prefs.pushEnabled && tappedId && !wake && (
          <section className="pm-wake" role="status">
            <span>尚未匹配到这条通知，可能已过期或权限已变更。</span>
            <button type="button" onClick={() => setTappedId("")}>查看其他通知</button>
          </section>
        )}
        {wake && sender && wake.targetNodeId === status?.nodeId && (
          <section className="pm-wake" role="status">
            <button type="button" className="pm-truncate" onClick={() => {
              handleSelectNode(sender.nodeId);
              handleOpenTab(wakeRoutes[wake.kind].tab);
              setWakeAttempt((n) => n + 1);
              if (wakeRoutes[wake.kind].tab === "tasks") setTaskWake(wake);
              else {
                setSelectedTarget(null);
                setChatWake(wake);
              }
            }}>
              {wakeRoutes[wake.kind].text} · {sender.displayName}
            </button>
            <button type="button" onClick={() => dismissNotice(wake)}>忽略</button>
          </section>
        )}
        <main className={`pm-body ${effectiveTab === "chat" ? "pm-body-chat" : ""}`}>
          {initError && (effectiveTab === "devices" || !activeNode) && (
            <div className="pm-banner pm-banner-err" role="alert" style={{ marginBottom: 10 }}>
              初始化失败：{initError}
            </div>
          )}
          {effectiveTab === "devices" || !activeNode ? (
            <DevicesTab
              status={status}
              nodes={nodes}
              selectedNodeId={selectedNodeId}
              prefs={prefs}
              theme={theme}
              onThemeChange={setTheme}
              onSelectNode={handleSelectNode}
              onRefresh={refresh}
              onPrefsSaved={setPrefs}
            />
          ) : effectiveTab === "chat" ? (
            <ChatTab key={JSON.stringify([activeNode.nodeId, wakeAttempt])} node={activeNode} onConnected={markConnected}
              wakeEventId={chatWake?.fromNodeId === activeNode.nodeId ? chatWake.id : undefined}
              onWakeResolved={() => { if (chatWake) dismissNotice(chatWake); }}
              selectedTarget={selectedTarget} onSelectTarget={setSelectedTarget} onTargetsLoaded={handleTargetsLoaded} newChatToken={newChatToken} />
          ) : effectiveTab === "tasks" ? (
            <TasksTab
              key={activeNode.nodeId + ":" + (taskWake?.id ?? "")}
              draftStore={taskDrafts.current}
              wakeAttempt={wakeAttempt}
              onWakeResolved={() => { if (taskWake) dismissNotice(taskWake); }}
              wakeEventId={taskWake?.fromNodeId === activeNode.nodeId ? taskWake.id : undefined}
              node={activeNode}
              onConnected={markConnected}
            />
          ) : effectiveTab === "terminal" ? (
            <TerminalTab key={activeNode.nodeId} node={activeNode} onConnected={markConnected} />
          ) : (
            <ReviewTab key={activeNode.nodeId} node={activeNode} onConnected={markConnected} />
          )}
        </main>
      </div>
    </div>
  );
}
