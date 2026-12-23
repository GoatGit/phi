# 借鉴 Orca 的能力需求清单（P0 / P1）

> 状态：六项已实现（R-WT / R-RV / R-CT / R-EV / R-MEM / R-LF），逐条对照见第 6 节「实施状态」
> 来源：2026-11-29 对 `stablyai/orca` 的调研（该仓库 README 与其在 orca.dev 的文档）
> 相关实现：`src-tauri/src/super_agent/`、`src-tauri/src/tasks/`、`src/components/tasks/`、`src/components/sessions/reader/`
> 前置阅读：[super-agent-router.md](./design/super-agent-router.md) 讲调度循环与进程边界，[agent-centric-board.md](./design/agent-centric-board.md) 讲智能体与看板的关系

## 0. 为什么只借这几项

Orca 是「给现成的命令行智能体做工作台」：一个运行一份 git 工作树、需要人处理的事情收敛成一条审阅队列、人可以用终端和命令行驱动它、智能体也能反过来驱动它。

phi 已经把 Orca 缺的那一半做完了：任务卡是仓库里的 markdown，卡片带状态、依赖、验收标准，有讨论阶段，有判官挑人，有「等你看」和超时重派。所以本文不讨论 Orca 的交互外壳（分屏、主题、手机端、Design Mode），只借它的执行面——也就是 phi 现在会真出问题的地方。

六项需求，按「不加会不会出事」排序：

| 编号 | 需求 | 优先级 | 不加的后果 |
|---|---|---|---|
| R-WT | 每个运行一份 git 工作树 | P0 | 两张卡同时开工会互相改同一份文件，冲突与验证结果无法归因 |
| R-RV | 审阅队列：一屏看 diff、行级批注回给智能体 | P0 | 「等你看」点进去只有日志，收不收得靠人翻会话猜 |
| R-CT | 控制面：智能体可反向驱动 phi | P0 | 智能体之间无法真的交接，「派给」只能靠人点 |
| R-EV | 事件触发（PR、检查失败、webhook） | P1 | 只能按时间跑，PR 挂了还得人来建卡 |
| R-MEM | 每个智能体一份可读可改的长期记忆 | P1 | 同一个智能体跑一百次也不会比第一次更懂这个项目 |
| R-LF | 运行不随窗口关闭而中断 | P1 | 长任务跑到一半关窗口就没了，退出码也拿不到 |

## 1. 术语

- **工作树（worktree）**：同一个 git 仓库同时检出的多份目录，各自停在不同分支上，互不影响。`git worktree add` 就是它的命令。
- **运行（run）**：一次派发——某张卡被某个智能体领走、在某个工作树里执行到结束。phi 现在已有这个概念（`WorkerRecord`、`RunState`），只是没有独立的工作树。
- **审阅队列**：把「跑完了等你决定收还是退」的运行排成一列，一屏内完成看改动与给反馈。phi 现在只有分散在各张卡里的状态徽标。
- **控制面**：让外部程序（这里指智能体自己）调用 phi 的入口。Orca 提供命令行与 MCP 服务器两种；phi 目前只有反向的一侧（把 MCP 配置写给 Claude、Codex 等）。
- **事件触发**：由「发生了什么」而不是「到点了」来建卡派活，例如某个 PR 打开、某次检查失败、某个 webhook 到达。

## 2. 需求项

### R-WT 每个运行一份 git 工作树（P0）

**要解决的问题。** 现在派发只带一个 `root`（`super_agent/model.rs` 的 `DispatchSpec`），worker 直接开在用户的工作区里。两张卡同时进行时，两个智能体改的是同一份文件：谁改的、谁覆盖了谁、这次验证结果属于哪张卡，都查不清。收尾也很脏，卡片完成以后代码改动留在工作区里，和下一张卡的改动混在一起。

Orca 的做法很朴素：一次运行一棵工作树，失败整棵删掉，成功留个分支。phi 照抄这一层就够，不需要发明新概念。

**需求。**

