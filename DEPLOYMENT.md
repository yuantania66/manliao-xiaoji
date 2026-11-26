# 慢聊小记生产部署记录

## UI3.26 合并候选

UI3.26 小程序源码基线已保存到 `codex/ui326-source-20261125`（`9e6f8d3`）。归档中与该源码配对的后端为 `2d341fe`。合并候选从这份前端基线接入 `0eb87e8` 的聊天督导、回查、小记会话隔离及数据库升级。正式包使用正式 HTTPS 和微信登录、游客入口。构建开关 `STAGING_TRIAL_BUILD=true` 则用于本人测试，开发和体验请求固定走 staging。成长页继续使用 UI3.26 原有的浇水、阳光和叶子动效。

隔离 PostgreSQL 演练分别从 21 条和 26 条迁移升级到 28 条。原有迁移的校验值和旧小记均保留，旧账号的成长记录未回填。成长、壁纸和访客接口使用合成数据验证。测试环境在服务端核对本人微信账号。聊天发送结果不明时，小程序可按原消息 ID 查询已提交结果。

正式包已通过运行时生产地址预检。真机及前后端联调待验收。测试环境使用归档的模型费用保护，核验有效期截至 2026-11-17，过期时请求在调用前被拦截。

### 聊天边界回补

本候选接入主工作区已经确认的拒问和表达支持。本人明确拒问时保留对话并停止追问，只有可信的暂停信号才改变对话状态。仅当用户明确想继续表达且当轮原话也表明本人遇到表达困难时，计划才增加一个可拒绝的陈述式入口。安全、暂停、拒问、修复和其他明确义务优先。

用 `node --import tsx scripts/ui326-reply-boundaries-check.ts` 走共享聊天服务和实际发送的提示，使用本地模型替身核对来源归属、后续重新允许提问、表述变化及安全优先。临床兼容、普通会话和发布保护另有回归。真机及真实模型效果纳入测试站联调。

### B4 普通补答和时间

已确认属于普通聊天的一轮在服务端短暂生成故障后重试成功时，沿用原轮次提交回复。小程序根据已保存的重试结果在原回复前显示「对不起，刚才回晚了。」并显示服务端保存该回复的时间。发送回包、按轮次回读和历史列表使用同一条回复。

隔离 PostgreSQL 验证了模拟生成故障、自动恢复、唯一提交、读取时间和账号隔离。小程序回归用 02:00 保存、04:00 重开验证同一时间和正文。公开聊天入口的自动重试仍随 B5–B7 验收启用。

### B4 最终承接与紧急求助

服务端确定最终答不上时，小慢道歉。用户明确想接着说却卡住时，才提供一个可以跳过的表达入口。登录聊天把承接和原消息关联，保存生成当时的时间。重开继续显示同一条，删除原消息时同步清除。承接内容不作为 Qwen 正文参加凌晨评价或训练。托管游客在会话有效期内重读同一个结果和时间。

