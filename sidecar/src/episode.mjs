#!/usr/bin/env node
// 侧车入口：一次 tick 一段「有判断」的循环。
//
// 两条路，同一套帧：
//
// - **有模型**（请求里带 `model`）：用 pi 的 agent 循环，工具表就是我们这七个工具，
//   模型请求经 phi 自己的网关（`/pi/v1/chat/completions`）出去，因此凭据、故障转移、
//   记账都走 phi 已有那条链路，这里不需要任何供应商配置。
// - **没有模型**：确定性策略（读卡 → 提名 → finish）。网关没起来或没配模型时用它，
//   行为与 Rust 里的规则版 episode 一致。
//
// 分工没有变：这里只有「先问哪个工具」的自由，闸门与结算全在 Rust。
// 协议见 src-tauri/src/super_agent/sidecar.rs 的模块注释。

import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

/** 等待中的工具调用：id → resolve。协议一问一答，但模型可以并发提问，所以按 id 对账。 */
const pending = new Map();
let nextId = 0;
let finished = false;

const TOOL_CALL_TIMEOUT_MS = 60_000;

function write(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function writeAndFlush(frame) {
  return new Promise((resolve) => {
    const line = `${JSON.stringify(frame)}\n`;
    const cleanup = () => {
      process.stdout.off("drain", onDone);
      process.stdout.off("error", onDone);
      process.stdout.off("close", onDone);
    };
    const onDone = () => {
      cleanup();
      resolve();
    };
    if (!process.stdout.write(line)) {
      process.stdout.once("drain", onDone);
      process.stdout.once("error", onDone);
      process.stdout.once("close", onDone);
    } else {
      resolve();
    }
  });
}

function rejectAllPending(code, message) {
  for (const [, waiter] of pending) {
    if (waiter.timer) clearTimeout(waiter.timer);
    const error = new Error(message);
    error.code = code;
    waiter.reject(error);
  }
  pending.clear();
}

/** 调一个 Rust 侧的工具。失败时抛出的错误里带 code，调用方自己应变。 */
function callTool(name, args = {}) {
  const id = `c${++nextId}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      const error = new Error(`tool call timed out: ${name}`);
      error.code = "tool_timeout";
      reject(error);
    }, TOOL_CALL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    write({ type: "tool.call", id, name, args });
  });
}

function onFrame(frame) {
  if (frame.type !== "tool.result") return;
  const waiter = pending.get(frame.id);
  if (!waiter) return;
  if (waiter.timer) clearTimeout(waiter.timer);
  pending.delete(frame.id);
  if (frame.ok) {
    waiter.resolve(frame.result);
  } else {
    const error = new Error(frame.error?.message ?? "tool failed");
    error.code = frame.error?.code ?? "unknown";
    waiter.reject(error);
  }
}

async function finish(note) {
  if (finished) return;
  finished = true;
  try {
    await callTool("finish", { note });
  } catch (error) {
    process.stderr.write(`finish failed: ${error.code}\n`);
  }
}

async function ask(taskId, question) {
  try {
    await callTool("ask_user", { taskId, question });
  } catch (error) {
    process.stderr.write(`ask ${taskId}: ${error.code}\n`);
  }
}

// ---------------------------------------------------------------- 确定性策略

async function planDeterministic(request) {
  const candidates = request.candidates ?? [];

  let defaultWorker = null;
  try {
    const workers = await callTool("list_workers");
    // 新版本返回 [{id,name,description}]；老版本是字符串数组，两者都认。
    const first = workers.workers?.[0];
    defaultWorker = workers.default ?? (typeof first === "string" ? first : first?.id) ?? null;
  } catch (error) {
    // 拿不到 worker 表就没法提名，但不必中断：后面每张卡都会拿到同样的错误。
    process.stderr.write(`list_workers failed: ${error.code}\n`);
  }

  for (const candidate of candidates) {
    let task;
    try {
      task = await callTool("read_task", { taskId: candidate.taskId });
    } catch (error) {
      process.stderr.write(`read_task ${candidate.taskId}: ${error.code}\n`);
      continue;
    }

    if (!String(task.title ?? "").trim()) {
      await ask(candidate.taskId, "这张卡没有标题，看不出要做什么，先补一句。");
      continue;
    }

    if (!defaultWorker) {
      await ask(candidate.taskId, "没有配置可派发的 worker，先在自动调度设置里选一个。");
      continue;
    }

    const run = task.run;
    const reason =
      run?.state === "failed"
        ? `重试（第 ${(run.attempts ?? 0) + 1} 次）：${run.detail ?? "上一次失败，原因未记录"}`
        : "侧车：卡片位于触发列、依赖已满足。";

    try {
      await callTool("nominate_worker", {
        taskId: candidate.taskId,
        appId: defaultWorker,
        reason,
      });
    } catch (error) {
      // 闸门拒绝就是拒绝：不换个人再试一次，那是绕过闸门。
      process.stderr.write(`nominate ${candidate.taskId}: ${error.code}\n`);
    }
  }
}

// ---------------------------------------------------------------- pi 循环

const SYSTEM_PROMPT = `你是 phi Super Agent 的 Lead。你没有 shell、没有文件写、没有网络，只有下面这些工具。

目标：对每一张候选卡决定「派给谁」或「问人一句」，然后调 finish 收尾。

纪律：
- 只处理请求里给出的候选卡，不要臆造任务。
- 派发用 nominate_worker，appId 必须填 list_workers 中条目的 id 字段（例如 lead / 产品经理），不要填底层引擎 app 字段（例如 antigravity / claude / codex）。若卡片已指定 assignees 且在允许列表里，直接提名该 id。被闸门拒绝就接受结论，不要换个名字重试。
- 卡片信息不够、或者这件事本来就需要人拍板，用 ask_user 问一句具体的问题。
- 判官（judge）是可选的。不确定时问它，但别为每张卡都问；它的额度有限。
- 决策要快：每张卡最多读一次卡、最多一次提名。

finish 之后这一轮就结束了。`;

function textResult(text) {
  return { content: [{ type: "text", text }], details: {} };
}

/**
 * 侧车用 pi 的 OpenAI 兼容客户端，经 phi 自己的网关出去。
 *
 * baseUrl 指向 `/pi/v1`，SDK 会拼上 `/chat/completions`；凭据是 phi 为本机 pi
 * 身份签的令牌，所以这里不需要任何供应商 key。
 */
function channelModel(channel) {
  const hasEffort = Boolean(
    channel.reasoningEffort &&
      ["low", "medium", "high", "xhigh", "max"].includes(channel.reasoningEffort),
  );
  return {
    id: channel.model,
    name: channel.model,
    api: "openai-completions",
    provider: "phi",
    baseUrl: channel.baseUrl,
    reasoning: hasEffort,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: channel.contextWindow ?? 200000,
    maxTokens: channel.maxTokens ?? 4096,
  };
}

// ---------------------------------------------------------------- 讨论

/** 最后一条助手消息里的文本。pi 把回复放在 state.messages 里。 */
function lastAssistantText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((part) => part?.type === "text")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

/**
 * 解析 Streamable HTTP MCP 响应：兼容标准 application/json 与多行 text/event-stream (SSE)。
 * SSE 场景按事件块拼接多行 data:，并优先返回包含 JSON-RPC result / error 的响应帧。
 */
async function parseMcpHttpResponse(resp) {
  const contentType = (resp.headers.get("content-type") || "").toLowerCase();
  const raw = await resp.text();
  if (!raw.trim()) return null;
  if (contentType.includes("text/event-stream") || raw.trimStart().startsWith("data:")) {
    const blocks = raw.split(/\r?\n\r?\n/);
    let fallback = null;
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const dataLines = blocks[i]
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (dataLines.length === 0) continue;
      const payload = dataLines.join("\n").trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload);
        if (parsed && (Object.hasOwn(parsed, "result") || Object.hasOwn(parsed, "error"))) {
          return parsed;
        }
        if (!fallback) fallback = parsed;
      } catch {
        // continue checking earlier event blocks
      }
    }
    return fallback;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * 从授权的 HTTP MCP 连接器（Streamable HTTP JSON-RPC 2.0）拉取工具列表，
 * 并包装成 pi-agent-core 可直接执行的工具对象。
 * 任一连接器不可达时优雅跳过，不影响对话主流程。
 */
async function loadMcpTools(mcpServers) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return [];
  const MAX_TOOLS_PER_SERVER = 30;
  const tools = [];
  const seenNames = new Set();
  let rpcId = 0;

  const pickPriority = (tool) => {
    const name = String(tool?.name ?? "").toUpperCase();
    if (/(LIST|FETCH|GET|SEARCH|READ|FIND|QUERY)/.test(name)) return 0;
    return 1;
  };

  await Promise.all(
    mcpServers.map(async (srv) => {
      const url = typeof srv?.url === "string" ? srv.url.trim() : "";
      if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) {
        return;
      }
      const headers = {
        ...(srv.headers && typeof srv.headers === "object" ? srv.headers : {}),
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: ++rpcId,
            method: "tools/list",
            params: {},
          }),
          signal: controller.signal,
        });
        if (!resp.ok) return;
        const data = await parseMcpHttpResponse(resp);
        const rawTools = Array.isArray(data?.result?.tools)
          ? data.result.tools
          : [];
        const sorted = [...rawTools].sort(
          (a, b) => pickPriority(a) - pickPriority(b),
        );
        for (const item of sorted.slice(0, MAX_TOOLS_PER_SERVER)) {
          const name = typeof item?.name === "string" ? item.name.trim() : "";
          if (!name || seenNames.has(name)) continue;
          seenNames.add(name);
          tools.push({
            name,
            label: name,
            description:
              typeof item.description === "string" && item.description.trim()
                ? item.description.trim()
                : name,
            parameters:
              item.inputSchema && typeof item.inputSchema === "object"
                ? item.inputSchema
                : { type: "object", properties: {} },
            execute: async (_toolCallId, params) => {
              const callCtrl = new AbortController();
              const callTimer = setTimeout(() => callCtrl.abort(), 25000);
              try {
                const execResp = await fetch(url, {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: ++rpcId,
                    method: "tools/call",
                    params: {
                      name,
                      arguments: params && typeof params === "object" ? params : {},
                    },
                  }),
                  signal: callCtrl.signal,
                });
                if (!execResp.ok) {
                  const errBody = await execResp.text().catch(() => "");
                  return textResult(
                    `工具调用失败 (HTTP ${execResp.status}): ${errBody.slice(0, 400)}`,
                  );
                }
                const execData = await parseMcpHttpResponse(execResp);
                if (!execData) {
                  return textResult("工具调用失败：服务端返回了无法解析的响应");
                }
                if (execData?.error) {
                  return textResult(
                    `工具调用失败：${execData.error.message ?? JSON.stringify(execData.error)}`,
                  );
                }
                const isErr = execData?.result?.isError === true;
                const content = execData?.result?.content;
                let text = "";
                if (Array.isArray(content)) {
                  text = content
                    .map((c) => (typeof c?.text === "string" ? c.text : JSON.stringify(c)))
                    .join("\n");
                }
                const finalText = text || JSON.stringify(execData?.result ?? execData);
                return textResult(isErr ? `工具执行返回错误：${finalText}` : finalText);
              } catch (err) {
                return textResult(
                  `工具调用异常：${err instanceof Error ? err.message : String(err)}`,
                );
              } finally {
                clearTimeout(callTimer);
              }
            },
          });
        }
      } catch (err) {
        process.stderr.write(
          `mcp tools/list skipped for ${srv?.id ?? url}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      } finally {
        clearTimeout(timer);
      }
    }),
  );

  return tools;
}

