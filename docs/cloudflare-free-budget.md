# Cloudflare Free 额度与工程预算

## 文档用途

本项目按 Cloudflare Free 方案设计。本文件记录当前官方额度、项目自己的安全预算和修改时的审查规则，避免功能正确但因请求或存储放大而无法运行。

官方额度会变化。以下数字核对于 **2026-08-11**；修改计量链路或引用具体额度前，应重新查询文末官方链接。额度通常由账号共享，不能假设每个房间、DO 或数据库各有一份。

## 当前官方 Free 额度

| 组件 | Free 额度 | 计量提醒 |
| --- | ---: | --- |
| Workers | 100,000 动态请求/天 | 每次调用最多 10ms CPU；静态资源不进入 Worker 时不计动态请求 |
| Durable Objects 请求 | 100,000/天 | 包含连接、RPC、Alarm；入站 WebSocket 消息按 20:1 计入 request billing，出站消息和协议 ping 不收费 |
| Durable Objects Duration | 13,000 GB-s/天 | Hibernation 可停止空闲 WebSocket DO 的 duration 计量 |
| DO SQLite 行读取 | 5,000,000 行/天 | 扫描行按实际读取计量 |
| DO SQLite 行写入 | 100,000 行/天 | INSERT/UPDATE/DELETE 及索引维护都可能计入 |
| DO SQLite 存储 | 5GB 总量 | 不按天重置 |
| D1 行读取 | 5,000,000 行/天 | 全表扫描和重复补拉会放大读取 |
| D1 行写入 | 100,000 行/天 | 表行和索引行均可能计入；SQL 语句数不等于 rows written |
| D1 存储 | 5GB 总量 | 不按天重置 |
| R2 Standard | 10GB-month/月 | 另含 100 万 Class A、1,000 万 Class B 操作/月；公网出口免费 |
| Cloudflare Images | 5,000 个唯一转换/月 | 同一原图的不同转换会分别占用唯一转换额度 |
| Pages | 500 次构建/月 | Free 同时 1 个构建，单次最长 20 分钟 |

R2、Images、Pages 是月额度，不应强行换算成“每日重置”。Pages Functions 和 `/api/*` 仍按 Workers 请求计量。

**DO 计量口径提醒：** 官方 pricing 文档明确说明，入站 WebSocket 消息按 20:1 计入 Durable Objects request billing；例如 100 万条消息按 5 万次 DO 请求计算。该折算不改变 Analytics 中的原始 invocation，因此日报必须同时保留原始量和计费当量，但 Free 100,000/天请求包含量应使用计费当量判断。若超额邮件、Dashboard Usage 与 GraphQL 计费估算不一致，不得仅凭原始 invocation 断定 DO 越额，应取得账户最终计量或向 Cloudflare Support 核实。

## 当前极端单局基线

基线场景为同房间共 50 人（1 名房主/出题人 + 49 名答题玩家）、30 题、约 3,030 个 mutation。数字来自 `test:authority-vnext`、`test:authority-budget` 和本地 workerd 压力测试，不是 Cloudflare SLA。

| 指标 | 当前结果或目标 |
| --- | ---: |
| 游戏进行中 D1 写入 | 0 |
| DO SQLite changed rows | 实测约 242；目标 150～300 |
| D1 最终投影 | 4 条聚合语句；计费行预估约 5～40，硬上限 500 行 |
| checkpoint | 实测约 211 次，其中 rolling action-count 约 120 次 |
| 最大 active game | 约 324KB |
| 最大单 Attachment | 实测约 336B，硬预算 12,288B |
| 50 人 Attachment 总恢复体积 | 实测约 7KB，工程目标不超过约 100KB |
| 入站 mutation 的 DO 请求折算 | 约 `3030 / 20 = 152` 个请求，另加连接、RPC 和 Alarm |

WebSocket 建连会同时经过 Worker 和 Room DO；重连会重复产生连接请求。出站广播虽然不计 DO 请求，但仍消耗 CPU、duration 和网络处理，不能无限扩大 payload 或广播次数。

## Room runtime generation 4 与单行房间状态硬切

维护硬切后，`rooms.runtime_generation` 只有新建房间显式写入 `4`；历史 generation 3/NULL 房间在 Worker 入口返回 `ROOM_VERSION_EXPIRED`。旧 DO 若已有连接或 Alarm，会在任何恢复/业务处理前删除 Alarm、发送既有 `room_expired` 协议并关闭 socket；不会继续投影旧状态或形成 Alarm 重试环。

Generation 4 不再为新房间写 `players` 表。玩家名单以版本化、最多 50 人且最多 64KiB 的 JSON 存入现有 `rooms` 行；房主、生命周期和大厅设置继续使用同一行的标量列。创建房间只插入一行 `rooms`；加入、退出、踢人、身份和手动分队以 revision CAS 更新同一行；完全相同的重连、设置或选队直接返回，不产生 D1 UPDATE。游戏结束时，房间生命周期和完整 roster 也合并为一次 `rooms` UPDATE，不再执行 normalized player DELETE/UPSERT 或差异读取。

依据 2026-07-30 的完整生产窗口，player UPSERT 548 行、最终 roster UPSERT 391 行、player 删除/差异 30 行，合计 969 rowsWritten；房间设置/最终投影另有 325 行，二者共 1,294 行，占当日 3,795 行的 34.1%。最终 roster 差异读取另消耗 4,512 rowsRead。Generation 4 的部署后验收目标为：player 派生写入降至 150～220 行，4,512 行最终差异读取接近归零；和题集 manifest 同时代回同等业务量后，D1 日写入目标约 1,330～1,600 行。该范围来自已有生产归因与本地路径计数，索引 rowsWritten 仍必须以上线后的 Analytics 完整窗口复核。