明确现实紧急危险时，以当前原话和独立分流识别当事人。本人遇险时说明如何联系当地紧急救援，以及不便通话时短信应写什么。朋友遇险时先确认位置，能联系且能自行求助时指导朋友，失联或无法自行求助时用最后已知位置代为联系。归属仍不清楚时提供必要的基础帮助并确认是谁遇险。只有明确本人目前在广州且适用短信报警时才展示 2026-11-26 核实的号码。增加或变更地区号码须核对当地公安官方指引。 [广州公安短信报警指引](https://gaj.gz.gov.cn/gaxw/ztbd/payx/content/post_9614347.html)

本地复验使用隔离 PostgreSQL、合成输入和替代模型。正式入口的双线启用及真机、真实模型验收见 B5–B7。

### B5 联调等待上限

服务端按实际经过时间检查阶段和整轮截止时间。事件循环阻塞导致超时回调延后时，程序仍会扣留迟到结果，并在截止后停止启动重试。短暂故障重试继续共用本轮原有额度和对应阶段的截止时间。

2026-11-26 确认 UI3.26 联调中，用户从发送起最多等待 22 秒。服务端回复处理共享 18 秒，涵盖登录原消息保存后的理解和回复准备。生成和修改各最多 8 秒，分流和每次正文复核各最多 5 秒。短暂故障全轮最多重试一次，只使用剩余预算。回包前的体验提取使用同一剩余模型预算，耗尽后走现有本地提取。数据库提交和网络传输由客户端等待上限兜住。

本地联调设置 `CHAT_SUPERVISION_PREVIEW=true`，使用非生产 Next 环境和隔离数据，接通登录及托管游客的真实入口。Web 登录及小程序登录保留按原发送标识回查已保存结果的路径。游客遇到发送状态未知时保留本地原话。正式环境的 `CHAT_SUPERVISION_ENABLED` 默认关闭，B6–B7 验收通过后再启用。正式运行要求 `APP_ENV` 与 `NODE_ENV` 同为 `production`，关闭开关并重载进程即可恢复原聊天路由。

### B6 修正请求保留当事人依据

上次朋友转述的合成回放中，独立分类已核对前一轮转述说明和本轮危险原话。修正请求只收到复核引用的本轮第一人称文字，缺少分类保留的归属依据。现有一次修正现在会收到经过来源核验的当事人、时间和原话依据。初稿仍并行生成，最终复核独立查看原始对话和实际正文，具体联系方式及超时检查继续生效。

合成替身证明依据已进入实际请求，旧的错误正文仍被扣留。真实 Qwen 首次按 B5 时限执行，分流识别出朋友是当事人，普通理解模型耗时 11.715 秒，修正遇到总时限后扣留。已明确风险时，使用现有本地理解，不再等待仍未结束的普通理解请求。31 项发布流程通过，覆盖该分支和普通对话继续使用既有理解。真实 Qwen 修复后结果仍待验证。

### 生产模型发送前遮蔽

生产模型使用现有的请求级遮蔽。风险分类、正文复核、历史回查和计划验证只在程序内部需要匹配原话的字段恢复引用。普通生成、可见正文和诊断记录不恢复已识别的私人信息。19 类合成协议验证了请求遮蔽、原话绑定和无法投影时停止发送。

### UI3.26 小记弱网保存

登录用户发送带图小记前，将原请求标识、日期和已上传地址保存在当前账号的草稿中。保存回执丢失后，再次保存会重用原来的请求和图片。明确失败才按现有流程清理未绑定上传。重开、跨北京时间午夜、切换账号、已存在的冲突及等待期间继续编辑都经过离线回归。用隔离数据库与合成图片运行真实 API 回归，确认同一请求只生成一份小记，文件仍可读取。

当前 UI3.26 已通过微信编译器的 17 个 WXML 和 18 个 WXSS 文件检查。小笺预检已对应当前壁纸界面，覆盖已批准的分享文案和相册保存入口。设备上的网络切换、相册授权和页面表现仍待真机验收。

## 当前生产服务器

- 云厂商：腾讯云 CVM
- 公网 IP：`106.54.21.202`
- 系统：Ubuntu 24.04.4 LTS
- SSH 用户：`ubuntu`
- 应用目录：`/var/www/manliaoxiaoji/app`
- 共享环境变量：`/var/www/manliaoxiaoji/shared/.env`
- 上传目录：`/var/www/manliaoxiaoji/uploads`
- PM2 进程：`manliaoxiaoji`
- 应用端口：`3100`
- Nginx：`manliaoxiaoji.com` / `www.manliaoxiaoji.com` 反代到 `127.0.0.1:3100`
- HTTPS 证书：Let's Encrypt，路径 `/etc/letsencrypt/live/manliaoxiaoji.com/`
- 数据库：本机 PostgreSQL，库名 `manliaoxiaoji`

## 2026-09-01 当前发布

- 生产版本：`4c0b72e`（GitHub 网络不可达时通过封存 tar 包直接部署；远端主分支同步待补）
- 当前目录：`/var/www/manliaoxiaoji/releases/4c0b72e`
- 回滚版本：`/var/www/manliaoxiaoji/releases/dc1d010`（另保留 `5625262`）
- Next.js Build ID：`MPfwT9EZZYHck-CnI_YRX`
- 生产数据库：21 个 migration 已应用，无待执行 migration
- 蓝绿状态：Nginx 当前代理到 `127.0.0.1:3102` 的 `manliaoxiaoji-authfix`（新版）；`dc1d010` 在 `3101`、`5625262` 在 `3100` 在线保留作即时回滚
- 健康检查：`/api/health` 返回 production / database connected
- 线上 smoke：基础 3/3 通过；真实 Qwen 合成游客欢迎语与“你好”聊天均成功提交
- 当时的小程序预览 SHA-256：`c6384e92f42b2a77f97d78de9243451eaeaaf57c9be4a82a4fd514bd9a0b4513`。
- 线上 smoke：健康检查、匿名鉴权、微信空参数、游客主动问候、真实 Qwen 合成“你好”均通过
- 微信登录诊断：新版本仅记录微信上游 operation、HTTP 状态和数字 errcode；等待最新二维码的一次真实登录以区分 AppSecret 与临时 code 问题
- 注销文件清理：`manliaoxiaoji-account-cancellation-cleanup.timer` 已启用，最近一次执行成功
- 数据库备份：`manliaoxiaoji-postgres-backup.timer` 已启用，每日执行；首份备份已通过 `pg_restore --list` 完整性检查
- 小程序预览：从生产同版本 `5625262` 的纯净归档编译通过，包体 168.8 KB

## 已完成

- [x] 独立生产目录已创建，不影响旧的 `xinqing.studio` 测试服务。
- [x] 生产 `.env` 已写入服务器受限目录，未进入 git。
- [x] 生产 PostgreSQL 账号和数据库已创建。
- [x] Prisma migration 已部署。
- [x] Next.js 生产构建通过。
- [x] PM2 进程 `manliaoxiaoji` 已启动并保存。
- [x] Nginx HTTP 站点已配置。
- [x] DNS / HTTPS 已恢复并复核，`https://manliaoxiaoji.com` 可访问。
- [x] HTTPS 证书已启用；线上 smoke 通过域名 HTTPS 完成。
- [x] 生产健康检查已复核，`/api/health` 返回 `database: connected`。
- [x] `/uploads/` 静态文件映射已验证。

## 待完成

- [x] 生产域名 `https://manliaoxiaoji.com` 已启用 HTTPS；微信公众平台合法域名仍需在提审前由管理员最终核对。
- [x] 已配置每日生产数据库备份与生成后完整性检查；当前不自动删除旧备份，保留周期另行确认。
- [x] 生产 AI Provider 已配置为 Qwen；不记录密钥或 Base URL。真实合成游客问候与聊天已通过。
- [x] 已运行 `npm run smoke:prod`，3/3 通过。
- [x] 已配置注销文件清理 secret 与 systemd timer。
- [x] 当前候选采用微信登录、微信手机号登录和游客模式；短信登录入口暂缓开放。生产审计允许短信配置全缺失，但部分配置仍视为失败；短信实现保留供后续独立候选启用。
- [ ] 后续启用短信登录前，完成腾讯云短信凭据、应用、签名、登录与注销模板配置及真实短信验证。
- [ ] 完成微信体验版真机人工验收并提交审核。
- [x] Composer 三自然日延迟门不再阻断上线；改为北京时间 17:00 固定窗口监控，异常趋势单独处理。

## 常用命令

```bash
ssh ubuntu@106.54.21.202

pm2 status
pm2 logs manliaoxiaoji --lines 100
pm2 restart manliaoxiaoji

curl http://127.0.0.1:3100/api/health
curl -H "Host: manliaoxiaoji.com" http://127.0.0.1/api/health
```

## 上线前自动化

本地代码侧发布检查：

```bash
npm run check:launch
npm run smoke:local-api
```

服务器生产环境变量审计：

```bash
PROD_ENV_FILE=/var/www/manliaoxiaoji/shared/.env npm run audit:prod-env
```

域名恢复后的生产 smoke：

```bash
npm run smoke:prod
```

`smoke:prod` 会检查生产健康检查、匿名鉴权和微信登录参数校验。2026-08-27 已在 `5625262` 上通过；另以纯合成数据验证了游客主动问候和真实 Qwen “你好”聊天链路，检查输出不含回复正文、密钥或 Base URL。

## 2026-11-25 数据库升级候选

### 正式线上只读核对

2026-11-25 通过正式域名的反代端口、应用进程目录和公开首页构建文件的 SHA-256 确认实际发布为 `9750adc`。运行目录的包清单、Prisma 模型和小记接口源文件均与本地 `9750adc` 对应文件的 SHA-256 一致。端口 `3100` 另有进程运行 `5625262`，这是上面隔离演练采用的历史版本。

由 `9750adc` 的数据库配置进入只读事务，查询 Prisma 迁移元数据。**21 条均成功，无未完成或已回滚记录**。21 个名称和 SQL 文件的 SHA-256 与本地 `9750adc` 完全一致。与当前候选 `aab536f` 对照，有 13 条一致，候选缺 8 条线上历史迁移，另有 5 条候选新迁移尚未执行。线上应用和数据库的升级起点均确定为 `9750adc` 对应的 21 条迁移。

此次核对只读取版本和迁移元数据。以核对结果创建本地分支 `codex/production-upgrade-9750adc`。

<details>
<summary>线上已成功执行的 21 条迁移</summary>

```text
20260608154611_init_backend
20260623061000_add_feedback
20260705090000_add_experience_layers
20260706000100_add_understanding_layers
20260706000200_add_ai_message_feedback
20260708000100_add_memory_v2_phase1_raw
20260708000200_add_memory_v2_refinement_raw_captured
20260708000300_add_memory_v2_raw_worker_nullable_raw
20260708000400_add_memory_v2_raw_to_segmentation_step
20260708000500_add_memory_v2_evidence_type_and_targets
20260708000600_add_memory_v2_semantic_raw_segment_projection
20260724000100_chat_execution_commit_boundary
20260810000100_add_episode_summary_memory_kind
20260825000100_add_assistant_publication_p2
20260825000200_add_p4_minimum_memory
20260825000300_add_p6_relationship_growth_cache
20260825000400_add_p5_governance_deletion
20260826000100_add_note_upload_integrity
20260826000200_add_account_cancellation_file_deletion
20260828190000_add_profile_avatar_upload_purpose
20260831000100_add_profile_completion_gate
```

</details>

### 隔离升级演练

升级分支保留了线上 21 条迁移及其内容，追加五条回复反馈、评价队列、复核和训练候选迁移，保留线上原有小记、媒体、账号注销及聊天发布入口。用锁定依赖、两个阶段的 Prisma Client 和仅监听本机的 PostgreSQL 做演练。旧库升到 26 条，21 条原有迁移名称与校验值未变，全新空库也能执行相同的 26 条迁移。Prisma 差异报告与升级前一致，仍含小记默认值和索引、外键别名的历史差异。

隔离回归使用 [小记升级检查](scripts/production-upgrade-note-check.ts)。给 `NOTE_UPGRADE_TEST_DATABASE_URL` 指定本机测试库，给 `NOTE_UPGRADE_FIXTURE_DIR` 指定本次独立测试目录。以原 21 条及原 Prisma Client 运行 `node --import tsx scripts/production-upgrade-note-check.ts seed` 写入虚构记录。追加五条后用 `read` 检查原 Client 读取和重试，生成新 Client 后用 `verify` 检查新建、编辑、隔离和删除。用 `pg_dump`／`pg_restore` 和单独复制的虚构图片目录，验证隔离库恢复后可读取原小记、原图及原聊天。旧反馈的时间戳保留，迁移未把旧聊天追加到凌晨评价队列。

完整本地发布检查 `npm run check:release:required` 通过，含生产构建。另通过回复反馈、评分、复核权限、后台队列和训练候选等六项专项，以及小程序小记、观察和聊天专项。账号注销与删除治理在本机 PostgreSQL 复验通过。 构建后的本机应用通过 8 项 HTTP 检查。聊天检查覆盖无模型时保留用户消息及返回失败状态，另用虚构已发布回复验证反馈入口。

小程序小记搜索和小记历史列表都绑定到当前登录和本次加载。登录失效、换号、离开页面或开始新加载后，迟到的旧响应与旧结果点击会失效。每次翻页前复核同一登录和加载状态，避免旧请求用新账号翻页。`npm run check:miniapp-note` 使用合成请求验证 401 与旧响应的到达顺序、换号、重登、页面重新打开，以及按日期分页和游客本机小记。真机流程仍需单独验收。

该候选接入反馈、凌晨评价、内部复核、独立训练候选授权及观察页撤回，保留正式发布的观察授权校验。实时双线督导已接到本地候选的生成与提交边界，可以用隔离参数验收，公开入口的启用有单独验收。登录聊天的人工审核建议使用范围见下方历史来源。当前线上应用、数据和定时器均未随本地演练变动。

### 实时督导的本地验证

在原有理解、ResponsePlan 和预检上接入可单独开启的双线。模型生成与输入风险分类并行。普通结果跳过正文检查，危险或不确定结果检查完整正文，最多修正一次。分类异常、超时、二审不通过和未核实的具体联系方式都会扣留正文。提交再次检查候选、轮次、账号、来源和实际正文，普通放行不写入未经验证的互动承诺。并发删除时，提交需要在同一事务内锁定仍有效的来源。

`npm run check:chat-supervision-protocol` 和 `npm run check:chat-supervised-publication` 分别覆盖 13 类协议和 24 项发布流程，使用可控模型替身。并发删除可在隔离 PostgreSQL 设置 `CHAT_SUPERVISED_PUBLICATION_TEST_DATABASE_URL` 后运行 `npm run check:chat-supervised-publication-pg`。

正式入口仍走原流程。启用前需确认失败时显示和保存的内容、超时和重试参数，并完成朋友风险真实回复、已选历史数据的输入接线及 Web、小程序的发布回读验收。

### 人工审核建议的历史来源

先看当轮消息和可见前文。候选目前只接受有明确历史目标的回查或继续旧话题请求。问候、自足的感受或进展、单独的时间词或代词、转述、撤回请求，以及可见前文已包含完整目标原话的情况，都在查库前跳过。只提到一个无法辨认的旧对象时，需要由理解和规划确认是否该澄清。较隐含的历史需求，须由后续理解流程给出有原话依据的明确理由。

本地候选可以在当前消息已保存且归属有效时，从同账号会话取回严格早于当前消息的历史用户原话。服务排除其他账号、归属不一致、已删除与已撤回的记录，返回前在同一数据库快照复核当前消息及选中的原话。返回的历史原话是待判定的资料。

登录聊天用当轮原话和有限的历史摘录校验引用，给理解步骤的来源使用本轮临时编号。回复计划只接受可唯一确认的来源。普通回复准备发送给 Qwen 前，以同账号和对应原话再查最新人工批准，最多加入一条可选改法，当轮要求优先。原话和评语留在各自用途内。如果模型照抄完整改法，改用原提示生成一次，仍照抄时沿用已有的失败处理。

在本机隔离 PostgreSQL 设置 `CHAT_RETRIEVAL_CONTEXT_TEST_DATABASE_URL` 后运行 `npm run check:chat-retrieval-context-pg`，设置 `CHAT_APPROVED_ADVICE_ROUTE_TEST_DATABASE_URL` 后运行 `npm run check:chat-approved-advice-route`。后者使用登录聊天接口、合成记录和 Qwen 请求替身，校验实际请求及保存结果。真实 Qwen 和线上启用纳入发布验收。

## 凌晨回复评价

发布候选包含独立的 [systemd 定时单元](ops/systemd/manliaoxiaoji-reply-evaluation.timer)
和 [后台进程单元](ops/systemd/manliaoxiaoji-reply-evaluation.service)。定时器按
`Asia/Shanghai` 每天 04:00 启动，关机错过的触发在恢复后补跑。队列在新增已发布回复和反馈实际变化时跟进，迁移不会主动加入旧对话。

启用前在目标环境核对 Node 路径及 `tsx` 依赖、应用目录、运行账户、实际环境配置和配套迁移。进程读取已配置的 Qwen，使用 `CHAT_REPLY_EVALUATION_ENABLED=true` 启用，单次上限由 `CHAT_REPLY_EVALUATION_BATCH_LIMIT` 配置，示例为 100。中断和暂时失败的任务保留在队列，后续批次继续处理。日志只含结果计数。

发布候选的无模型检查可运行 `CHAT_REPLY_EVALUATION_ENABLED=false node --import tsx scripts/chat-reply-evaluation-nightly.ts`。线上启用和真实审核员配置仍属发布操作。

指定审核员在 `/internal/chat-reply-reviews` 处理待审评价，名单由
`CHAT_REPLY_REVIEWER_USER_IDS` 配置。现有评价使用原始回复和关联反馈，上线前需确认真实对话用于后台评分的授权范围。

## HTTPS 证书命令

已执行：

```bash
sudo certbot --nginx -d manliaoxiaoji.com -d www.manliaoxiaoji.com
```
