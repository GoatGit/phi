import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Laptop,
  Plus,
  Power,
  RefreshCw,
  Smartphone,
  Trash2,
  Wifi,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { encode as encodeQr } from "uqr";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  netApi,
  type NetStatus,
  type NodePermissions,
  type TrustedNode,
} from "@/lib/api/net";
import { cn } from "@/lib/utils";

const PERMISSION_ITEMS: Array<{ key: keyof NodePermissions; label: string }> = [
  { key: "chat", label: "对话" },
  { key: "tasks", label: "任务" },
  { key: "terminal", label: "终端" },
  { key: "connectors", label: "连接器" },
];

function shortNodeId(id: string): string {
  if (!id || id.length <= 12) return id;
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}

export function DevicesSection({
  onDevicesChanged,
}: {
  onDevicesChanged?: () => void;
} = {}) {
  const [status, setStatus] = useState<NetStatus | null>(null);
  const [nodes, setNodes] = useState<TrustedNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);

  const [pairCode, setPairCode] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<number>(0);
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [creatingCode, setCreatingCode] = useState(false);

  const [inputCode, setInputCode] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [pingingId, setPingingId] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<TrustedNode | null>(null);
  const [revoking, setRevoking] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([
        netApi.status(),
        netApi.listNodes(),
      ]);
      setStatus(s);
      setNodes(list);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!pairCode || !expiresAt) {
      setSecondsLeft(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setSecondsLeft(left);
      if (left === 0) {
        setPairCode(null);
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [pairCode, expiresAt]);

  const onDevicesChangedRef = useRef(onDevicesChanged);
  onDevicesChangedRef.current = onDevicesChanged;

  useEffect(() => {
    if (!pairCode) return;
    let active = true;
    let polling = false;
    let consecutiveFailures = 0;
    const poller = setInterval(() => {
      if (polling) return;
      polling = true;
      void netApi
        .pairPoll(pairCode)
        .then((res) => {
          if (!active) return;
          consecutiveFailures = 0;
          if (res.status === "paired" && res.peer) {
            toast.success(`已添加设备「${res.peer.displayName}」`);
            setPairCode(null);
            setExpiresAt(0);
            void refresh();
            onDevicesChangedRef.current?.();
          } else if (res.status === "expired") {
            setPairCode(null);
            setExpiresAt(0);
          }
        })
        .catch(() => {
          consecutiveFailures += 1;
          if (active && consecutiveFailures === 3) {
            toast.error("配对状态查询连续失败，请检查网络连接");
          }
        })
        .finally(() => {
          polling = false;
        });
    }, 2000);
    return () => {
      active = false;
      clearInterval(poller);
    };
  }, [pairCode, refresh]);

  const pairingUri = pairCode
    ? (() => {
        const params = new URLSearchParams({ code: pairCode });
        if (status?.brokerOrigin) params.set("origin", status.brokerOrigin);
        if (status?.displayName) params.set("name", status.displayName);
        if (status?.nodeId) params.set("node", status.nodeId);
        return `phi://pair?${params.toString()}`;
      })()
    : null;

  const pairingQr = useMemo(() => {
    if (!pairingUri) return null;
    try {
      return encodeQr(pairingUri, { ecc: "M", border: 2 });
    } catch {
      return null;
    }
  }, [pairingUri]);

  const handleCopyPairingUri = async () => {
    if (!pairingUri) return;
    try {
      await navigator.clipboard.writeText(pairingUri);
      toast.success("已复制手机配对链接");
    } catch {
      toast.error("复制失败，请手动输入 6 位配对码");
    }
  };

  const handleStart = async () => {
    setStarting(true);
    try {
      const next = await netApi.start();
      setStatus(next);
      toast.success("已开启直连");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    setStopping(true);
    try {
      const next = await netApi.stop();
      setStatus(next);
      toast.success("已暂停直连");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setStopping(false);
    }
  };

  const handleCreateCode = async () => {
    setCreatingCode(true);
    try {
      const res = await netApi.pairCreate();
      setPairCode(res.code);
      setExpiresAt(res.expiresAt || Date.now() + res.expiresIn * 1000);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setCreatingCode(false);
    }
  };

  const handleAcceptCode = async () => {
    const clean = inputCode.replace(/\D/g, "").slice(0, 6);
    if (clean.length !== 6) {
      toast.error("请输入 6 位数字配对码");
      return;
    }
    setAccepting(true);
    try {
      const peer = await netApi.pairAccept(clean);
      setInputCode("");
      toast.success(`已添加设备「${peer.displayName}」`);
      void refresh();
      onDevicesChanged?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setAccepting(false);
    }
  };

  const handleTogglePermission = async (
    node: TrustedNode,
    key: keyof NodePermissions,
  ) => {
    const next: NodePermissions = {
      ...node.permissions,
      [key]: !node.permissions[key],
    };
    try {
      const updated = await netApi.updatePermissions(node.nodeId, next);
      setNodes((prev) =>
        prev.map((n) => (n.nodeId === updated.nodeId ? updated : n)),
      );
      onDevicesChanged?.();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const handlePing = async (node: TrustedNode) => {
    setPingingId(node.nodeId);
    try {
      const res = await netApi.pingNode(node.nodeId);
      if (res.ok) {
        toast.success(`${node.displayName} 在线 · ${res.rttMs ?? 0}ms`);
        void refresh();
      } else {
        setNodes((prev) =>
          prev.map((n) =>
            n.nodeId === node.nodeId
              ? { ...n, lastRttMs: null, lastPath: null }
              : n,
          ),
        );
        toast.error(res.error || "连接失败");
      }
    } catch (e) {
      setNodes((prev) =>
        prev.map((n) =>
          n.nodeId === node.nodeId
            ? { ...n, lastRttMs: null, lastPath: null }
            : n,
        ),
      );
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setPingingId(null);
    }
  };

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      await netApi.revokeNode(revokeTarget.nodeId);
      setNodes((prev) => prev.filter((n) => n.nodeId !== revokeTarget.nodeId));
      void refresh();
      onDevicesChanged?.();
      toast.success(`已移除「${revokeTarget.displayName}」`);
      setRevokeTarget(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setRevoking(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* 本机状态 */}
      <div className="rounded-panel border border-border bg-surface p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-subtle text-fg-1">
              <Laptop className="h-5 w-5" />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[14px] font-semibold text-fg-1">
                  {status?.displayName || "本机"}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium",
                    status?.running
                      ? "bg-success-soft text-success-text"
                      : "bg-subtle text-fg-3",
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      status?.running ? "bg-success" : "bg-fg-3",
                    )}
                  />
                  {loading
                    ? "读取中"
                    : status?.running
                      ? "直连已开启"
                      : "未开启"}
                </span>
              </div>
              {status?.nodeId && (
                <div className="mt-0.5 font-mono text-[11px] text-fg-3">
                  {shortNodeId(status.nodeId)} · {status.platform}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {status?.running ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={stopping || loading}
                onClick={() => void handleStop()}
              >
                <Power className="me-1.5 h-3.5 w-3.5" />
                {stopping ? "暂停中…" : "暂停直连"}
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={starting || loading}
                onClick={() => void handleStart()}
              >
                <Wifi className="me-1.5 h-3.5 w-3.5" />
                {starting ? "开启中…" : "开启直连"}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label="刷新设备"
              title="刷新"
              onClick={() => {
                void refresh();
                onDevicesChanged?.();
              }}
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>

      {/* 配对区 */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="space-y-3 rounded-panel border border-border bg-surface p-4">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold text-fg-1">
              生成配对码
            </span>
            {secondsLeft > 0 && (
              <span className="text-[11px] tabular-nums text-fg-3">
                {secondsLeft}s 后过期
              </span>
            )}
          </div>
          {pairCode ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between rounded-xl border border-action/60 bg-action-soft px-4 py-2.5">
                <span className="font-mono text-[24px] font-bold tracking-[0.22em] text-action">
                  {pairCode}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleCreateCode()}
                >
                  刷新
                </Button>
              </div>
              {pairingQr && (
                <div className="flex items-center justify-center rounded-lg border border-border bg-white p-2.5">
                  <svg
                    role="img"
                    aria-label="手机扫码配对二维码"
                    viewBox={`0 0 ${pairingQr.size} ${pairingQr.size}`}
                    className="h-32 w-32"
                    shapeRendering="crispEdges"
                  >
                    {pairingQr.data.map((row, y) =>
                      row.map((dark, x) =>
                        dark ? (
                          <rect
                            key={`${x}-${y}`}
                            x={x}
                            y={y}
                            width={1}
                            height={1}
                            fill="#111111"
                          />
                        ) : null,
                      ),
                    )}
                  </svg>
                </div>
              )}
              {pairingUri && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-subtle px-2.5 py-1.5">
                  <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-fg-2">
                    <Smartphone className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                    <span className="truncate font-mono">{pairingUri}</span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-2 text-[11px]"
                    onClick={() => void handleCopyPairingUri()}
                  >
                    <Copy className="me-1 h-3 w-3" />
                    复制链接
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={creatingCode}
              onClick={() => void handleCreateCode()}
              className="w-full"
            >
              <Plus className="me-1.5 h-3.5 w-3.5" />
              {creatingCode ? "生成中…" : "添加设备"}
            </Button>
          )}
        </div>

        <div className="space-y-3 rounded-panel border border-border bg-surface p-4">
          <span className="block text-[13px] font-semibold text-fg-1">
            输入对方配对码
          </span>
          <div className="flex items-center gap-2">
            <Input
              value={inputCode}
              aria-label="输入 6 位配对码"
              onChange={(e) =>
                setInputCode(e.target.value.replace(/\D/g, "").slice(0, 6))
              }
              placeholder="6 位数字"
              inputMode="numeric"
              className="h-8 font-mono tracking-[0.2em]"
            />
            <Button
              type="button"
              size="sm"
              disabled={accepting || inputCode.length !== 6}
              onClick={() => void handleAcceptCode()}
            >
              {accepting ? "配对中…" : "配对"}
            </Button>
          </div>
        </div>
      </div>

      {/* 已配对设备列表 */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-semibold text-fg-1">
            已配对设备 ({nodes.length})
          </span>
        </div>

        {loading && nodes.length === 0 ? (
          <div className="rounded-panel border border-border bg-surface px-4 py-8 text-center text-[12.5px] text-fg-3">
            正在加载已配对设备…
          </div>
        ) : nodes.length === 0 ? (
          <div className="rounded-panel border border-dashed border-border bg-surface px-4 py-8 text-center text-[12.5px] text-fg-3">
            还没有其他设备。在另一台电脑打开 PHI，用 6 位配对码即可直连。
          </div>
        ) : (
          <div className="space-y-2">
            {nodes.map((node) => (
              <div
                key={node.nodeId}
                className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-border bg-surface p-3.5"
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-semibold text-fg-1">
                      {node.displayName}
                    </span>
                    {node.lastRttMs != null ? (
                      <span className="rounded-full bg-success-soft px-2 py-px text-[10.5px] font-medium tabular-nums text-success-text">
                        {node.lastPath === "relay" ? "中继" : "直连"} ·{" "}
                        {node.lastRttMs}ms
                      </span>
                    ) : (
                      <span className="rounded-full bg-subtle px-2 py-px text-[10.5px] font-medium text-fg-3">
                        未测速 / 离线
                      </span>
                    )}
                  </div>
                  <div className="font-mono text-[11px] text-fg-3">
                    {shortNodeId(node.nodeId)} · {node.platform}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {PERMISSION_ITEMS.map(({ key, label }) => {
                    const enabled = node.permissions[key];
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={enabled}
                        onClick={() => void handleTogglePermission(node, key)}
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                          enabled
                            ? "border-action bg-action-soft text-action"
                            : "border-border bg-subtle text-fg-3 hover:text-fg-1",
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pingingId === node.nodeId}
                    className="ms-1 h-7 px-2.5 text-[11px]"
                    onClick={() => void handlePing(node)}
                  >
                    {pingingId === node.nodeId ? "测速中…" : "测速"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-danger-text hover:bg-danger-soft"
                    aria-label={`移除 ${node.displayName}`}
                    onClick={() => setRevokeTarget(node)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={revokeTarget !== null}
        title="移除已配对设备？"
        message={
          revokeTarget
            ? `确定要撤销「${revokeTarget.displayName}」的信任权限吗？撤销后需要重新配对才能连接。`
            : ""
        }
        confirmText="移除"
        cancelText="取消"
        pending={revoking}
        onConfirm={() => void handleConfirmRevoke()}
        onCancel={() => {
          if (!revoking) setRevokeTarget(null);
        }}
      />
    </div>
  );
}