新 `ROOM_OBJECTS_V3` namespace 的首次初始化只创建 `room_runtime_schema`、`room_runtime_meta` 和三张 `authority_vnext_*` 表。应用数据只新增 schema version 与 runtime meta 两行；SQLite catalog 的实际计费行数依赖平台实现，必须在生产部署后用 Analytics 复核，不能把本地 SQL 语句数当成 rows written。结构预算和回归测试要求为：五张表、零张 legacy 表、重复初始化零新增应用行。

`runtime_generation` 不建索引，因此房间创建不会增加额外索引写入。每次 WebSocket 握手会通过房间主键读取一次 generation；按 50 人 × 10 个房间估算为 500 行 D1 读取，占 5,000,000 日额度的 0.01%。HTTP 路由必须复用同一次房间定位结果，禁止为了 generation 重复查询。

## 每天 60 局容量推演

每天 10 个房间、每房间 6 局，共 60 局。只按当前极端单局基线估算：

| 指标 | 60 局估算 | Free 日额度占比 |
| --- | ---: | ---: |
| DO SQLite changed rows | 14,520 | 14.52% |
| D1 最终投影，典型 | 300～2,400 | 0.30%～2.40% |
| D1 最终投影，全部触及硬上限 | 30,000 | 30% |
| mutation 的 DO 请求折算 | 约 9,090 | 9.09%，未含连接、RPC、Alarm 和重连 |

该表不是承诺容量。生产还会有创建/加入房间、恢复、题库查询、后台清理、异常重试和其他项目共享用量，因此不能把 100% 额度当作可用预算。正常设计应保留至少 50% 的账号级余量，异常路径还必须有熔断。

## 房间实时聊天预算（2026-08-10）

聊天复用每名成员已有的 Room DO WebSocket。每条聊天只有发送者产生 1 条入站 WebSocket 消息，并在同一次 DO 事件内广播一次有界 payload；房间频道向同 topic 的全部连接广播，团队对抗游戏中的队内频道向发送者当前队伍、出题人和观战者广播，不会因为房间有 50 人而产生 50 条入站请求。按 Free 方案入站 WebSocket 消息 20:1 折算 DO 请求，出站消息不计 DO 请求；50 人房间的一条消息最多仍产生 50 次网络投递并消耗少量 CPU/Duration，队内消息会排除对方队员，实际投递通常少于该上限。单条正文限制 200 个 Unicode 字符、1,024 bytes，完整入站 envelope 限制 2,048 bytes；房间和队内频道共用每 socket 5 秒最多 3 条的限制，避免切换频道放大突发。

服务端不保存历史，不创建聊天表，不写 D1 或 DO SQLite，不设置 Alarm，不 checkpoint，也不进入游戏 mutation 队列。浏览器只在当前标签页的 `sessionStorage` 保存最近 100 条，因此刷新不产生补拉请求，断线重连也不补发旧消息。聊天不会改变 `scripts/authority-write-budget.mjs` 的 DO/D1 行写入模型。

按 50 人、每天 60 局估算：

| 每人每局聊天量 | 每局入站消息 | 每日入站消息 | DO 请求折算 | D1 / DO SQLite 写入 |
| ---: | ---: | ---: | ---: | ---: |
| 5 条 | 250 | 15,000 | 约 750（0.75%） | 0 |
| 20 条 | 1,000 | 60,000 | 约 3,000（3%） | 0 |
| 每题 1 条（30 条） | 1,500 | 90,000 | 约 4,500（4.5%） | 0 |

上表未重复计算既有 WebSocket 建连；聊天不会新增独立连接。按全部消息都发送到房间频道的最坏情况，最重一行仍意味着每天最多约 450 万次出站客户端投递（90,000×50，实际会随在线人数和队内消息占比下降）。它不占 DO 请求额度；队内路由只同步读取 Room DO 已有权威状态并过滤连接，不查询 D1/DO SQLite、不构建 snapshot。若生产 CPU/Duration 或网络指标明显上升，应先收紧单 socket 速率或消息长度，而不是增加存储、轮询或历史补拉。

## 答对玩家查看实时回答预算（2026-08-10）

个人模式继续使用每次提交和判定已有的 Room DO WebSocket mutation。公开积分、行动进度和判定增量仍向全房发送且不包含答案正文；完整答案复用已有观战定向增量，接收者扩展为观战者与本题已经答对的玩家。答对瞬间的已有答案按有界 delta 分块，并与该玩家已有的私有判定消息合并，不新增 HTTP/RPC、客户端 snapshot 补拉、Alarm、checkpoint、D1 或 DO SQLite 读写。改判错误和切题只根据当前权威 `questionResults` 收回接收资格，不产生清理写入。

50人极端房间有1名出题人和49名答题玩家。如果每题49人最终都答对且都需要取得49份短答案正文，理论上限为每题2,401份、30题72,030份答案正文客户端副本；每天60局为4,321,800份。它们是现有连接上的出站投递，不折算为新的 DO 入站请求，但会消耗序列化、CPU/Duration和网络处理。实现必须对同一实时答案只序列化一次并复用接收者集合，backfill 单个 delta 最多携带2条答案，禁止逐玩家查询、构建完整 snapshot 或触发补拉。`test:authority-vnext` 继续断言50人×30题下单个 delta 小于1KiB，并把 backfill 字节计入报告；本功能不改变 DO/D1 写入模型，因此 `scripts/authority-write-budget.mjs` 无需调整。

## 观战内容权限预算（2026-08-11）

两个观战开关复用既有房间设置 mutation、Room DO WebSocket 和 snapshot inflight/cache，不新增 HTTP/RPC、D1 热路径读取、Alarm、checkpoint 或逐连接 snapshot 查询。受限观战快照从同一权威结果发送前投影；公开状态最多序列化一份普通 payload 和一份观战裁剪 payload。关闭查看回答会减少答题期间的正文投递；进入复盘时复用现有 `question_label_updated` 和最多2条答案的 `answer_text_backfill`，一次构建后发送给观战接收者集合。D1 与 DO 各增加两个有界布尔列，仅随既有房间设置行更新，不改变单局写入模型，`scripts/authority-write-budget.mjs` 无需调整。