- R-WT-1 派发前为该运行创建工作树，命名可预期（用卡片 ID 就够了），落在仓库之外或忽略目录内，不污染 `git status`。
- R-WT-2 worker 的工作目录指向该工作树；智能体读写的代码、跑的测试、产出的日志都在树内。
- R-WT-3 卡片 frontmatter 记录这次运行的分支名与工作树路径；卡片详情页能看到这两项，并能一键在文件管理器或终端里打开。
- R-WT-4 运行结束时按结果分流：成功保留工作树与分支等合并；失败、超时、被取消则删除工作树，分支是否保留由配置决定。
- R-WT-5 卡片的「等你看」状态与工作树绑定：人决定退回时，同一个工作树继续用于返工，不重新开一棵。
- R-WT-6 工作树创建失败（磁盘满、同名分支已存在、仓库在 rebase 中）必须让这张卡停在待办并写明原因，不允许退化成「在用户工作区里裸跑」。

**必须先定的一条约束。** phi 的卡片本身就是仓库里的文件（Backlog.md 布局：`backlog/config.yml` 加 `backlog/tasks/*.md`，见 `tasks/document.rs`）。工作树里同样有一份 `backlog/`。若 worker 直接改卡片，改的是树内副本，看板读主库，状态就丢了。所以本需求附一条硬约束：

> R-WT-7 卡片以主工作区那一份为准。worker 只能改树内副本（结论、验收勾选、`status`），运行结束时由 phi 把正文与 `status` 并回主工作区；分支、工作树、归属、排期等字段一律以主工作区为准，worker 改不动。这样既不让 worker 直接把状态写丢，也不必为它新造一套回报协议。

**非目标。** 不做多仓库联合工作树；不做跨机器的远程工作树；不自动合并或推送分支。

**验收。** 同时派两张会改同一个文件的卡，两边互不干扰、各自测试通过；两者的 diff 分别可见；取消其中一张后它的工作树被清掉而另一张不受影响；关掉并重启 phi 后，正在运行的卡的工作树仍能被重新接管或明确标记为孤儿。

### R-RV 审阅队列（P0）

**要解决的问题。** 「等你看」已经是一个入口，但点进去只能看会话日志。真正的判断对象是改动本身，而改动目前只能在会话阅读器里按工具调用逐个查看（`components/sessions/reader/SessionDiff.tsx`），跨运行、跨文件的整体视图没有。人想知道「这次到底改了什么、测试跑没跑」，得自己拼。

Orca 的思路是把审阅做成队列而不是视图：每次运行一份 diff，行上可以留批注，批注直接变回给智能体的一段反馈。

**需求。**

- R-RV-1 一次运行的改动聚合成一屏：改了哪些文件、每个文件多少增删、首次改动到结束的完整 diff。
- R-RV-2 与运行结论同屏呈现：这张卡的验收标准逐条对照、测试命令与结果、耗时、退出码。没跑测试就明确显示「未运行」。
- R-RV-3 支持在具体行上留批注；批注可编辑、可删。
- R-RV-4 批注可一键发回给该运行的智能体：生成一条带文件与行号位置的反馈消息，回到原会话或新开一张返工卡（两者都要，由人选）。
- R-RV-5 队列视图里可以连续处理多张卡（收下 / 退回 / 挂起），不必来回切页；处理完的卡不再占用队列。
- R-RV-6 diff 计算以基线提交为参照，不依赖工作区当前状态，避免人一边看一边被别的改动污染。

**非目标。** 不做代码评论回复树、不做行内讨论线程；不替代 PR 上的正式评审。

**验收。** 一次运行结束后能在队列里看到完整 diff 与验收对照；在某行留批注并退回，智能体收到的消息里带该文件与该行附近上下文；退回后工作树复用、智能体能改到那一处。

**已实现（R-RV 第一刀：diff 本身）。**