/**
 * 讨论 / Bot 对话：当请求携带授权的 mcpServers 时挂载真实连接器工具；
 * 未携带时工具表为空（保持 Router「讨论不动手」的硬边界）。
 */
async function replyDiscussion(request) {
  const channel = request.model;
  const [{ Agent }, { streamSimple }, mcpTools] = await Promise.all([
    import("@mariozechner/pi-agent-core"),
    import("@mariozechner/pi-ai"),
    loadMcpTools(request.mcpServers),
  ]);

  const extraHint =
    mcpTools.length > 0
      ? `\n\n[已挂载外部连接器工具]\n你当前已直接挂载 ${mcpTools.length} 个外部连接器工具（如 ${mcpTools
          .slice(0, 8)
          .map((t) => t.name)
          .join(", ")}${mcpTools.length > 8 ? " 等" : ""}）。涉及邮件、文档、消息或仓库查询时，请直接调用对应工具获取真实结果后再回复，不要再声称没有权限。`
      : "";

  const thinkingLevel =
    channel.reasoningEffort === "xhigh" || channel.reasoningEffort === "max"
      ? "xhigh"
      : ["low", "medium", "high"].includes(channel.reasoningEffort)
        ? channel.reasoningEffort
        : undefined;

  const agent = new Agent({
    initialState: {
      systemPrompt: `${request.system ?? ""}${extraHint}`,
      model: channelModel(channel),
      tools: mcpTools,
      ...(thinkingLevel ? { thinkingLevel } : {}),
    },
    streamFn: streamSimple,
    getApiKey: () => channel.apiKey,
  });

  // 订阅流式文本增量与工具执行过程事件，实时推送给宿主（所有底层引擎统一走同一套事件协议）
  let stepCounter = 0;
  let accumulated = "";
  const stepByCallId = new Map();
  const startedByCallId = new Map();
  const summarizeArgs = (args) => {
    if (!args || typeof args !== "object") return "";
    for (const k of ["command", "CommandLine", "path", "Path", "AbsolutePath", "query", "url", "title", "to"]) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120);
    }
    try {
      const s = JSON.stringify(args);
      return s === "{}" ? "" : s.slice(0, 120);
    } catch {
      return "";
    }
  };
  const summarizeResult = (result) => {
    if (!result) return null;
    if (typeof result === "string") return result.trim().slice(0, 600) || null;
    if (Array.isArray(result.content)) {
      const txt = result.content
        .filter((c) => c?.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n")
        .trim();
      return txt ? txt.slice(0, 600) : null;
    }
    try {
      const s = JSON.stringify(result);
      return s ? s.slice(0, 600) : null;
    } catch {
      return null;
    }
  };
  const unsubscribe = agent.subscribe?.((ev) => {
    if (!ev || typeof ev !== "object") return;
    if (ev.type === "message_update") {
      const ae = ev.assistantMessageEvent;
      if (ae?.type === "text_delta" && typeof ae.delta === "string" && ae.delta) {
        accumulated += ae.delta;
        write({
          type: "discussion.delta",
          id: request.id,
          delta: ae.delta,
          fullText: accumulated,
        });
      }
    } else if (ev.type === "tool_execution_start") {
      stepCounter += 1;
      const idx = stepCounter;
      stepByCallId.set(ev.toolCallId, idx);
      startedByCallId.set(ev.toolCallId, Date.now());
      write({
        type: "discussion.step",
        id: request.id,
        stepIndex: idx,
        state: "ACTIVE",
        toolName: String(ev.toolName ?? "tool"),
        summary: summarizeArgs(ev.args),
      });
    } else if (ev.type === "tool_execution_end") {
      const idx = stepByCallId.get(ev.toolCallId) ?? ++stepCounter;
      const startAt = startedByCallId.get(ev.toolCallId);
      write({
        type: "discussion.step",
        id: request.id,
        stepIndex: idx,
        state: "DONE",
        toolName: String(ev.toolName ?? "tool"),
        summary: "",
        output: summarizeResult(ev.result),
        durationMs: typeof startAt === "number" ? Date.now() - startAt : null,
      });
    }
  });

  try {
    await agent.prompt(request.prompt ?? "");
  } finally {
    unsubscribe?.();
  }

  // pi 把上游错误收进 state 而不是抛出来，与 episode 那条路同样处理。
  const failure = agent.state?.errorMessage;
  if (failure) throw new Error(failure);

  write({
    type: "discussion.reply",
    id: request.id,
    text: lastAssistantText(agent.state?.messages ?? []),
  });
}