## 玩家与观战独立容量预算（2026-08-11）

房间由原来的总成员最多 50 改为玩家最多 50、观战最多 50，默认 50/50。容量设置复用既有房间设置 RPC、同一 D1 房间行更新和 `room_updated` 广播；公开目录复用既有 D1 投影、游戏中 Room DO presence 与 60 秒缓存，不新增 HTTP/RPC、SQL 语句、Alarm、checkpoint 或客户端轮询。D1 的历史 `member_count` 投影改为玩家人数，`spectator_count` 继续保存观战人数；两列仍各自不超过 50，因此不需要重建 `rooms` 表或增加 changed row。

按项目基准 50 人 × 30 题计算，玩家 mutation、答案、判定和持久化上限不变。极端 50 玩家 + 50 观战时，全房小 delta 的接收连接数相对原 50 人房间最多翻倍；包含完整成员名单的房间快照同时可能扩大约 2 倍，因此一次全名单广播的网络字节上界约为原模型的 4 倍。该变化不增加 Cloudflare 普通 Workers HTTP 请求或 D1/DO SQLite 行读写，但会增加 Room DO 的序列化、内存和 WebSocket 出站压力；容量回归必须覆盖 50+50 同时加入、重连、聊天、复盘和结算，并继续禁止用全员 snapshot 补拉代替 delta 广播。`scripts/authority-write-budget.mjs` 的写入模型不变，无需调整。

## Question Set Manifest V2 预算（2026-07-31）

本轮预算以 [`cloudflare-usage-history/2026-07-30.md`](cloudflare-usage-history/2026-07-30.md) 的完整生产窗口为依据，不把 SQL 语句数当作计费行数。该窗口 D1 共写入 3,795 行，其中题目创建 796 行、题集创建 146 行、结算逐题标签投影 810 行，三项合计 1,752 行，占 46.2%；孤儿私有题集候选查询读取 65,062 行，占当日 D1 读取 64.9%。

新题集改为 `question_sets` 单行、最多 30 题的版本化 JSON manifest；旧题集继续读取 `questions`，不回填。新私有题集的预部署估算为约 4 rowsWritten（数据行、主键、创建者索引、私有清理 partial index），实际仍须以上线后的 D1 Analytics 为准。结算无标签变化时写 0 行；有一题或多题首次补标签时，以 revision CAS 合并为最多 1 次 manifest 行更新。旧题集也只更新真实 dirty 且原标签为空的题目。

| 场景 | 旧模型 | Manifest V2 | 估算减少 |
| --- | ---: | ---: | ---: |
| 新建 30 题题集 | `146/16 + 30 × 796/204 ≈ 126.2` 行 | 约 4 行 | 约 122.2 行（96.8%） |
| 30 题结算标签投影，无新标签 | 最多 30 行 | 0 行 | 30 行 |
| 30 题结算标签投影，存在新标签 | 最多 30 行 | 最多 1 行 CAS | 最多 29 行 |
| 每天 60 局且每局新建 30 题题集 | 约 9,372 行（创建 + 标签） | 最多约 300 行 | 约 9,072 行 |

将新模型代回 2026-07-30 的相同业务量，理论 D1 日写入约从 3,795 降至 2,120 左右；考虑题集数量口径、索引计费和失败重试的不确定性，工程验收区间设为约 2,150～2,350。D1 日读取目标为约 35,000～45,000 行，主要来自私有题集候选 partial index 与房间引用索引消除 65,062 行级扫描；这部分只能在候选规模相近的部署后完整窗口确认。

`0017_question_set_manifest.sql` 会把六个社区目录索引重建为仅覆盖公开题集的 partial index，并新增私有清理与房间引用索引。远程 migration 前必须只读统计公开/私有题集和房间数量，避开日额度紧张窗口；索引重建属于一次性写入，不得混入稳定业务日预算。回滚版本若不理解 manifest-only 行将无法读取新题集，因此部署顺序必须先让 reader/cleanup/projection 全部兼容，再让新写入路径生效。

## 社区题库评分人数排序预算（2026-08-23）

“评分人数最多”复用社区题库已有的单次 RPC 和 D1 分页查询，不增加 HTTP 请求、并行 count 查询、客户端轮询或 Room DO 调用。无搜索词时，公开题库查询使用以 `rating_count` 开头的 partial index；按出题方式筛选时使用以 `creation_method,rating_count` 开头的 partial index。搜索仍沿用已有 `INSTR` 过滤，其读取规模不因本排序新增请求而扩大。

`0026_community_rating_count_sort.sql` 新增两个 partial index，只覆盖公开题库。migration 部署时会为现有公开题库一次性建立索引，必须避开 D1 日写入额度紧张窗口，并在部署前只读统计公开题库数量。运行时每次评分都会更新公开题集的 `rating_avg`/`rating_count`，因此会额外触及两个索引；按每局最多50名玩家各提交一次评分、每天60局估算，最多3,000次评分提交，对应最多6,000条新增索引维护路径。这里的“维护路径”不是 Cloudflare 计费行数，索引键删除与插入的实际 rowsWritten 必须以上线后的 D1 Analytics 为准。

该排序不改变游戏中 D1 零写入、最终投影、DO SQLite、Alarm、WebSocket 或单局权威 checkpoint 模型。`scripts/authority-write-budget.mjs` 单独输出评分提交与新增索引维护路径，不把它们混入 `d1FinalProjection`。

## 无答题者流程的题库开局计数预算（2026-08-23）