- R-RV-1（已完成）聚合视图落在卡片详情「改动」区：文件清单（路径 + 各文件增删行数）、合计 `+N −M`、展开看完整 unified diff。渲染复用 `SessionDiff`，两处不各写一套。未 `git add` 的新文件 `git diff` 看不到，后端单独识别并以「新文件」标出。
- R-RV-6（已完成）diff 以**基线提交**为参照：开工作树时把当时仓库 HEAD 记进卡片 `phi_base`，之后一直用它；返工复用同一棵树时也沿用第一次的基线，换着用当前 HEAD 会让前一次尝试的改动凭空消失。
- 卡片目录（`backlog/`）的改动是机器写的，永远排除在 diff 之外，不混进产出。
- 没有工作树、没有基线、树已被清理、树里没改动，各有各的说法，不摆一个空 diff 浑过去。
- R-RV-2 已有运行侧采集：`duration_ms` / `exit_code` / `evidence`（worker 在正文写 `## 验证` 就解析出命令与结果；没写就是「未运行」），与验收逐条对照同屏。
- 后续三刀已落地：R-RV-3 行级批注（可编辑、可删，改过的自动退回「未发」）、R-RV-4 发回（三条路：新会话重排 / 回原会话 / 开返工卡）、R-RV-5 队列（收下 / 退回 / 挂起，处理完即离开队列）。

### R-CT 控制面：让智能体反向驱动 phi（P0）

**要解决的问题。** phi 现在只会「管」智能体：把 MCP 配置写进 Claude、Codex 的配置目录（`src-tauri/src/mcp/*`）。反方向是空的——智能体想把一件事拆给「文档调研员」，只能在提示词里描述，落不了地。这使「派给」实际上仍然是人在点按钮，多智能体协作停在话术层面。

Orca 用命令行加 MCP 服务器解决这件事：agent 能建工作树、起 worker、排定时任务。phi 的看板比它更适合当这个协议，因为卡片本身就带状态、依赖与验收。

**需求。**

- R-CT-1 对外暴露一个本地 MCP 服务器（进程内或独立可执行），可被 Claude Code、Codex 等任意支持 MCP 的智能体挂载。
- R-CT-2 首版工具集限定为：查看看板、读取单卡、建卡、改卡状态、追加卡片评论、起停某张卡的运行、读取运行状态。写操作全部走与界面相同的校验路径，不绕过 `tasks/` 与 `super_agent/` 的既有规则。
- R-CT-3 调用必须带身份：以某张卡、某个运行或某个智能体为调用者，写进卡片历史，人可以在卡片上看到「这步是哪个智能体改的」。
- R-CT-4 拒绝越权：智能体不能删除卡片、不能改验收标准、不能把自己派给自己不负责的卡；这些只能由人来点。
- R-CT-5 提供等价的命令行入口（`phi task`、`phi run` 之类），覆盖同一套只读能力，方便脚本与 CI 使用；写能力是否开放由配置决定，默认关闭。
- R-CT-6 单个智能体在一次运行内的写操作应有频次上限，超限后返回明确错误而不是静默失败。

**非目标。** 不做网络暴露（只监听本机，或走 stdio）；不做多用户与权限体系；不做远程主机编排。

**验收。** 在一个真实会话里让智能体用 MCP 建一张卡并派给自己，看板上出现卡片、状态与来源正确；尝试删除卡片被拒绝且错误可读；命令行能列出看板并读到运行状态。

### R-EV 事件触发（P1）

**要解决的问题。** 现在的触发只有三种时间形态：每 N 分钟、每天某时刻、某个时刻一次（`tasks/schedule.rs` 的 `interval` / `daily` / `once`）。真正的运维需求是「PR 的检查挂了就派个人去修」，时间触发对此无能为力，人还是得盯着。

**需求。**

- R-EV-1 卡片或项目配置里可以声明事件触发源，首版支持三类：PR 检查失败、PR 收到新评审意见、webhook 到达（通用 JSON 入口）。
- R-EV-2 事件到达后按模板建卡或复用已有未完成卡：标题与描述来自模板，卡片带来源链接，便于回查。
- R-EV-3 去重：同一 PR 的同一类事件在窗口期内只触发一次，避免一个 flaky 检查刷出十张卡。
- R-EV-4 触发前置条件可配：仅当仓库、分支、标签匹配时触发；不匹配时只记日志不建卡。
- R-EV-5 事件触发建出来的卡，默认走与人工建卡相同的调度链路，不另开旁路。

