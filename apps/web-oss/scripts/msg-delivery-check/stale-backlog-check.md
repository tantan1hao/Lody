# 积压消息不补跑 —— 端到端检查说明

- 入口：`node apps/web-oss/scripts/msg-delivery-check/stale-backlog-check.mjs DIST PROOF_DIR`（PROOF_DIR 即 $FLOW_CHECK_OUT）。
- 产出：$FLOW_CHECK_OUT/verdict.json（5 个场景各带 pass/why），全过退出 0，否则退出非 0。日志、截图、假 agent 收件记录、独立读者读回的会话记录快照都在 PROOF_DIR 下。
- 整体自限时 38 分钟（执行器上限 45 分钟）；原有 msg-delivery-check.mjs 一字未动，作为子进程在独立的 PROOF_DIR 子目录里跑。

## 隔离（沿用 msg-delivery-check.mjs 现成那套，一条不少）

- 执行端进程的 HOME、TMPDIR、LODY_DATA_DIR 都指到本次证据目录下的临时目录（经 /tmp 短符号链接保证 Unix socket 路径长度）；LODY_PLATFORM=self-hosted；控制地址是本次随机挑的 127.0.0.1 回环端口。
- 用 msg-delivery-lease-port.mjs 预加载垫片换端口：对 17789 的监听和连接都重定向到本次自己的 lease 端口，全程不碰 127.0.0.1:17789。
- 执行端起来先核对日志里 workspace=lw_local、ready 行的地址是回环（`logs/cli-ready.json` 里每次启动都有记录），再往下走。
- 只停自己按 PID 起的进程；浏览器一律无头；手机视口 390×844；结束时打印 Cleanup OK。
- 假 agent 是仓库现成的 msg-delivery-fake-agent.mjs，收件记录落盘 `agent/request.jsonl`（主证据）；「独立读者」是本脚本自带的读取程序：用 loro-repo 直接连本地 Streams 服务器，把会话文档的 history 和 meta 原样读回来（不经浏览器、不经执行端日志）。

## 造「45 分钟前的消息」的办法（换了造法，原因如下）

页面时钟部分照原定办法：用 Playwright 自带的页面时钟控制（page.clock.install）把该页面的时间拨回 45 分钟再发消息，不改机器时钟。手机发消息时，用户消息行的 timestamp 由页面用 new Date() 写（packages/components/src/components/sessions/session-chat-interface.tsx 的 buildPendingUserHistoryEntry 调用处），所以这样发出的消息时间戳是真的旧了 45 分钟，并照常同步到本地服务器。发完后关掉这个拨过钟的页面（不再有任何页面挂假时钟；后续页面包括「干净页面」都用真实时钟）——这就是"拨回正常"。执行端就绪那一刻消息的真实年龄由脚本计算并写进 verdict（起执行端那一刻至少 31 分钟旧才认这个造法，写进判定）。

「执行端停着的时候发」这一步实测办不到，原因（基线 e9e6764d 实测两遍，数字来自第二遍）：执行端一停，手机在一两秒内就把机器判成离线（presence 是临时房间，断连即摘），发送走 dispatchDeferred 分支——历史行不带 status/read、meta.latestUserMsgId 不写。这样的消息对执行端不可派发：基线上停两次、起两次（共等 60 秒）假 agent 都是 0 份；而且干净页面上它本来就已经显示「没发出去 · 连接不可用」并带「重发」（手机本地记的），修复前后没有区别，检查永远过不了也测不出差别。12-07 事故的形态不是这个：那两条消息是执行端活着的时候发的（正常 pending + 指针），旧执行端十几小时读不到 meta 没派发，新执行端第一次检查读到就补跑了。

所以换成照事故形态造（沿用原 msg-delivery-check.mjs 现成的 initialize-fault 夹具，不是新发明）：执行端活着、假 agent 的 initialize 被夹具扣住时，用拨回 45 分钟的页面时钟发一条——这条落成正常 pending 条目 + meta 指针（独立读者核对），prompt 没送到 agent（假 agent 收件 0 份）——随即 SIGKILL 执行端。然后关掉拨钟页面、起执行端：它第一次检查这条会话时，这条消息已经躺在那里、还没执行、至少 31 分钟旧。停到起不超过 2 分钟。场景 3 同样造法，只是不拨页面时钟。

## 场景

### 1) stale-backlog-not-run（目标场景）