题库开局次数继续复用 Room DO 已有的权威结算聚合与 D1 最终投影，不新增 HTTP/RPC、WebSocket 消息、广播、Alarm、checkpoint 或客户端补拉。vNext 直接根据同一结算归档中已有的非出题参赛者排行榜决定是否写入 `completed_question_set_plays`，不新增 D1/DO SQLite 读取；旧兼容结算路径最多读取本局 `game_participants` 的玩家 ID 与角色，当前 runtime generation 的正常主路径不会产生该读取。

存在至少一名答题参赛者的正常完成局保持原模型：幂等插入 1 条 `completed_question_set_plays`，随后由既有 D1 trigger 更新 1 条 `question_sets` 及其相关索引。只有出题人，或只有出题人与观战者的正常完成局不再执行这两次数据行写入，因此每天 60 局基线不增加任何用量；若 60 局全部为无答题者流程，最多减少 60 条完成记录插入与 60 条题集更新。索引维护的实际 rowsWritten 仍以 D1 Analytics 为准，`scripts/authority-write-budget.mjs` 的多人极端单局模型不变。

## 个人模式自由框选预算（2026-08-23）

自由框选只替换个人模式每轮的揭图意图。新建、移动、缩放、旋转和删除均保留在出题人本地。点击“打开区域”时才通过已有 Room DO WebSocket 发送 1 条 `confirmRevealRegions` mutation。Room DO 一次校验并追加本轮最多 16 个区域，设置与格子揭露相同的回合 deadline，执行 1 次 phase-boundary checkpoint，并广播同一份游戏会话增量。50 人在线时，入站确认仍为 1 条。

每题区域状态上限为 `16 × maxRevealRounds`，当前设置上限下最多 160 个区域。普通矩形储存四个数字，旋转框储存裁切后的 3～8 个顶点，坐标量化为四位小数。按 UUID action ID、每个区域 8 个顶点且每个坐标均为最长格式估算，16、32、48 个区域的状态分别约为 3.1、6.1、9.2 KB，160 个区域约为 30.5 KB，低于单题 32 KiB 的预算。仍复用既有 active-game JSON、阶段广播和重连 snapshot，并受 active-game 与 Attachment 既有硬预算约束。多边形面积合并只在确认时计算。重复 actionId/clientSeq、旧题号和完全落在历史揭露范围内的提交由 Room DO 幂等处理。

以 50 人 × 30 题、每题 3 轮估算，自由框选与旧格子玩法同为 90 次出题人揭图 mutation、90 次阶段广播、90 次回合 Alarm 和约 90 行 phase-boundary checkpoint；不会新增 D1 热路径读写。每天 60 局相同玩法共 5,400 条入站 WebSocket 消息，按 20:1 折算约 270 个 DO 请求（0.27% 日额度），这些请求原本也存在于格子揭露基线中，属于 payload 形态变化而非新增请求。最终投影仍更新既有 `game_sessions` 行，只多写同一语句中的一个 JSON 列；大厅开关复用既有房间设置行更新。`0027_personal_free_reveal.sql` 不新增索引，因此运行时不增加索引维护路径；migration 仅为既有房间和游戏会话各增加一个有界列，部署时应避开 D1 写入紧张窗口。

旋转框复用上述请求、写入和 Alarm 预算。发布时先更新能读取矩形和多边形的 Worker，再更新前端。已经打开游戏页面的玩家刷新后即可显示旋转区域。

## 出题人提前结束个人轮次预算（2026-08-23）

每次确认只由出题人通过已有 Room DO WebSocket 发送 1 条 `endRoundEarly` mutation。Room DO 在同一次串行事件中校验出题人、题号、轮次和权威 deadline，批量在内存 aggregate 中补齐所有未行动玩家的自动放弃，强制写入 1 行 active-game phase-boundary checkpoint，清除原 deadline，并把游戏会话状态和有界行动进度各广播一次。50 人在线时仍只有 1 条入站消息和 1 次聚合写入，最多产生两类 payload 各 50 次出站投递；不会产生 50 条 RPC、逐玩家 SQL、snapshot 补拉或 D1/R2/Images 操作。

该 checkpoint、未行动放弃广播和 Alarm 清理替代本轮原本会发生的自然 deadline 关闭，不叠加新的轮次边界写入或 Alarm 执行；提前结束不设置新 Alarm，成功后取消尚未触发的原 Alarm。相对自然等待路径，唯一新增计量是出题人的入站 WebSocket mutation。按默认每题 3 轮且 30 题都提前结束的保守上限，每局新增 90 条入站消息，60 局每天新增 5,400 条，按 20:1 折算约 270 个 DO 请求，占每日 100,000 次额度的 0.27%。按设置允许的极端每题 10 轮计算，每局最多 300 条、每天 18,000 条，折算约 900 个 DO 请求，占 0.9%；对应自然 Alarm 执行最多减少同样的 300 次/局和 18,000 次/天。DO SQLite changed rows、D1 读写、最终投影语句和索引维护量与自然截止基线相同，因此无需修改 `scripts/authority-write-budget.mjs`。

断线重连通过 active-game JSON 中的可选 `roundEndedEarlyAt` 和已有自动放弃恢复，不查询 D1，也不重新发送结束 mutation。Outbox 重放由 actionId/clientSeq 和持久化 committed seq 幂等返回；重复、旧轮、全员已行动以及与 Alarm 竞争失败的请求不重复写状态或广播。字段位于既有 JSON aggregate，不新增 DO SQLite/D1 表、列、索引或 migration；永久 schema 错误的重试模型不变。

## 积分榜断线提示预算（2026-08-23）

断线提示复用每名成员已有的 Room DO WebSocket。Room DO 在同一房间某玩家最后一条连接关闭、或已标记玩家恢复连接时改变状态。关闭同玩家的中间标签页不写入或广播。候选断线时间保存在版本化 DO KV 中，客户端照常从既有 WebSocket 获取断线状态。