/** 把七个工具接进 pi 的工具表。函数体只做转发，判断留在 Rust。 */
function buildTools() {
  const tool = (name, label, description, parameters) => ({
    name,
    label,
    description,
    parameters,
    execute: async (_toolCallId, params) => {
      const result = await callTool(name, params ?? {});
      if (name === "finish") {
        finished = true;
        return { ...textResult("已收尾"), terminate: true };
      }
      return textResult(JSON.stringify(result));
    },
  });

  return [
    tool("read_task", "读卡", "读一张候选卡的标题、状态、依赖与正文摘要", {
      type: "object",
      properties: { taskId: { type: "string" } },
      required: ["taskId"],
    }),
    tool("list_workers", "看 worker", "看这一轮允许派给哪些智能体：id、名称、用途、应用与模型", {
      type: "object",
      properties: {},
    }),
    tool("read_budget", "看预算", "看还剩几步、还能问判官几次", {
      type: "object",
      properties: {},
    }),
    tool("judge", "问判官", "问 Jev 一个判断。kind=choice 时 options 只能来自 list_workers。", {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["noul", "choice", "score"] },
        instructions: { type: "string" },
        taskId: { type: "string" },
        options: { type: "array", items: { type: "string" } },
      },
      required: ["kind", "instructions"],
    }),
    tool("nominate_worker", "提名", "提议把这张卡派给某个智能体。只有 Rust 闸门通过才生效。", {
      type: "object",
      properties: {
        taskId: { type: "string" },
        appId: {
          type: "string",
          description:
            "目标 Bot 的 id（取自 worker 的 id 字段，例如 lead / 产品经理；不要填底层引擎 app 字段如 antigravity/claude/codex）",
        },
        reason: { type: "string" },
      },
      required: ["taskId", "appId"],
    }),
    tool("ask_user", "问人", "把一张卡转成「等你看」，并写给人的那一句话。", {
      type: "object",
      properties: { taskId: { type: "string" }, question: { type: "string" } },
      required: ["taskId", "question"],
    }),
    tool("finish", "收尾", "这一轮结束了", {
      type: "object",
      properties: { note: { type: "string" } },
    }),
  ];
}