**依赖。** 需要 R-CT 的写入口作为落地方式；没有控制面时先从内置的 git/GitHub 轮询做起（读取 PR 与检查状态），成本更高但可行。

**非目标。** 不做 Slack、Linear 等外部 IM 的双向对话；不做事件总线与插件化触发器。

**验收。** 让一个真实 PR 的检查失败，自动建出卡片并写明失败原因与链接；同一检查重复失败三次只产生一张卡；非匹配分支的事件只留日志。

### R-MEM 每个智能体一份长期记忆（P1）

**要解决的问题。** phi 的智能体只有提示词字段（`RouterAgent` 的 name / description / prompt 等），每次派发都是同一段文字，跑一百次也不会积累。项目级教训写在 `LESSONS.md`，但那是给人的、全局的，解决不了「这个智能体在这个项目里踩过什么坑」。

Orca 让每个 bot 带 `SOUL.md` 与 `MEMORY.md` 两份 markdown，人可读可改。phi 的智能体已经是文件化配置，接上这一层很自然。

**需求。**

- R-MEM-1 每个智能体可有 `persona.md`（稳定的做事风格与边界）与 `memory.md`（累积的经验），都是纯 markdown，放在仓库内可版本管理的位置，人可以直接改。
- R-MEM-2 派发时把这两份注入上下文，并标明来源，避免与提示词字段重复堆叠。
- R-MEM-3 运行结束后由判官决定是否值得记一条，写入 `memory.md` 的追加区，带日期与来源卡片，人工可删。
- R-MEM-4 记忆有长度上限，超限按最旧优先归档到 `memory.archive.md`，不允许无限增长把上下文吃满。
- R-MEM-5 记忆里的内容不参与验收判断，只影响做事方式；写错记忆不能导致卡片被误判为完成。

**非目标。** 不做向量检索与自动召回；不做跨项目共享记忆。

**验收。** 同一个智能体连续处理两张同类卡，第二张能引用第一张留下的经验；手工删掉记忆后行为回到初始；记忆达到上限后归档生效、上下文长度不超阈值。

### R-LF 运行不随窗口关闭而中断（P1）

**要解决的问题。** 托管终端把 worker 开在 phi 自己的 PTY 里（`super_agent/worker/terminal.rs` 注释已写明）：关掉窗格就 SIGHUP，应用退出就一起结束，退出码只能靠日志补。所以现在「跑长任务时不能关窗口」，这也解释了为什么远程执行在 Orca 里是刚需而 phi 复制不了。

phi 不必去做远程主机，只要把运行从窗口生命周期里摘出来。

**需求。**

- R-LF-1 配置里可指定 worker 后端：托管终端（现状）或多路复用后端（zellij，已有 `worker/zellij.rs`）。默认可切换，但每种后端的能力差异要在界面上写清。
- R-LF-2 应用退出后运行继续；重新打开 phi 能重新接管这些运行，状态与输出不丢。
- R-LF-3 运行脱离应用后，退出码与结束原因必须能取回，不再依赖日志推断。
- R-LF-4 提供「强制结束」入口，处理卡死或多路复用会话失联的情况，并在结束后清理工作树（见 R-WT-4）。
- R-LF-5 后端不可用（未安装、版本不兼容）时降级到托管终端并提示，不阻止派发。

**非目标。** 不做 SSH 远程主机、不做云虚拟机编排、不做手机端。

**验收。** 派一个跑十几分钟的卡，中途退出应用再打开，运行仍在继续且能接管；后端不可用时派发成功并有降级提示；强制结束后工作树被清理、卡片停在正确状态。

## 3. 落地顺序

1. R-WT 先行。它是另外五项的地基：没有工作树，审阅的对象不清楚，返工没有落脚点，运行的清理也无从谈起。
2. R-RV 紧跟。工作树一到位，审阅队列才有明确的 diff 可看；这两项合起来就是「并行派活敢不敢用」。
3. R-CT 第三。前两项稳定后，把写入口开放给智能体风险最低；先只开只读，再开建卡与派发。
4. R-EV、R-MEM、R-LF 可以并行，彼此不依赖。