同一短时窗口内的关闭或恢复事件合并约 150ms：Room DO 扫描一次现有 Attachment、写入或删除一次有界 KV，并广播一个 `changes[]` 小 delta。50 人集中断线最坏为 1 次 KV 写入、1 次广播和最多 50 次出站投递；50 人集中重连同样为 1 次 KV 删除、1 次广播和最多 50 次出站投递。若事件间隔超过合并窗口，最坏退化为每名玩家每次“最后关闭/首次恢复”各 1 次 KV 更新和 1 次小广播，但仍没有新增入站 WebSocket 消息或 Worker/DO 请求计费当量。新连接只通过同一 WebSocket 接收当前候选快照，不发起额外读取请求；DO 从休眠恢复时，同批连接共享一次 KV 加载。

客户端在收到服务端权威断线时间后本地等待 60 秒再显示 `[断线]`，这 60 秒提示延迟本身不产生服务端定时器或请求。按 50 人 × 30 题计算，成本与题数无关；每天 60 局即使每局 49 名答题玩家各发生一次断线和恢复，也最多产生 5,880 次未合并的 DO KV 状态更新和 5,880 次小广播。出站消息不折算 DO 请求，WebSocket 建连仍按既有重连预算计量。

## 断线成员自动退房（2026-12-06）

最后一条连接关闭满 120 秒的普通玩家和观战者由 Room DO 自动离房。断线记录与游戏截止共用现有 DO 的单个 Alarm。断线合批后的自动退房使用约 150ms 合并窗口，游戏截止同刻优先。每批最多提交一次权威名单并广播一次房间状态，必要的团队状态随本批次发送。退出成员的断线标记继续复用原有小增量清理。客户端继续依赖 WebSocket 推送，Worker HTTP、图片和题目快照的请求模型保持原口径。