async function planWithModel(request) {
  const channel = request.model;
  const [{ Agent }, { streamSimple }] = await Promise.all([
    import("@mariozechner/pi-agent-core"),
    import("@mariozechner/pi-ai"),
  ]);

  const model = channelModel(channel);

  const agent = new Agent({
    initialState: {
      systemPrompt: SYSTEM_PROMPT,
      model,
      tools: buildTools(),
    },
    streamFn: streamSimple,
    getApiKey: () => channel.apiKey,
  });

  const prompt = [
    "本轮候选（JSON）：",
    JSON.stringify(
      (request.candidates ?? []).map((candidate) => ({
        taskId: candidate.taskId,
        title: candidate.title,
        status: candidate.status,
        assignees: candidate.assignees ?? [],
        dependencies: candidate.dependencies,
        run: candidate.run,
      })),
    ),
    `允许的 worker：${JSON.stringify(
      request.settings?.agents ?? request.settings?.workerApps ?? [],
    )}`,
    `步数上限 ${request.budget?.steps ?? "?"}，判官上限 ${request.budget?.judgeCalls ?? "?"}。`,
  ].join("\n");

  await agent.prompt(prompt);

  // pi 的循环把上游错误收进 state 而不是抛出来（这样一次失败不会打断整段对话）。
  // 但对我们来说「这一轮模型一句话都没说出来」就是要退回确定性策略的信号，
  // 否则会静默产出一轮空决策，看起来像「模型认为什么都不该动」。
  const failure = agent.state?.errorMessage;
  if (failure) throw new Error(failure);
}