## 4. 明确不做的

- 远程 SSH 主机、每个工作树一台云虚拟机：与 phi「本地桌面工作台」的定位冲突，做它等于重做一层远程架构。
- 手机端与推送、Slack/Linear 里的双向对话：phi 的入口是看板，多一套入口会把交互拆散。
- Design Mode、手机模拟器、语音输入、主题插件市场：与当前定位无关。
- 照搬 Orca 的 pod（一次目标拆成 DAG 的多次运行）：phi 的依赖字段已在调度里使用，暂时不需要第二套编排语义。

## 5. 四点已拍板

1. **R-WT 的卡片写回规则**：接受。卡片只写主工作区；worker 在树里写的那份，运行结束时只把正文与 `status` 并回主工作区，其它 frontmatter 字段以主工作区为准。智能体不再直接改 `backlog/` 里的卡片。
2. **工作树的清理策略**：成功的运行保留工作树与分支 **7 天**（到期连同分支一起清掉，`worktreeKeepDays = 7`）；失败 / 超时 / 取消 **删树并删分支**（`worktreeDeleteBranchOnFailure = true`）。两项都在设置里可改。
3. **R-CT 的开放范围**：首版一并开放建卡与派发（不只是只读）。
4. **R-LF 的默认后端**：保持 zellij 为打包态默认后端，改成「配置可切 + 界面写清两种终端的差异」，不改回默认托管终端。

### 已实现（R-WT）

- 每次派发前在 `<仓库>/.worktrees/<任务 id>` 开工作树，分支 `phi/<任务 id>`；`.worktrees/` 未忽略时只往 `.git/info/exclude` 补一行，不碰被跟踪的 `.gitignore`。
- worker 的 cwd 指向工作树；卡片与 `backlog/config.yml` 在派发前拷进树内，否则 worker 读不到卡。
- 卡片 frontmatter 记录 `phi_branch` / `phi_worktree` / `phi_worktree_at`，详情页「运行环境」一块显示分支与路径，可一键在文件管理器中打开。
- 收尾按结果分流：完成保留；「等你看」保留同一棵树供返工；失败 / 超时 / 取消按配置删树删分支。成功保留的树按记录时刻到期清理。
- 开不出工作树（同名目录被占、分支被占、磁盘满）时把卡退回待办列，并以 `worktree-failed:<原因>` 停在「等你看」，不退化成在用户工作区里裸跑。

## 6. 实施状态

逐条对照需求。每条写「落在哪」「怎么验」「哪里与需求有出入」——出入不藏，因为下一轮改的正是这些地方。

### R-WT 每个运行一份 git 工作树

| 需求 | 落在哪 |
|---|---|
| R-WT-1/2/6 | `super_agent/worktree.rs`（`ensure` / `materialize` / `remove`），派发前在 `tick::prepare_worktree` 调用 |
| R-WT-3 | 卡片 frontmatter `phi_branch` / `phi_worktree` / `phi_worktree_at`；界面在 `WorktreeSection` |
| R-WT-4 | `settle` 按结果分流：完成保留、等你看保留、失败/超时/取消 `tick::drop_worktree` 删树删分支；到期由 `sweep_worktrees` 清 |
| R-WT-5 | 收尾只并回正文与 `status`，其余 frontmatter 以主工作区为准（`worktree::sync_back` + `tick::sync_worktree_card`） |
| R-WT-7 | `.worktrees/` 未忽略时只补 `.git/info/exclude` |

### R-RV 审阅队列