50 人 × 30 题、每天 60 局，假设其余 49 人各断线到期一次。每局集中一批时约 60 批/日，完全错开最多 2,940 批/日。每批最多增加一次有效 Alarm 唤醒，遇到同批游戏截止可复用该次唤醒。调度按每批两次额外 `setAlarm` 预留，约 120～5,880 行 DO 存储写入/日。游戏中每批增加一次权威名单 checkpoint，D1 热路径仍为零写入。若所有批次都在大厅或准备阶段发生，则每天 60～2,940 次 D1 房间行更新，每个批次另外读一次当前 D1 房间行以复核，冷启动有候选时至多增加一次名单缓存预热读取。结算阶段随现有结算投影。D1 计费行仍需计入索引。单房 50 玩家加 50 观战、其余 99 人完全错开时为 5,940 批/日。取消、重连反复发生、失败重试、KV 清理和 Alarm 删除另行观察。已复核官方 Alarm 和存储计量。 [Cloudflare DO 计费](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## 公开房间目录预算（2026-08-23）

公开房间页只在首次进入或玩家点击“刷新房间”时读取，不轮询、不分页。Worker 按 runtime generation 和目录缓存版本构造规范化缓存键，使用 Cloudflare Cache API 在当前数据中心共享完整成功响应 60 秒；旧 `cursor`、无关 query 参数和请求 Origin 都不拆分数据缓存，CORS 头在命中后按当前请求追加。客户端响应保持 `no-store`，因此刷新仍会到达 Worker，但不会绕过服务端共享缓存。错误响应不缓存，空成功页正常缓存。Cache API 不跨数据中心复制，也不保证同一冷 key 的并发 miss 严格合并；实现不得用模块级可变 Promise 保存跨请求 I/O。

每个缓存 miss 产生 1 次 D1 查询，一次读取当前 runtime generation 的完整候选集合，并按游戏中、等待开始、准备题目、在大厅、本局结算排序；“等待开始”直接由既有 `prepared_question_source` 非空判断，不增加查询。SQL 先用 `updated_at` 排除 48 小时内完全没有 D1 更新的房间，再提前排除超过 1 小时的大厅和准备阶段房间；剩余游戏中和本局结算候选保留给 Room DO 做权威过滤。缓存 hit 不查询 D1 或 Room DO；状态、人数、游戏模式和题目来源排序只重排已经取得的完整结果，不增加请求。这里有意不为活动时间新建索引，避免每次公开房间聚合更新都维护索引。

所有状态超过 1 小时没有有效活跃后不展示；无论状态为何，D1 `updated_at` 超过 48 小时未变化时都不会进入 Room DO 查询。在大厅、准备题目和等待开始通过 D1 `public_activity_at` 提前过滤；D1 状态为 `PLAYING` 或 `GAME_RESULT` 的其余每个候选各产生 1 次小型只读 Room DO 请求，并发 5 个、单次超时 800ms、不重试，再使用最近权威阶段推进时间做最终过滤。该 DO 响应只含状态、人数、阶段推进时间、当前题号和总题数，不进入 mutation 队列，不设置 Alarm、不 checkpoint、不广播、不构建完整 snapshot，也不写 D1/DO SQLite；单个房间失败时回退到 D1 近似人数和公开活动时间，若回退时间也已超过 1 小时则隐藏。普通玩家加入、退出、重连、身份/队伍变化和持久化 checkpoint 不刷新活动时间。

大厅的 `public_activity_at` 和 `spectator_count` 合并进既有房间行更新；游戏阶段推进时间合并进既有 DO aggregate checkpoint，游戏结束时的观战人数合并进既有最终投影，不新增 SQL 语句、checkpoint 或 changed row。游戏中的加入继续只修改 Room DO 权威状态，目录 presence 从同一个 aggregate 计算成员总数和观战人数，不新增存储读取或写入。按每天 60 局且公开房间保留至 48 小时估算，单次完整目录最多约有 120 个需要权威检查的游戏中或结算候选，连同 1 次 D1 读取仍低于 Workers Free 每次调用 1,000 个内部服务子请求的硬上限；并发固定为 5，也低于每次调用最多 6 个同时等待响应头的连接限制。缓存建立后，同一数据中心后续 60 秒内的请求不再调用 Room DO。50 人依次打开目录时通常只由首个请求产生最多约 120 次只读 DO 调用；若 50 人恰好同时命中尚未建立的冷缓存，Cache API 不承诺严格 single-flight，理论上限为约 6,000 次，但写入完成后的请求立即开始复用。按每天 60 局、每局 50 人各打开一次且请求在每局的一分钟窗口内聚集估算，3,000 次 Worker 不变，约 60 次目录重建最多产生约 7,200 次只读 Room DO 调用；无共享缓存时同一假设最多约 360,000 次。跨数据中心或访问分散超过一分钟会分别重建，必须以上线后的 cache hit 与 presence fan-out 指标复核。

同一 48 小时、每天 60 局的上限下，没有活动索引时单次目录重建可能扫描并返回约 120 个候选；若 3,000 次目录读取在每局的一分钟窗口内聚集，约 60 次重建读取 7,200 行 D1，而非无缓存时最多约 360,000 行。取消分页后只有一个完整目录缓存键，不再因游标拆分重复重建。这是以最多约 1 分钟的目录陈旧换取不新增 D1/DO 写入；加入、容量、身份和游戏行为仍由 Room DO 实时权威校验。若生产缓存命中率偏低，应先检查跨数据中心和访问时间分布，再决定是否增加活动时间索引或目录投影。

本功能不改变单局 mutation、checkpoint、Alarm、D1 最终投影语句数、索引写入或题目图片链路，因此无需修改 `scripts/authority-write-budget.mjs`。`0021_public_room_activity.sql` 和 `0022_public_room_spectator_count.sql` 只在部署时为现有公开房间各回填一行，均不建立索引；运行时仍只修改既有房间行或既有 DO aggregate 行。

## 房间信息编辑预算（2026-08-10）

房间信息是房主在大厅或题库准备阶段显式保存的低频房间 mutation。正常路径复用已有 Room DO WebSocket，每次点击保存产生 1 条入站 WebSocket 消息、读取 1 行 D1 房间状态；内容真实变化时再更新同一行 `rooms`、更新 1 行 DO runtime version，并向房间广播 1 个只含 `roomId`、最多 80 字正文和 `updatedAt` 的小 delta。连接尚未建立时的 HTTP 路径最多产生 1 次 Worker 请求和 1 次 Room DO 请求，行为和写入上限相同。完全相同的内容直接返回，不更新 D1/DO SQLite，也不广播；不设置 Alarm、不 checkpoint、不查询玩家表、不进入游戏 action journal。

50 人在线时仍只有房主的一次入站操作，最多增加 50 次出站 WebSocket 投递，不会形成 50 次补拉。按每局编辑 2 次、每天 60 局的偏高估算，每日最多新增 120 条入站消息（按 20:1 约 6 次 DO 请求）、120 行 D1 读取、120 行 D1 数据更新和 120 行 DO SQLite version 更新，分别不超过对应 100,000 行日写入额度的 0.12%；不随每局 30 题放大。断线重连只通过既有完整房间恢复读取当前信息，不自动重放保存；D1 临时失败只向房主返回错误并等待人工重试，schema 永久错误不自动重试。`room_notice` 不建索引，migration 只为既有房间增加一个 NULL 列，因此无需修改 `scripts/authority-write-budget.mjs` 的实时游戏基线。

## 不可接受的额度模式

- 每个答案、判定、积分变化或 UI tick 写 D1/DO SQLite。
- 为保活、checkpoint 或每个 mutation 设置 Alarm。
- 客户端心跳、定期 HTTP 轮询或全员同时补拉 snapshot。
- 每个动作追加 journal、marker、processed action 或全量 normalized 投影。
- 每个动作构建、查询或广播完整 snapshot。
- 对 schema 永久错误、过期 Alarm 或投影失败无上限快速重试。
- 对每名玩家分别查询或写入可一次聚合处理的数据。
- 未测量就增加图片变体、重复转换、重复 R2 写入或无缓存读取。

## 结算前发布题库状态同步预算（2026-08-08）

最后一题进入结算前，Room DO 读取一次本局题库的最新 D1 元数据，并把公开状态合并进已有 authority vNext 聚合；随后复用既有 `game-end` checkpoint 和结算快照广播。该同步不新增 Worker/DO 入站请求、Alarm、广播、D1 写入或 DO SQLite checkpoint，只新增一次服务端 D1 读取。Manifest V2 题库读取1行题集记录；旧题库最坏再读取30行题目，因此每局最多31行。

按 50 人 × 30 题计算仍是每局一次，不随玩家数或题数逐操作放大；每天60局最多新增1,860行 D1 读取，占每日5,000,000行硬额度约0.0372%。D1 临时失败会让本次权威结算操作失败并由现有客户端重试/Outbox恢复，不会启动轮询或全员补拉；重复操作受 actionId/clientSeq 幂等保护，成功结算后不再重复读取。该改动不改变 checkpoint、最终投影或写入计量模型，因此无需调整 `scripts/authority-write-budget.mjs`。

## R2 图片上传与容量清理

- 正常上传只允许产生 1 次 Workers 请求和 1 次 R2 `PutObject`，不得为了计算 bucket 总容量在上传前后执行 `ListObjects`。
- 不在上传热路径维护或强制 10GB 总容量上限。接近容量上限时应通过生产监控识别，并清理过期房间、孤儿私有题库和不再引用的 R2 对象。
- 浏览器压缩后的最终图片不得超过 10MB；客户端先行拒绝，Worker 仍必须按实际请求体独立校验，不能信任 `Content-Length` 或客户端结果。
- Worker 对无长度或伪造长度的请求采用有界流式读取，超过 10MB 时停止读取并返回 413；合法图片才计算校验和并写入 R2。
- 远程 URL 导入统一经 Worker 有界代理最多 20MB 原图，浏览器不直接请求题单外链；缩放、压缩和格式转换在浏览器完成，写入 R2 的最终对象仍不得超过 10MB。
- 图片选择列表只读取展示所需的一页，不附带 bucket 总字节数；容量统计属于低频观测任务，不进入用户请求路径。

每日 Cron 的房间清理按每批 50 个候选串行执行，在 8 分钟房间批处理时间预算内持续读取和删除，批间等待 1 秒；候选耗尽、时间截止或某批零删除进展时停止。50 只是单批大小，不再构成每天最多删除 50 个房间的总上限。每批产生 1 次候选读取、最多 1 次关联题库/图片读取和 1 次房间级联删除；所有批次关联资源累计后统一确认引用，不为每批重复执行全局图片引用扫描。按每天 60 局基线通常约两批即可收敛；当前生产积压会在同一次 Cron 中按时间预算逐批消化，实际批次数、D1 rowsRead/rowsWritten 和停止原因必须以上线日志与 D1 Analytics 复核。

房间/题集资源清理确认无引用后，按每批最多 1,000 个 key 调用 R2 批量删除；不再为每张图片各产生一次 Worker 内部 R2 请求。该阶段同样遵守每轮最多 10,000 个对象的安全阀：批次失败或超过安全阀而延后的 key 所属题集本轮继续保留，等待下次幂等重试，其他成功批次可以正常收敛。房间/题集阶段和后续全 bucket 对账分别捕获并记录失败，前一阶段失败不再直接跳过后一阶段。

随后执行一次 R2 对账：读取当前 D1 图片引用，分页列出 `question-images/`，只删除无引用且已上传超过 72 小时的对象。R2 单次 `delete(keys[])` 仍严格限制为 1,000 个 key；单轮对账安全上限提高为 10,000 个对象，并拆成最多 10 次串行批量删除，超出部分由下一次每日 Cron 继续处理。按 2026-08-09 窗口末的 7,228 个 R2 对象和每页 1,000 个的请求上限估算，约需 8 次 `ListObjects` 和最多 8 次批量删除调用；R2 可能为控制内存返回少于请求上限的对象，因此实际列表次数应以生产日志为准。8 次列表操作约为 R2 每月 100 万次 Class A 免费额度的每日 0.0008%，D1 图片引用读取最坏按 7,228 行估算约占每日 500 万行额度的 0.145%。该任务由单个服务端 Cron 协调，不随同房间 50 人在线或单局题数乘以玩家数放大。

按每局新建一套 30 张图片、每天 60 局的极端上限，上传产生 1,800 次 Workers 请求和 1,800 次 R2 Class A `PutObject`/天；按 30 天计算为 54,000 次 Class A，约占 100 万月额度的 5.4%。即使极端假设这些图片以后全部成为孤儿，10,000 个/日的清理能力仍约为新增量的 5.56 倍，可以追赶历史积压；实际题库复用会更低。该链路不再产生上传相关 `ListObjects` 或 upload-gate DO 请求/duration。

JSONL/图片链接导入统一由 Worker 逐张有界获取外部原图，再由出题人浏览器执行“Canvas 压缩、立即上传 R2”；移动端并发固定为 1，桌面最多 2，不调用 Cloudflare Images。每套 30 题固定产生 30 次原图代理、最多 30 行出题权限 D1 读取、30 次 R2 上传和 1 次最终 `createUploadedQuestionSet`，共 61 次 Worker 请求、30 行读取、30 次 R2 Class A 写入。按每天 60 套极端估算为 3,660 次 Worker 请求（3.66%）、1,800 行 D1 读取（0.036%）和每月 54,000 次 R2 Class A 写入（5.4%）；Images 转换为 0。该操作只由出题人触发，不随同房间 50 人在线放大，不产生 DO 请求、Alarm、广播或实时补拉。失败重试只处理失败项；刷新或放弃产生的孤儿 R2 对象继续由 72 小时对账清理。

## 修改时必须完成的预算检查

涉及 Worker、DO、D1、WebSocket、Alarm、R2、Images、Pages Functions 或 Cron 的改动，实施前后都要回答：

1. 一次真实用户动作会产生多少 Worker 请求、DO 请求、SQL 读写行、Alarm、R2/Images 操作和广播？
2. 50 人同时操作时是否乘以 50，还是由服务端合并为一次？
3. 50 人 × 30 题和每天 60 局分别消耗多少额度？
4. 断线重连、D1 临时失败、Alarm 重试和 schema 永久错误会放大多少倍？是否有界？
5. 新增或修改索引后，写入计量是否重新估算？
6. 是否需要更新 `scripts/authority-write-budget.mjs`、压力测试断言和本文基线？

若无法给出可验证的估算，不应把该实现放入实时热路径。

## 团队投票频繁提交的后续优化记录

团队模式按“一阶段一个服务端 deadline”实现；全员提前提交且剩余超过5秒时，允许把该 deadline 单调缩短一次并重设 Alarm。普通选格点击保留为客户端草稿，只有显式提交才发送 mutation；实时游戏阶段继续保持 D1 零写入。

以下优化暂不作为首版固定倒计时的前置条件，仅在真实单局指标显示投票 mutation、rolling checkpoint 或广播明显偏高时实施：

- 猜测投票改为先在客户端选择、再显式确认，避免点击已有答案或“不猜”时立即发送 mutation。
- 对连续修改做短时防抖或 last-write-wins 合并，并在截止前显式提交时立即发送最终值。
- 客户端忽略与上次已提交内容完全相同的重复提交；服务端把相同投票识别为 no-op，不增加 dirty action。
- 除全员首次提交完成触发的单次5秒确认期外，投票修改不得调用 `setAlarm()`，避免频繁修改造成 Alarm 反复重排和额外存储写入。

团队倒计时上线后应按单局记录并复核：投票 mutation 数、DO 原始请求和请求折算、Alarm 设置/执行/重试次数、checkpoint 次数及 changed rows、最大 active game/Attachment 体积、广播次数/字节和最终 D1 写入。若一局开销明显高于预算基线，再决定是否启用上述提交合并，或增加最大团队回合数等游戏规则限制。

当前计量模型为：出题人禁选是默认关闭的高级设置。默认路径在题目建立时直接设置首个选格 Alarm，不产生额外入站 mutation、广播或 checkpoint；开启后每题禁选只在出题人确认时产生1个 WebSocket mutation、1次小状态广播和1行 phase-boundary checkpoint，不设置独立 Alarm，也不写 D1。首个选格 Alarm 延后到禁选完成时设置，因此不增加投票阶段的 Alarm 总数。每个投票阶段设置并执行一个 Alarm；若全员提前提交且剩余超过5秒，该阶段先增加一次1行 active-game checkpoint，再最多额外 `setAlarm()` 一次，后续修改不再重排。deadline 阶段边界仍强制 checkpoint，游戏中 D1 写入保持0。若一道题发生 R 次选格和 G 次猜测，其中 C 次猜测以“不猜”或猜错继续游戏（`C ≤ G`），则 Alarm 执行与 deadline checkpoint 均约为 `R + G` 次，另有 C 次出题人回合确认 mutation/checkpoint；开启禁选时再各加1次。全员均提前完成时，Alarm 设置最多为 `2 × (R + G)`，默认阶段 checkpoint 最多为 `2 × (R + G) + C`，开启禁选时再加1。回合结算本身不设置 Alarm；仅出题人的 `advanceTeamBattleTurn` 产生1次小广播，50名玩家不会形成入站请求放大。

为吸收本地运行时及平台可能出现的 Alarm 短暂触发抖动，每个团队投票阶段在 deadline 过去1秒仍未收到阶段广播时，只允许出题人客户端发送一次 `finalizeTeamBattleVote` 兜底 mutation；普通玩家不会共同触发，Room DO 仍复核出题人身份和权威 deadline。兜底成功时它替代本阶段尚未执行的 Alarm 完成同一次 phase-boundary checkpoint，并把物理 Alarm 重排到下一阶段，因此不增加 D1、阶段 checkpoint 或 Alarm 执行；最坏只增加 `R + G` 条入站 WebSocket 消息。按一题10次选格+10次猜测为20条，50人不会放大；若极端按30题均达到该回合数，则每局最多600条、每天60局36,000条，按20:1折算约1,800个 DO 请求，占日额度1.8%。Alarm 在1秒内正常执行时兜底不会发送。

按团队模式50人×30题估算，默认关闭禁选时上述额外开销均为0。开启后禁选阶段额外产生30个入站 mutation、30次小广播和30行 DO SQLite checkpoint，WebSocket 入站按20:1折算约1.5个 DO 请求；不增加 D1、图片转换或 Alarm 执行。每天60局均开启时增加1,800个入站 mutation、1,800次小广播和1,800行 DO SQLite，折算约90个 DO 请求，DO SQLite 日硬额度占比1.8%。重连只恢复已 checkpoint 的禁选结果；Outbox 重放由 actionId/clientSeq 幂等去重，不会重复应用或新增无界写入。

回合结算确认最多等于猜测阶段数量。按一题10次猜测的示例，每题最多增加10个出题人 mutation、10次小广播和10行 DO SQLite checkpoint；不增加 Alarm、D1、图片处理或客户端轮询。极端按30题都达到10次继续游戏计算，每局最多增加300个 mutation/300行，60局每天增加18,000个 mutation/18,000行；WebSocket 入站按20:1约折算900个 DO 请求/天，DO SQLite 日硬额度占比18%。该成本与50人房间人数无关，不产生全员确认或补拉风暴。

## 手动分队计量

手动分队是开局前的低频房间 mutation，不增加轮内 Alarm、图片操作或定期读取。每次真实选队产生一次 Room DO 入站操作、一次房间状态行更新和一次房间推送；客户端不轮询，也不在收到推送后补拉 snapshot。模式从手动切换为自动或切换到非团队模式时，都在既有设置 mutation 的同一次房间行更新中清空整份 JSON 映射，不逐玩家写入，因此不增加请求、广播或 changed rows。

按 50 人每局各选队一次、每天 60 局的极端上限估算，共 3,000 次 mutation 和至多 3,000 行房间状态写入，分别约占 Worker/DO 请求和 D1/DO SQLite 日硬额度的 3%（WebSocket 入站消息按平台规则折算时 DO 请求占用更低）。广播最多产生 50×50 次客户端投递，但出站 WebSocket 消息不按 DO 请求计量；实现仍复用房间推送并保持 payload 有界。游戏已经开始后的新玩家选队写入现有 active-game aggregate，随既有 checkpoint 合并，轮内 D1 写入仍为 0，最终 roster handoff 语句数不增加。

## 对应测试

- `npm run test:authority-budget`：快速检查 50×30 的 DO/D1 写入预算。
- `npm run test:authority-vnext`：检查热路径零 D1 写入、checkpoint 合并、Alarm 和 projection。
- `npm run test:authority-local-runtime`：使用 workerd、真实 WebSocket 和本地 D1 检查并发、重连、恢复及最终写入。
- `npm run test:room-runtime-cutover`：检查 D1 generation/room-state migration、极简 DO schema、迁移失败不推进和旧 DO Alarm 退役。
- 具体选测规则见 [`testing.md`](testing.md)。

## 官方来源

- Workers pricing：https://developers.cloudflare.com/workers/platform/pricing/
- Durable Objects pricing：https://developers.cloudflare.com/durable-objects/platform/pricing/
- Durable Objects Hibernation：https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- D1 pricing：https://developers.cloudflare.com/d1/platform/pricing/
- R2 pricing：https://developers.cloudflare.com/r2/pricing/
- Images pricing：https://developers.cloudflare.com/images/pricing/
- Pages limits：https://developers.cloudflare.com/pages/platform/limits/
