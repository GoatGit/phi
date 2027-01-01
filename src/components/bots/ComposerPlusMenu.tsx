import { useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  FileText,
  Folder,
  Image as ImageIcon,
  Loader2,
  Plus,
  Sparkles,
  X,
} from "@/components/icons/phiIconSet";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { taskSpecsApi, type ComposerSkillItem } from "@/lib/api/taskSpecs";
import { deferAfterMenuClose, type ComposerAttachment } from "./taskCommands";

function basename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

export function ComposerPlusMenu({
  nodeId,
  disabled,
  onAdd,
}: {
  nodeId?: string;
  disabled?: boolean;
  onAdd: (items: ComposerAttachment[]) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const [skillDialogOpen, setSkillDialogOpen] = useState(false);
  const [skills, setSkills] = useState<ComposerSkillItem[]>([]);
  const [skillsLoading, setSkillsLoading] = useState(false);
  const [skillQuery, setSkillQuery] = useState("");

  const pickPaths = async (kind: "file" | "folder" | "image") => {
    if (pickingRef.current || nodeId) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      const selected = await open({
        directory: kind === "folder",
        multiple: kind !== "folder",
        filters:
          kind === "image"
            ? [
                {
                  name: "图片",
                  extensions: [
                    "png",
                    "jpg",
                    "jpeg",
                    "webp",
                    "gif",
                    "heic",
                    "heif",
                    "bmp",
                  ],
                },
              ]
            : undefined,
      });
      if (!selected) return;
      const list = Array.isArray(selected) ? selected : [selected];
      onAdd(
        list.map((p) => ({
          id: `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind,
          name: basename(p),
          value: p,
        })),
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
  };
  const schedulePick = (kind: "file" | "folder" | "image") => {
    if (pickingRef.current || nodeId) return;
    setMenuOpen(false);
    deferAfterMenuClose(() => void pickPaths(kind));
  };

  const openSkillPicker = async () => {
    setSkillDialogOpen(true);
    setSkillQuery("");
    setSkillsLoading(true);
    try {
      const list = await taskSpecsApi.listSkills(nodeId);
      setSkills(list);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
      setSkills([]);
    } finally {
      setSkillsLoading(false);
    }
  };

  const filteredSkills = skills.filter((s) => {
    const q = skillQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      (s.description ?? "").toLowerCase().includes(q)
    );
  });

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={disabled || picking}
            aria-label="添加文件、文件夹、技能或图片"
            className="flex h-7 w-7 items-center justify-center rounded-control border border-border/80 bg-subtle text-fg-2 transition-colors hover:bg-selected hover:text-fg-1 disabled:opacity-50"
          >
            {picking ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          <DropdownMenuItem
            disabled={disabled || Boolean(nodeId)}
            onSelect={() => schedulePick("file")}
          >
            <FileText className="me-2 h-3.5 w-3.5" />
            <span>引用文件{nodeId ? "（仅本机）" : ""}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={disabled || Boolean(nodeId)}
            onSelect={() => schedulePick("folder")}
          >
            <Folder className="me-2 h-3.5 w-3.5" />
            <span>引用文件夹{nodeId ? "（仅本机）" : ""}</span>
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={disabled || Boolean(nodeId)}
            onSelect={() => schedulePick("image")}
          >
            <ImageIcon className="me-2 h-3.5 w-3.5" />
            <span>添加图片{nodeId ? "（仅本机）" : ""}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => {
              setMenuOpen(false);
              deferAfterMenuClose(() => void openSkillPicker());
            }}
          >
            <Sparkles className="me-2 h-3.5 w-3.5" />
            <span>引用技能{nodeId ? "（远端）" : ""}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={skillDialogOpen} onOpenChange={setSkillDialogOpen}>
        <DialogContent
          className="max-w-md overflow-hidden"
          aria-describedby={undefined}
        >
          <DialogHeader>
            <DialogTitle className="text-[14px]">
              选择技能{nodeId ? "（远程机器）" : ""}
            </DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-2">
            <Input
              value={skillQuery}
              onChange={(e) => setSkillQuery(e.target.value)}
              placeholder="搜索已安装技能…"
              className="h-8 text-[12px]"
            />
            <div className="max-h-64 space-y-1 overflow-y-auto pt-1">
              {skillsLoading ? (
                <div className="flex items-center justify-center py-8 text-[12px] text-fg-3">
                  <Loader2 className="me-2 h-4 w-4 animate-spin" />
                  加载技能列表中…
                </div>
              ) : filteredSkills.length === 0 ? (
                <div className="py-8 text-center text-[12px] text-fg-3">
                  未找到匹配的技能
                </div>
              ) : (
                filteredSkills.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      onAdd([
                        {
                          id: `skill-${s.id}-${Date.now()}`,
                          kind: "skill",
                          name: s.name,
                          value: s.directory || s.id,
                          meta: s.description,
                        },
                      ]);
                      setSkillDialogOpen(false);
                    }}
                    className="flex w-full flex-col items-start rounded-control px-2.5 py-2 text-start transition-colors hover:bg-subtle"
                  >
                    <span className="text-[12.5px] font-medium text-fg-1">
                      {s.name}
                    </span>
                    {s.description && (
                      <span className="line-clamp-1 text-[11px] text-fg-3">
                        {s.description}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          </DialogBody>
          <DialogFooter className="border-t border-border">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setSkillDialogOpen(false)}
            >
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function AttachmentChipsRow({
  attachments,
  onRemove,
}: {
  attachments: ComposerAttachment[];
  onRemove: (id: string) => void;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className="mb-1.5 flex flex-wrap gap-1.5">
      {attachments.map((att) => (
        <span
          key={att.id}
          title={att.value}
          className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-subtle px-2 py-0.5 text-[11px] text-fg-2"
        >
          {att.kind === "file" ? (
            <FileText className="h-3 w-3 shrink-0" />
          ) : att.kind === "folder" ? (
            <Folder className="h-3 w-3 shrink-0" />
          ) : att.kind === "image" ? (
            <ImageIcon className="h-3 w-3 shrink-0" />
          ) : (
            <Sparkles className="h-3 w-3 shrink-0 text-accent" />
          )}
          <span className="truncate">{att.name}</span>
          <button
            type="button"
            onClick={() => onRemove(att.id)}
            className="ms-0.5 rounded-full p-0.5 text-fg-3 hover:text-fg-1"
            aria-label="移除"
          >
            <X className="h-2.5 w-2.5" />
          </button>
        </span>
      ))}
    </div>
  );
}