| 需求 | 落在哪 |
|---|---|
| R-RV-1 | `super_agent/review.rs::run_diff`（以基线提交为参照，排除 `backlog/`），界面 `RunDiffSection` |
| R-RV-2 | worker 在正文写 `## 验证`，`review::evidence_from_body` 解析成 `RunEvidence`；验收逐条对照 `ReviewAcceptance` |
| R-RV-3 | `ReviewNote`（文件 + 行号 + `new`/`old` 两侧）存 sqlite；点补丁任意一行即可写批注（`SessionDiff` 的 `onLineClick`）；`router_review_note_update` / `_delete` 支持改与删，改过的批注退回「未发」 |
| R-RV-4 | `router_review_send(route)` 三条路：`requeue`（清 session 重排）/ `resume`（保住 session 回原会话，没有可续会话时明确报 `no-session-to-resume`）/ `rework`（开一张带批注与原卡依赖的返工卡，原卡暂停） |
| R-RV-5 | 看板第三个视图「审阅」（`ReviewQueue.tsx`）：左列待审、右列改动 + 验证 + 验收 + 批注；`router_review_resolve(accept/reject/park)` 收下 / 退回 / 挂起，三者都让这张卡离开队列 |
| R-RV-6 | diff 的参照是 `phi_base`，不是工作区当前状态 |

**与需求的出入。** 批注是「点行 + 一句话」，没有做成行内多轮对话线程。「回原会话」只在会话还在时可用：zellij 后端的 worker 活过应用重启，托管终端的不会，后一种情况界面只给「重排」与「开返工卡」。

### R-CT 控制面

| 需求 | 落在哪 |
|---|---|
| R-CT-1/2 | `super_agent/control.rs`：`POST /control`（`{tool,args}`）、`POST /mcp`（JSON-RPC）、`POST /events/webhook` |
| R-CT-3 | 每次调用写 `control_audit`；卡片抽屉「谁改过这张卡」一列（`TaskAuditSection`） |
| R-CT-4 | 只监听 `127.0.0.1`，`x-phi-token` 恒定时间比较；令牌落盘 `control.json`（0600） |
| R-CT-5 | `phi task` / `phi run` / `phi tools` / `phi control` / `phi mcp`（`src-tauri/src/cli.rs`，`phi mcp` 是 stdio 转发，不重写工具语义） |
| R-CT-6 | `controlWriteLimit`：单次运行的写操作上限，超了直接拒 |

**身份与越权。** `x-phi-caller` 决定「这个调用者能碰哪些卡」：`agent:<id>` / `run:<session>` 只能碰指派给自己的卡，越权返回 `not-your-card:<卡号>` 而不是静默成功；`cli`（人自己敲的命令行）不受这条限制。归属可能写成智能体 id 或应用 id，用同一套解析认回来。

### R-EV 事件触发

| 需求 | 落在哪 |
|---|---|
| R-EV-1/2 | `super_agent/event.rs`：`pr-checks` / `pr-review` 轮询（`gh`）+ `webhook`；建卡走 `tasks::repository::create` |
| R-EV-3 | 去重窗口 `dedupeMinutes`（默认 60），`event_log` 记 fingerprint |
| R-EV-4 | `repo`（写成 URL、`.git` 后缀、大小写不同都归一到 `owner/name`；说不清自己属于哪个仓库的事件按不匹配处理）/ `branch`（支持 `feature/*`）/ `labels` / `requireLabels` / `status` 前置条件；不匹配只记 `event_log` 不建卡 |
| R-EV-5 | 已有同一来源的未完成卡时追加一句，不再建第二张（`reuse_open_card`） |
| R-EV-6 | 界面在调度面板「事件触发」一段：每条规则一行（类型 / 落在哪张看板 / 仓库 / 分支 / 必须带的标签 / 落点列 / 派给谁 / 去重窗口）+ 最近 5 条事件日志 |

**落点校验。** 规则没配看板（`root` 为空）或落点列不在看板的列里时，只记一条 `skipped:no-root` / `skipped:unknown-status:<列名>`，不建卡——建一张落在虚空里的卡比不建更难排查。

**webhook 认证。** 两种写法都接受：`x-hub-signature-256: sha256=<hex>`（GitHub 原生格式，对**原始 body** 做 HMAC-SHA256，接真实 GitHub webhook 时只有这一种能用），或手工 curl 用的 `x-phi-webhook: <密钥>`。两者都是常量时间比较，校验不过一律丢弃；`eventWebhookSecret` 为空时拒绝所有外部请求——宁可不接，也不要一个谁都能建卡的入口。

### R-MEM 每个智能体一份长期记忆

