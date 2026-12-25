import {
  Clock,
  ListTodo,
  Radio,
  Swords,
  Workflow,
} from "@/components/icons/phiIconSet";
import { SLASH_TASK_COMMANDS, type SlashTaskCommandDef } from "./taskCommands";
import { cn } from "@/lib/utils";

function iconFor(cmd: string) {
  switch (cmd) {
    case "/timer":
      return Clock;
    case "/signal":
      return Radio;
    case "/arena":
      return Swords;
    case "/relay":
      return Workflow;
    default:
      return ListTodo;
  }
}

export function SlashCommandMenu({
  query,
  activeIndex,
  onSelect,
}: {
  query: string;
  activeIndex: number;
  onSelect: (def: SlashTaskCommandDef) => void;
}) {
  const q = query.trim().toLowerCase();
  const items = SLASH_TASK_COMMANDS.filter(
    (c) =>
      c.command.startsWith(q) ||
      c.label.toLowerCase().includes(q.replace(/^\//, "")),
  );
  if (items.length === 0) return null;

  return (
    <div className="mb-1.5 overflow-hidden rounded-panel border border-border bg-surface shadow-lg">
      <div className="border-b border-border/70 px-2.5 py-1 text-[10.5px] font-medium text-fg-3">
        任务指令 · 未输入指令时按普通聊天发送
      </div>
      <div className="p-1">
        {items.map((item, idx) => {
          const Icon = iconFor(item.command);
          const active = idx === activeIndex % items.length;
          return (
            <button
              key={item.command}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                onSelect(item);
              }}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-start transition-colors",
                active
                  ? "bg-surface-alt text-fg-1"
                  : "text-fg-2 hover:bg-surface-alt/70",
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="font-mono text-[12px] font-medium text-fg-1">
                {item.command}
              </span>
              <span className="text-[11.5px] font-medium text-fg-2">
                {item.label}
              </span>
              <span className="ms-auto truncate text-[11px] text-fg-3">
                {item.hint}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