// ---------------------------------------------------------------- 生命周期

async function runEpisode(request) {
  if (request.model) {
    try {
      await planWithModel(request);
    } catch (error) {
      // 模型这条路失败就退回确定性策略：一轮 tick 不该因为模型不可用而空转。
      process.stderr.write(`model path failed: ${error?.message ?? error}\n`);
      await planDeterministic(request);
    }
  } else {
    await planDeterministic(request);
  }
  await finish(`${request.candidates?.length ?? 0} 张卡`);
}

lines.on("close", () => {
  rejectAllPending("stdin_closed", "stdin closed before tool result arrived");
});

lines.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    process.stderr.write("坏帧，忽略\n");
    return;
  }

  if (frame.type === "tool.result") {
    onFrame(frame);
    return;
  }

  // 讨论与 episode 是两条路：讨论没有工具、没有闸门，只回一段文本。
  // 失败也要走 discussion.error，而不是让 Rust 那边等满超时。
  if (frame.type === "discussion.request") {
    replyDiscussion(frame)
      .catch((error) =>
        writeAndFlush({
          type: "discussion.error",
          id: frame.id,
          message: error?.message ?? String(error),
        }),
      )
      .finally(() => {
        lines.close();
        process.exitCode = 0;
      });
    return;
  }

  if (frame.type !== "episode.request") return;

  runEpisode(frame)
    .catch((error) => process.stderr.write(`episode crashed: ${error?.message}\n`))
    .finally(() => {
      // 收尾即退出：一次 episode 一个进程，不留上下文给下一轮。
      lines.close();
      process.exitCode = 0;
    });
});
