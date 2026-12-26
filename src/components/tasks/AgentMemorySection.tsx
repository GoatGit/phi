import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { superAgentApi, type AgentMemory } from "@/lib/api/superAgent";

/**
 * 这个智能体在这个仓库里的两份记忆（R-MEM-1）。
 *
 * 两份都直接给原文编辑：记忆只有人看得懂才改得动，藏成「设置项」它就再也没人维护。
 * 存是整体覆盖，不做行级合并——机器追加的条目也走同一个文件，冲突就交给人判断。
 */
export function AgentMemorySection({
  root,
  agentId,
  agentName,
}: {
  root: string | null;
  agentId: string | null;
  agentName: string | null;
}) {
  const { t } = useTranslation();
  const [memory, setMemory] = useState<AgentMemory | null>(null);
  const [persona, setPersona] = useState("");
  const [notes, setNotes] = useState("");
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadSeqRef = useRef(0);

  const load = useCallback(async () => {
    if (!root || !agentId) return;
    const seq = ++loadSeqRef.current;
    try {
      const value = await superAgentApi.agentMemory(root, agentId);
      if (seq !== loadSeqRef.current) return;
      setMemory(value);
      setPersona(value.persona);
      setNotes(value.memory);
    } catch {
      if (seq !== loadSeqRef.current) return;
      // 读不到记忆不该打断看卡片：给一个空编辑区，人想写就能写。
      setMemory(null);
    }
  }, [root, agentId]);

  useEffect(() => {
    void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);

  if (!root || !agentId) return null;

  const dirty =
    memory === null || persona !== memory.persona || notes !== memory.memory;

  const save = async () => {
    setSaving(true);
    try {
      await superAgentApi.saveAgentMemory(root, agentId, persona, notes);
      await load();
      toast.success(t("tasks.memory.saved"));
    } catch (error) {
      toast.error(String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label={t("tasks.memory.title")} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="m-0 text-body font-medium text-fg-1">
          {t("tasks.memory.title")}
        </h3>
        <Button
          variant="ghost"
          size="compact"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          {open ? t("tasks.memory.hide") : t("tasks.memory.show")}
        </Button>
      </div>

      <p className="m-0 text-caption leading-relaxed text-fg-3">
        {t("tasks.memory.hint", { agent: agentName ?? agentId })}
        {memory && memory.archiveChars > 0
          ? ` ${t("tasks.memory.archived", { count: memory.archiveChars })}`
          : ""}
      </p>

      {open ? (
        <>
          <label className="block space-y-1">
            <span className="text-caption text-fg-2">
              {t("tasks.memory.persona")}
            </span>
            <textarea
              value={persona}
              rows={4}
              onChange={(event) => setPersona(event.target.value)}
              placeholder={t("tasks.memory.personaPlaceholder")}
              className="w-full resize-y rounded-[6px] border border-border bg-canvas px-2 py-1 font-mono text-caption text-fg-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-caption text-fg-2">
              {t("tasks.memory.memory")}
            </span>
            <textarea
              value={notes}
              rows={6}
              onChange={(event) => setNotes(event.target.value)}
              placeholder={t("tasks.memory.memoryPlaceholder")}
              className="w-full resize-y rounded-[6px] border border-border bg-canvas px-2 py-1 font-mono text-caption text-fg-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          </label>
          <div className="flex items-center gap-2">
            <Button
              size="compact"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {t("tasks.memory.save")}
            </Button>
            <span className="min-w-0 truncate font-mono text-caption text-fg-3">
              {memory?.dir ?? ""}
            </span>
          </div>
        </>
      ) : null}
    </section>
  );
}
