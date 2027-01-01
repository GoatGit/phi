import { requestPushToken } from "../lib/nativePush";
import { useEffect, useRef, useState } from "react";
import {
  Bell,
  ChevronRight,
  Laptop,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Sun,
  Terminal,
  Trash2,
} from "./icons/phiIconSet";
import {
  mobileApi,
  type MobilePrefs,
  type NetStatus,
  type RemoteTerminalResult,
  type TrustedNode,
} from "../lib/api";
import { formatMobileError, parsePairingInput, shortNodeId } from "../lib/pairing";

export function DevicesTab({
  status,
  nodes,
  selectedNodeId,
  prefs,
  theme,
  onThemeChange,
  onSelectNode,
  onRefresh,
  onPrefsSaved,
}: {
  status: NetStatus | null;
  nodes: TrustedNode[];
  selectedNodeId: string | null;
  prefs: MobilePrefs;
  theme: "system" | "light" | "dark";
  onThemeChange: (mode: "system" | "light" | "dark") => void;
  onSelectNode: (nodeId: string) => void;
  onRefresh: () => Promise<void>;
  onPrefsSaved?: (prefs: MobilePrefs) => void;
}) {
  const [pairMode, setPairMode] = useState<"code" | "link">("code");
  const [pairInput, setPairInput] = useState("");
  const [pairFocused, setPairFocused] = useState(false);
  const [pairing, setPairing] = useState(false);
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [pushSaving, setPushSaving] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const otpRef = useRef<HTMLInputElement | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [cmd, setCmd] = useState("");
  const [termOut, setTermOut] = useState<RemoteTerminalResult | null>(null);
  const [runningCmd, setRunningCmd] = useState(false);
  const execSeqRef = useRef(0);
  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;
  useEffect(() => {
    execSeqRef.current += 1;
    setTermOut(null);
    setRunningCmd(false);
  }, [selectedNodeId]);

  const [pushToken, setPushToken] = useState(prefs.pushToken ?? "");
  const [pushEnabled, setPushEnabled] = useState(prefs.pushEnabled);
  const [showPushToken, setShowPushToken] = useState(false);
  useEffect(() => {
    setPushToken(prefs.pushToken ?? "");
    setPushEnabled(prefs.pushEnabled);
  }, [prefs.pushToken, prefs.pushEnabled]);

  const selectedNode = nodes.find((n) => n.nodeId === selectedNodeId) ?? null;

  const handlePair = async (overrideInput?: string) => {
    if (pairing) return;
    const raw = (overrideInput ?? pairInput).trim();
    const effectiveMode = /^phi:\/\/pair\?/i.test(raw) ? "link" : pairMode;
    const parsed = parsePairingInput(raw);
    if (!parsed) {
      setError(effectiveMode === "code" ? "请输入完整的 6 位数字配对码" : "请输入完整的 phi://pair?... 配对链接");
      return;
    }
    setPairing(true);
    setError(null);
    setNotice(null);
    try {
      const peer = await mobileApi.pairAccept(raw, parsed.origin);
      setPairInput("");
      setPairMode("code");
      setNotice(`已配对设备「${peer.displayName}」`);
      await onRefresh();
      onSelectNode(peer.nodeId);
    } catch (e) {
      setError(formatMobileError(e));
    } finally {
      setPairing(false);
    }
  };

  const handlePing = async (nodeId: string) => {
    setPingingId(nodeId);
    setError(null);
    try {
      const res = await mobileApi.pingNode(nodeId);
      setNotice(
        res.ok
          ? `连接正常 · ${res.rttMs ?? "?"}ms（${res.path === "direct" ? "直连" : res.path === "relay" ? "中继" : "未知"}）`
          : `连接失败：${res.error ?? "离线"}`,
      );
      await onRefresh();
    } catch (e) {
      setError(formatMobileError(e));
    } finally {
      setPingingId(null);
    }
  };

  const handleRevoke = async (nodeId: string) => {
    if (revokingId) return;
    setRevokingId(nodeId);
    try {
      await mobileApi.revokeNode(nodeId);
      setConfirmRevokeId(null);
      setNotice("已移除该设备");
      await onRefresh();
    } catch (e) {
      setError(formatMobileError(e));
    } finally {
      setRevokingId(null);
    }
  };

  const handleExec = async () => {
    if (!selectedNode || !cmd.trim() || runningCmd) return;
    const seq = ++execSeqRef.current;
    const nodeAtStart = selectedNode.nodeId;
    setRunningCmd(true);
    setError(null);
    try {
      const out = await mobileApi.remoteTerminalExec(
        nodeAtStart,
        cmd.trim(),
      );
      if (
        seq !== execSeqRef.current ||
        selectedNodeIdRef.current !== nodeAtStart
      ) {
        return;
      }
      setTermOut(out);
    } catch (e) {
      if (
        seq !== execSeqRef.current ||
        selectedNodeIdRef.current !== nodeAtStart
      ) {
        return;
      }
      setError(formatMobileError(e));
    } finally {
      if (
        seq === execSeqRef.current &&
        selectedNodeIdRef.current === nodeAtStart
      ) {
        setRunningCmd(false);
      }
    }
  };

  const handleSavePush = async (nextEnabled: boolean) => {
    if (pushSaving) return;
    const prev = pushEnabled;
    setPushSaving(true);

    setError(null);
    setNotice(null);
    try {
      const manual = showPushToken ? pushToken.trim() : "";
      const useSystem = nextEnabled && !manual;
      if (useSystem && !prefs.nativePushAvailable) {
        throw new Error("此安装包未配置系统推送，请使用已配置的版本或手动输入令牌");
      }
      const token = useSystem ? await requestPushToken() : manual;
      const updated = await mobileApi.registerPushToken(token, nextEnabled, useSystem);
      onPrefsSaved?.(updated);
      setPushEnabled(updated.pushEnabled);
      setPushToken(updated.pushToken ?? "");
      setNotice(nextEnabled ? "已开启无正文唤醒通知" : "已关闭唤醒通知");
      await onRefresh().catch(() => setError("通知设置已保存，设备列表暂时无法刷新"));
    } catch (e) {
      setPushEnabled(prev);
      setError(
        !nextEnabled && String(e).includes("remote_unregister_failed")
          ? `关闭失败（云端注销失败），请联网后重试：${formatMobileError(e)}`
          : formatMobileError(e),
      );
      if (nextEnabled) setShowPushToken(true);
    } finally {
      setPushSaving(false);
    }
  };

  return (
    <div className="pm-stack" style={{ gap: 16 }}>
      <div className="pm-group">
        <div className="pm-group-row">
          <div className="pm-task-main">
            <div className="pm-row" style={{ gap: 7 }}>
              <span className={`pm-status-dot ${status?.running ? "pm-status-dot-ok" : ""}`} />
              <span className="pm-title">{status?.displayName ?? "PHI"}</span>
            </div>
            <div className="pm-task-meta pm-mono">
              {status?.nodeId ? shortNodeId(status.nodeId) : "未启动"} · {status?.platform ?? "mobile"}
            </div>
          </div>
          <button
            type="button"
            className="pm-btn pm-btn-sm pm-btn-subtle"
            aria-label="重新连接"
            onClick={() =>
              void mobileApi
                .reconnectAll()
                .then(() => onRefresh())
                .catch((e) => setError(formatMobileError(e)))
            }
          >
            <RefreshCw size={16} strokeWidth={1.9} />
            重连
          </button>
        </div>
      </div>

      {notice && <div className="pm-banner pm-banner-ok" role="status" style={{ color: "var(--success-text)" }}>{notice}</div>}
      {error && <div className="pm-banner pm-banner-err" role="alert" style={{ color: "var(--danger-text)" }}>{error}</div>}

      <div className="pm-section-block">
        <div className="pm-row-between" style={{ padding: "0 4px 6px" }}>
          <span className="pm-section-label" style={{ padding: 0 }}>
            {pairMode === "code" ? "配对 · 6 位数字码" : "配对 · 链接"}
          </span>
          <button
            type="button"
            className="pm-link-btn"
            onClick={() => {
              setPairMode((m) => (m === "code" ? "link" : "code"));
              setPairInput("");
              setError(null);
            }}
          >
            {pairMode === "code" ? "粘贴配对链接" : "改用 6 位码"}
          </button>
        </div>
        <div className="pm-group pm-group-pad">
          {pairMode === "code" ? (
            <div className="pm-stack" style={{ gap: 10 }}>
              <div className="pm-otp-wrap" onClick={() => otpRef.current?.focus()}>
                <input
                  ref={otpRef}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="one-time-code"
                  disabled={pairing}
                  aria-label="6 位数字配对码"
                  className="pm-otp-native"
                  value={pairInput}
                  onFocus={() => setPairFocused(true)}
                  onBlur={() => setPairFocused(false)}
                  onPaste={(e) => {
                    const pasted = e.clipboardData.getData("text").trim();
                    if (/^phi:\/\/pair\?/i.test(pasted)) {
                      e.preventDefault();
                      setPairMode("link");
                      setPairInput(pasted);
                      void handlePair(pasted);
                    } else {
                      const digits = pasted.replace(/\D/g, "").slice(0, 6);
                      if (digits) {
                        e.preventDefault();
                        setPairInput(digits);
                        if (digits.length === 6 && !pairing) {
                          otpRef.current?.blur();
                          void handlePair(digits);
                        }
                      }
                    }
                  }}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (/^phi:\/\/pair\?/i.test(raw.trim())) {
                      setPairMode("link");
                      setPairInput(raw.trim());
                      void handlePair(raw.trim());
                      return;
                    }
                    const digits = raw.replace(/\D/g, "").slice(0, 6);
                    setPairInput(digits);
                    if (digits.length === 6 && !pairing) {
                      otpRef.current?.blur();
                      void handlePair(digits);
                    }
                  }}
                />
                <div className="pm-otp-slots" aria-hidden>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <span
                      key={i}
                      className={`pm-otp-slot ${pairInput[i] ? "pm-otp-slot-filled" : ""} ${
                        pairFocused && i === Math.min(pairInput.length, 5) ? "pm-otp-slot-active" : ""
                      }`}
                    >
                      {pairInput[i] ?? ""}
                    </span>
                  ))}
                </div>
              </div>
              {pairInput.length > 0 && (
                <button
                  type="button"
                  className="pm-btn pm-btn-primary pm-btn-block"
                  disabled={pairInput.length !== 6 || pairing}
                  onClick={() => void handlePair()}
                >
                  <Plus size={17} strokeWidth={2} />
                  <span>{pairing ? "配对中…" : "确认配对"}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="pm-row">
              <input
                type="url"
                aria-label="配对链接"
                className="pm-input pm-mono"
                placeholder="phi://pair?code=..."
                value={pairInput} disabled={pairing}
                onChange={(e) => setPairInput(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229 && void handlePair()}
              />
              <button
                type="button"
                className="pm-btn pm-btn-primary"
                disabled={!pairInput.trim() || pairing}
                onClick={() => void handlePair()}
              >
                配对
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="pm-section-block">
        <div className="pm-section-label">已配对 · {nodes.length}</div>
        {nodes.length === 0 ? (
          <div className="pm-note">暂无已配对电脑</div>
        ) : (
          <div className="pm-group">
            {nodes.map((node) => {
              const active = node.nodeId === selectedNodeId;
              const perms = [
                node.permissions.chat && "对话",
                node.permissions.tasks && "任务",
                node.permissions.terminal && "终端",
                node.permissions.connectors && "连接器",
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <div key={node.nodeId} className={`pm-group-row pm-device-row ${active ? "pm-device-row-active" : ""}`}>
                  <button
                    type="button"
                    className="pm-device-select"
                    onClick={() => onSelectNode(node.nodeId)}
                  >
                    <Laptop size={20} strokeWidth={1.85} className="pm-row-icon" />
                    <div className="pm-task-main">
                      <div className="pm-row" style={{ gap: 6 }}>
                        <span className="pm-task-title pm-truncate">{node.displayName}</span>
                        {node.lastRttMs != null && (
                          <span className="pm-task-meta">
                            {node.lastPath === "direct"
                              ? "直连"
                              : node.lastPath === "relay"
                                ? "中继"
                                : "未知"}{" "}
                            {node.lastRttMs}ms
                          </span>
                        )}
                      </div>
                      <div className="pm-task-meta pm-truncate">
                        {perms || node.platform}
                      </div>
                    </div>
                  </button>
                  <div className="pm-row" style={{ gap: 6 }}>
                    <button
                      type="button"
                      className="pm-icon-btn"
                      aria-label={`测试 ${node.displayName}`}
                      disabled={pingingId === node.nodeId}
                      onClick={() => void handlePing(node.nodeId)}
                    >
                      <RefreshCw size={17} strokeWidth={1.9} />
                    </button>
                    {confirmRevokeId === node.nodeId ? (
                      <>
                        <button
                          type="button"
                          className="pm-btn pm-btn-sm pm-btn-danger"
                          disabled={revokingId === node.nodeId}
                          onClick={() => void handleRevoke(node.nodeId)}
                        >
                          {revokingId === node.nodeId ? "移除中…" : "确认"}
                        </button>
                        <button type="button" className="pm-link-btn" onClick={() => setConfirmRevokeId(null)}>
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="pm-icon-btn pm-icon-btn-danger"
                        aria-label={`移除 ${node.displayName}`}
                        onClick={() => setConfirmRevokeId(node.nodeId)}
                      >
                        <Trash2 size={17} strokeWidth={1.9} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {selectedNode?.permissions.terminal && (
        <div className="pm-section-block">
          <div className="pm-section-label">快捷终端 · {selectedNode.displayName}</div>
          <div className="pm-group pm-group-pad pm-stack" style={{ gap: 8 }}>
            <div className="pm-row">
              <Terminal size={17} strokeWidth={1.9} className="pm-row-icon" />
              <input
                className="pm-input pm-mono"
                aria-label="终端命令"
                placeholder="git status"
                value={cmd}
                onChange={(e) => setCmd(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void handleExec();
                  }
                }}
              />
              <button
                type="button"
                className="pm-btn pm-btn-sm pm-btn-primary"
                disabled={!cmd.trim() || runningCmd}
                onClick={() => void handleExec()}
              >
                运行
              </button>
            </div>
            {termOut && (
              <pre className="pm-diff">
                {[termOut.stdout, termOut.stderr].filter(Boolean).join("\n") ||
                  `退出码 ${termOut.exitCode ?? 0}`}
              </pre>
            )}
          </div>
        </div>
      )}

      <div className="pm-section-block">
        <div className="pm-section-label">偏好设置</div>
        <div className="pm-group">
          <div className="pm-group-row pm-theme-row">
            <span className="pm-row-label">明暗</span>
            <div className="pm-segmented pm-segmented-inline" role="radiogroup" aria-label="外观模式">
              {(
                [
                  ["system", "跟随系统", Monitor],
                  ["light", "浅色", Sun],
                  ["dark", "深色", Moon],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={theme === id}
                  className={`pm-seg-btn ${theme === id ? "pm-seg-btn-active" : ""}`}
                  onClick={() => onThemeChange(id)}
                >
                  <Icon size={14} strokeWidth={1.9} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="pm-group-row">
            <span className="pm-row">
              <Bell size={19} strokeWidth={1.9} className="pm-row-icon" />
              <span>唤醒通知</span>
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={pushEnabled}
              aria-label="唤醒通知"
              disabled={pushSaving}
              className={`pm-switch ${pushEnabled ? "pm-switch-on" : ""}`}
              onClick={() => void handleSavePush(!pushEnabled)}
            >
              <span className="pm-switch-thumb" aria-hidden />
            </button>
          </div>
          {status?.platform === "android" && (
            <div className="pm-group-row">
              <span className="pm-task-meta">
                安装渠道：直接安装 / GitHub Releases（更新时请从同一渠道覆盖安装）
              </span>
            </div>
          )}
          <button
            type="button"
            className="pm-group-row pm-group-btn"
            onClick={() => setShowPushToken((v) => !v)}
          >
            <span className="pm-muted">推送令牌（高级）</span>
            <ChevronRight
              size={17}
              className="pm-row-icon"
              style={{ transform: showPushToken ? "rotate(90deg)" : undefined, transition: "transform 150ms ease" }}
            />
          </button>
          {showPushToken && (
            <div className="pm-group-row pm-group-pad-sm pm-stack" style={{ gap: 6 }}>
              <input
                className="pm-input pm-mono"
                type="password"
                autoComplete="off"
                disabled={pushSaving || pushEnabled}
                aria-label="推送设备令牌"
                placeholder="Device token (APNs / FCM)"
                value={pushToken}
                onChange={(e) => setPushToken(e.target.value)}
              />
              <span className="pm-task-meta" style={{ fontSize: 11, lineHeight: 1.45 }}>
                留空时自动获取系统令牌。手动更换前请先关闭通知。通知不含会话正文，回到前台后会重新拉取收件箱。
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