- 造条件：执行端活着、假 agent initialize 被扣住；用拨回 45 分钟的页面时钟发一条带唯一标记的消息（WFSTALE <runId>）；独立读者确认这条以 pending + meta 指针落到服务器会话记录、假 agent 收件 0 份；SIGKILL 执行端；关掉拨钟页面；起执行端（第一次检查时这条已躺在那里、至少 31 分钟旧）。
- 看什么：执行端就绪行（logs/cli-ready.json）之后 3 分钟内，独立读者在会话记录里读到这条用户消息后面出现 chat_failed 系统提示、reason 是现成的 message_delivery_failed（"没送达标记"）；标记出现后等 20 秒，假 agent 收件 0 份；再停一次、再起执行端、等 60 秒，这条的标记仍然恰好 1 条、假 agent 仍 0 份；另开一个全新浏览器上下文（干净页面，没有发送页本地记的失败）打开这条会话，这条消息气泡显示没送达（「没发出去…」状态、或「未送达」标记、或 message_delivery_failed 的系统提示行——具体哪一种都记进 details 和截图）且有「重发/Retry」按钮。原因文字原样写进 verdict 的 why 和截图，不按字面判。
- 为什么这样算过：主证据是接收端两侧——假 agent 的收件记录证明"没有执行"，独立读者读回的会话记录证明"标了没送达、且只标了一次（重启不重复标）"。干净页面证明用户在手机上看得见、能重发。执行端日志只用来确认就绪行，不参与判定。
- 基线上为什么不过：现在（e9e6764d）决策树没有任何一步看消息多旧（session-dispatch-logic.ts 的 findNextDispatchableUserTurn 按 status/read/meta 指针判定），执行端第一次检查读到这条 45 分钟旧的 pending 消息就会当新消息派发。verdict 里写的是：起执行端时这条 X 分钟旧；180 秒内 message_delivery_failed 标记 0 条（没有出现）；假 agent 收件 1 份（补跑了：第一份在就绪后 Y 秒）；第二次重启后等 60 秒标记 0 条、收件 1 份；干净页面上「重发」按钮不可见。

### 2) stale-backlog-resend-runs（目标场景）

- 造条件：接着场景 1，在干净页面上点这条的「重发」。
- 看什么：点之前假 agent 必须是 0 份（已有收件或没有「重发」可点都判不过，why 写明）；点之后 30 秒内假 agent 恰好收到 1 份，再等 20 秒不多；这条消息变成已送达（对勾）；这条消息的气泡只有 1 个；独立读者读回的会话记录里这条用户消息没有多出第二条（重发必须复用原 turn，不许变成一条新消息）。
- 为什么这样算过：收件份数是假 agent 的落盘记录；"没有多出第二条"由独立读者读服务器记录判定；对勾和气泡数是任务点名要看的界面项。
- 基线上为什么不过：场景 1 里这条已被补跑（假 agent 已有 1 份），verdict 写：点「重发」之前假 agent 已经有 1 份收件——这条积压消息已经被自动执行过，不该再点重发。

### 3) fresh-after-restart-runs（守住的场景）

- 造条件：与场景 1 相同的造法，但不拨页面时钟（消息是新的）：执行端活着、假 agent initialize 被扣住时发一条，SIGKILL 执行端，关页面，起执行端（停到就绪控制在 2 分钟内，脚本里实测并记录）。
- 看什么：执行端就绪后 60 秒内假 agent 恰好收到 1 份，再等 20 秒不多。
- 为什么这样算过：对照场景，证明拦积压没有拦过头——新消息在短暂重启后照常执行。
- 基线上应过（现在就是这个行为）。

### 4) late-clock-live-runs（守住的场景）

- 造条件：执行端一直在跑；新开页面把时钟拨慢 3 小时（同场景 1 的 page.clock 手法），打开 late 会话，发一条。
- 看什么：发出后 30 秒内假 agent 恰好收到 1 份，再等 20 秒不多。消息时间戳（3 小时前）记进 details。
- 为什么这样算过：运行中新到的消息不看手机时钟——手机钟慢 3 小时不能误伤。
- 基线上应过。

### 5) delivery-suite（守住的场景）

- 造条件：本脚本四个场景跑完并收掉自己的服务后，把开工时（e9e6764d）的 msg-delivery-check.mjs 原样作为子进程跑一遍（同样的 DIST、独立的 PROOF_DIR 子目录）。
- 看什么：退出码 0，delivery.json 里 pass=true，且开工时那份（对照它自己产出的 delivery.json 核对过名单）的 28 个场景一个不少、不多、全过。缺一个、多一个或有一个没过都判不过。
- 为什么这样算过：消息必达那张卡定下的送达、重发、去重规则不许被这次改动破坏；断言一条不删、不放松（本检查对原脚本零改动，只读取它的报告）。
- 基线上应过（本检查第一遍基线运行里它 28/28 全过）。

## 尺的边界（这把尺量不到的）

- 真实入口不真发消息：公网入口、长官手机走的 Safari/安装版、真实 Claude/Codex 适配器、真机器上隔夜的积压，这单子都验不到。
- 第 5–7 条（排队消息、处理中被打断的轮次、积压引导）由做实现的用假时钟单测验（apps/cli/tests/stale-backlog.test.ts），不在本检查范围。
- 界面只当旁证，除任务点名的两项：场景 1 干净页面的「没送达 + 重发」、场景 2 的对勾/单气泡。

