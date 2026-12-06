# 后台任务面板：真实会话里的 16 类条目

来源：一条真实的长会话（Claude，跑了两天，中间重启过两次）在 Lody 里的历史条目。结构、字段、Claude 自己的固定句式都是真的；标题、命令、输出、说明换成了「示例…」；路径里的项目目录名换成了 `-Users-user-proj`。

每类一个文件 `<类别>.json`：一小段历史条目（数组），可以直接喂给 `collectBackgroundTasks`。`want.json` 是修好以后面板该给出的结果。

## 线上现在错成什么样

同一条会话，面板写 Running 13 / Failed 100。逐行核对真相：

- Failed 100 行里，真失败的后台任务只有 16 行。59 行是前台命令非 0 退出（根本不是后台任务），23 行是被停掉或到时限，1 行是 Monitor 到期，1 行是会话重启时没跑完的子代理（名字还丢了，显示成 Claude task）。
- Running 13 行，没有一行在跑。6 行是续跑过的子代理多出来的一行；7 行是发起以后再没有记录的命令。
- 真后台命令 132 行里，73 行的输出路径没取到（告知句是「…was moved to the background (ID: <号>). Output is being written to: <路径>」这种写在句子中间的），所以点开看不到输出。

## 条目里有什么

写这条会话的机器一侧是旧版，条目里只有这些：

- `subagent_task`（任务的生命周期条目）：taskId、status（completed / failed / in_progress）、actor、toolUseId、description、summary、taskKind、isBackgrounded、error、usage。**taskKind 全是 background、isBackgrounded 全是 true，前台命令也是，这两个字段分不了前后台。** 没有 rawStatus、outputFile、任务自己的起止时间。
- `tool_call`：toolCallId、toolName、title、kind、status、content（terminal_command、文本块、terminal_output{output, stream, truncated}）。没有 rawInput、rawOutput。
- 发布分支的机器一侧已经会多写 rawStatus、outputFile，tool_call 里多写 rawOutput{backgroundTaskId, outputFile, agentId, description}。新数据有这些字段时先用它们；没有时才退到下面的判法。

## 旧数据靠什么判（每类都在真实条目上核对过）

「关联调用」= toolCallId 等于生命周期条目 toolUseId 的那条 tool_call。「转后台告知」= 关联调用的结果块里有 `Command running in background with ID: <号>` 或 `…was moved to the background (ID: <号>)`，号等于 taskId。

| 类别 | 判法 |
| --- | --- |
| 前台命令（3 类 fg-*） | 关联调用有结果、但没有转后台告知 → 不是后台任务，不列 |
| bg-failed-exit | summary 是 `Background command "…" failed with exit code N` |
| bg-auto-timeout-failed | 状态同上；输出路径在告知句中间 |
| bg-killed-time-limit | summary 是 `…was stopped after reaching its background time limit` |
| bg-stopped-by-taskstop | 真后台 + failed + summary 等于 description（没有失败原因）；多数还能找到 TaskStop 调用结果里带这个任务号 |
| agent-stopped-by-claude | failed、没有 error、summary 等于 description；TaskStop 结果里 task_id 是它 |
| agent-resumed-completed、agent-restart-resumed-failed | 发起调用结果里的 agentId（面板已解析成 nativeTaskId）等于生命周期条目的 taskId → 是同一个任务，并成一行，状态取生命周期条目的。原因：续跑时生命周期条目的 toolUseId 被 SendMessage 的调用号盖掉了 |
| agent-restart-stopped-unnamed | summary 是 `Background agent "<说明>" didn't finish before the previous session ended`；名字从引号里取 |
| monitor-expired | toolName 是 Monitor，结果块是 `Monitor started (task <号>, …`。脚本失败的 summary 会是 `Monitor "…" script failed (exit N)`；被停的能找到 TaskStop。都不是 → 已结束 |
| sub-bg-taskstop-stale-running、sub-fg-completed-stale-running | 调用停在 pending、没有结果块，而它所在的那一轮早已 finished。一轮结束前每个调用都该有结果，所以这是断掉的记录，不是在跑 |
| bg-orphaned-no-record、sub-bg-completed-stale-running | **界面一侧判不了**：in_progress、有正常的转后台告知，之后再没有记录。和一个真在跑的后台命令长得一样。要机器一侧在重启或重连后补记，另一张卡做 |

注意：同一个任务的条目是按「新的盖旧的」合并的，所以 toolUseId 会被后来的事件盖掉，旧的 error 在后来成功后也不会清（有一个 completed 的子代理还带着旧 error）。状态以 status 为准，不要因为有 error 就判失败。

面板每一行的时间现在取的是这一行所在那一轮的开始时间，不是任务自己的时间（条目里没有）。所以「已运行 16 小时」这种时长是算不准的。
