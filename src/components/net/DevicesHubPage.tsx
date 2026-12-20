import { FolderGit2, MonitorSmartphone, RefreshCw, Users } from "lucide-react";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { DevicesSection } from "@/components/settings/DevicesSection";
import { AgentAvatar } from "@/components/tasks/AgentAvatar";
import { Button } from "@/components/ui/button";
import {
  shortMachineName,
  type RemoteNodesSnapshot,
} from "@/hooks/useRemoteNodes";
import type {
  RemoteBotItem,
  RemoteGroupItem,
  RemoteWorkspaceItem,
} from "@/lib/api/net";

interface DevicesHubPageProps {
  remoteNodes: RemoteNodesSnapshot;
  onSelectRemoteBot: (bot: RemoteBotItem) => void;
  onSelectRemoteGroup: (group: RemoteGroupItem) => void;
  onSelectRemoteWorkspace: (workspace: RemoteWorkspaceItem) => void;
}

export function DevicesHubPage({
  remoteNodes,
  onSelectRemoteBot,
  onSelectRemoteGroup,
  onSelectRemoteWorkspace,
}: DevicesHubPageProps) {
  const { bots, groups, workspaces, onlineNodeIds, loading, refresh } =
    remoteNodes;
  const hasRemoteResources =
    bots.length > 0 || groups.length > 0 || workspaces.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AppPageHeader
        title={
          <span className="flex items-center gap-2">
            <MonitorSmartphone className="h-5 w-5 text-fg-2" />
            <span>设备</span>
            {onlineNodeIds.length > 0 && (
              <span className="inline-flex h-[20px] items-center gap-1.5 rounded-full bg-success-soft px-2 text-[11px] font-normal text-success">
                <span className="h-1.5 w-1.5 rounded-full bg-success" />
                {onlineNodeIds.length} 台在线
              </span>
            )}
          </span>
        }
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={refresh}
            className="h-7 px-2.5 text-[11.5px]"
          >
            <RefreshCw className="me-1 h-3 w-3" />
            刷新
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto flex max-w-4xl flex-col gap-6">
          <DevicesSection onDevicesChanged={refresh} />

          {hasRemoteResources && (
            <section className="space-y-4">
              {bots.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[12.5px] font-medium text-fg-2">
                    远程 Bots ({bots.length})
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {bots.map((rb) => (
                      <button
                        key={`${rb.nodeId}:${rb.id}`}
                        type="button"
                        onClick={() => onSelectRemoteBot(rb)}
                        className="flex items-center gap-2.5 rounded-panel border border-border bg-surface px-3 py-2.5 text-start transition-colors hover:bg-subtle"
                      >
                        <AgentAvatar
                          agentId={rb.id}
                          avatar={rb.avatar}
                          size={32}
                          className="shrink-0 rounded-[24%]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-fg-1">
                            {rb.name}
                          </div>
                          <div className="truncate text-[11px] text-fg-3">
                            {shortMachineName(rb.nodeName)}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {groups.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[12.5px] font-medium text-fg-2">
                    远程群组 ({groups.length})
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {groups.map((rg) => (
                      <button
                        key={`${rg.nodeId}:${rg.id}`}
                        type="button"
                        onClick={() => onSelectRemoteGroup(rg)}
                        className="flex items-center gap-2.5 rounded-panel border border-border bg-surface px-3 py-2.5 text-start transition-colors hover:bg-subtle"
                      >
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[24%] bg-subtle text-fg-2">
                          <Users className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-fg-1">
                            {rg.name}
                          </div>
                          <div className="truncate text-[11px] text-fg-3">
                            {shortMachineName(rg.nodeName)} ·{" "}
                            {rg.memberBotIds.length} 人
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {workspaces.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[12.5px] font-medium text-fg-2">
                    远程工作区 ({workspaces.length})
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {workspaces.map((rws) => (
                      <button
                        key={`${rws.nodeId}:${rws.root}`}
                        type="button"
                        onClick={() => onSelectRemoteWorkspace(rws)}
                        className="flex items-center gap-2.5 rounded-panel border border-border bg-surface px-3 py-2.5 text-start transition-colors hover:bg-subtle"
                      >
                        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[24%] border border-border bg-subtle text-fg-2">
                          <FolderGit2 className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-[13px] font-medium text-fg-1">
                            {rws.name}
                          </div>
                          <div className="truncate text-[11px] text-fg-3">
                            {shortMachineName(rws.nodeName)}
                            {rws.openTasks > 0
                              ? ` · ${rws.openTasks} 待办`
                              : ""}
                          </div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