| 需求 | 落在哪 |
|---|---|
| R-MEM-1 | `<仓库>/.phi/agents/<id>/persona.md` 与 `memory.md` 纯 markdown，界面可编辑（`AgentMemorySection`） |
| R-MEM-2 | `memory::injection` 生成带出处的片段，`RouterAgent::prompt_with` 拼在角色定义之后、任务指令之前 |
| R-MEM-3 | 成功后取正文 `## 结果`，先问判官「这条值得记吗」（`noul("remember")` 经 `Thresholds::should_act` 收口），过了才追加一条（带日期与卡片 id）；判官不可用时退回确定性门槛（非空、≥ 8 字、与已有记忆不重复）并留痕 |
| R-MEM-4 | 超 `memoryLimitChars` 按最旧归档到 `memory.archive.md` |
| R-MEM-5 | 记忆只进提示词，不参与验收判定：`settle` 的完成判断完全不读记忆 |

**为什么门槛仍然由代码收口。** 判官只回答一个概率，转成布尔的是 `Thresholds::should_act`，与派发决策走同一条路；判官缺席时按确定性规则记并打日志，所以「记不记」不会因为一次上游抖动而静默变成「不记」。

### R-LF 运行不随窗口关闭而中断

| 需求 | 落在哪 |
|---|---|
| R-LF-1 | `workerBackend`：`auto`（zellij 优先）/ `zellij` / `terminal`；界面写明差异：托管终端随 phi 的窗口与进程一起结束，zellij 的 worker 活在 phi 之外、重启能重新接管，退出码两种都记、拿不到写「未知」不补 0 |
| R-LF-2 | zellij 后端的 worker 活在 phi 之外；重启后 `tick` 用 `probe` 按会话重新接管 |
| R-LF-3 | 运行记录 `backend` / `startedAt` / `endedAt` / `exitCode`，拿不到就是 null，不补 0 |
| R-LF-4 | `router_force_end_task`：连不上 worker 也收尾，并按规则清工作树 |
| R-LF-5 | 后端不可用降级到另一个，并在卡片上写清「本该用哪个、实际用了哪个」 |

### 验证

```bash
cd src-tauri && cargo test super_agent     # 后端：控制面 / 事件 / 记忆 / 运行生命周期
node_modules/.bin/tsc --noEmit             # 前端类型
node_modules/.bin/vitest run               # 前端行为
```

审阅、事件、审阅反馈与工作树隔离这些用户路径有专门的用例，不只靠计数：`only_the_judge_decides_whether_a_lesson_is_recorded`（判官说值得 / 不值得两条路）、`accepting_a_run_marks_the_card_done_and_leaves_the_queue`、`rejecting_a_run_without_notes_still_records_it_and_requeues`、`parking_a_run_pauses_it_and_empties_the_queue`、`editing_a_note_makes_it_unsent_again`、`review_feedback_can_requeue_resume_or_open_a_rework_card`（三条回传路径 + 无会话可续时报错）、`an_event_creates_one_card_and_a_repeat_is_deduped`（同一检查失败三次仍只有一张卡、非匹配分支只留日志）、`an_unknown_status_is_skipped_instead_of_creating_an_orphan`、`a_trigger_without_a_root_creates_nothing`、`repo_gates_the_trigger_and_normalizes_urls`、`sending_feedback_includes_the_lines_around_the_note`（批注带该行附近代码）、`cleaning_one_worktree_leaves_the_other_run_alone`（清一张不影响另一张）、`the_next_run_sees_what_the_previous_one_learned`（persona 与 memory 真的进了提示词）、`agents_cannot_delete_cards_or_rewrite_acceptance` 与 `a_calling_agent_cannot_touch_someone_elses_card`（越权与禁区被拒）、`feedback_lines_carry_the_lines_around_the_note`。

已知的、与本需求无关的测试环境问题：`services::model_pricing::tests::reloads_manual_file_edits_and_deletion_tombstones` 在全量并行跑时偶发失败（多个模块的测试都会改进程级 `PHI_TEST_HOME`，互相串台）。单独跑该模块、或在本次改动前的干净树上跑全量，同样会失败，属于既有问题。
