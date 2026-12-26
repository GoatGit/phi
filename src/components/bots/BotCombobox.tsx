import { useMemo, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { RouterAgent } from "@/lib/api/superAgent";
import { cn } from "@/lib/utils";

/**
 * 可搜索的 Bot 选择器（替代百人规模下不可用的原生 <select> 与全量 pill 墙）。
 */
export function BotCombobox({
  bots,
  value,
  onChange,
  placeholder = "选择 Bot…",
  emptyLabel = "不指定",
  allowEmpty = true,
  className,
}: {
  bots: RouterAgent[];
  value: string | null;
  onChange: (botId: string | null) => void;
  placeholder?: string;
  emptyLabel?: string;
  allowEmpty?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const selected = useMemo(
    () => bots.find((b) => b.id === value) ?? null,
    [bots, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? bots.filter(
          (b) =>
            b.name.toLowerCase().includes(q) ||
            b.id.toLowerCase().includes(q) ||
            b.description.toLowerCase().includes(q),
        )
      : bots;
    return list.slice(0, 60);
  }, [bots, query]);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "flex h-8 w-full items-center justify-between gap-2 rounded-control border border-border bg-surface px-2.5 text-left text-[12px] text-fg-1 transition-colors hover:border-border-strong",
            className,
          )}
        >
          <span className={cn("min-w-0 truncate", !selected && "text-fg-3")}>
            {selected ? selected.name : placeholder}
          </span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-1.5">
        <div className="relative mb-1.5">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-3" />
          <input
            type="search"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索 Bot 名称或职责…"
            aria-label="搜索 Bot"
            className="h-7 w-full rounded-md border border-border bg-subtle pl-7 pr-2 text-[12px] text-fg-1 placeholder:text-fg-3 focus:border-border-strong focus:outline-none"
          />
        </div>
        <div className="max-h-56 overflow-y-auto">
          {allowEmpty && !query.trim() && (
            <button
              type="button"
              onClick={() => {
                onChange(null);
                setOpen(false);
              }}
              className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-[12px] text-fg-3 hover:bg-subtle hover:text-fg-1"
            >
              <span>{emptyLabel}</span>
              {!value && <Check className="h-3.5 w-3.5 text-action" />}
            </button>
          )}
          {filtered.length === 0 ? (
            <div className="px-2 py-4 text-center text-[11.5px] text-fg-3">
              无匹配 Bot
            </div>
          ) : (
            filtered.map((bot) => {
              const active = bot.id === value;
              return (
                <button
                  key={bot.id}
                  type="button"
                  onClick={() => {
                    onChange(bot.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-subtle",
                    active && "bg-subtle font-medium text-fg-1",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{bot.name}</span>
                    {bot.description && (
                      <span className="block truncate text-[10.5px] text-fg-3">
                        {bot.description}
                      </span>
                    )}
                  </span>
                  {active && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-action" />
                  )}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
