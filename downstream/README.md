# 下游补丁队列与 GHCR 镜像

此目录把官方源码基线、下游补丁和镜像构建入口分开管理。官方仓库是
`https://github.com/cheaper-inference/OmniRoute.git`，fork 是
`https://github.com/yooztech/OmniRoute`。

当前 `config.json` 固定官方 `v3.8.53` / `191dce8d534ceb56c28a08e71381284a9a87838f`，
下游 revision 固定为 `7`，镜像名为 `ghcr.io/yooztech/omniroute`。
`patches/series` 按顺序包含七个补丁：

- `0001`：开启连接的“禁用此连接的冷却”后，普通瞬时 Codex／Spark 429 不新增
  作用域冷却或模型锁；明确额度耗尽文本及 Codex 5 小时／7 天用量或已用百分比证据
  仍受保护。单独的通用 `x-ratelimit-remaining: 0` 不证明订阅额度耗尽；
  未开启开关时保留官方 3.8.53 的容量错误分类与短暂退避。
  共享数据库写入层读取最新开关，兜住直接写入及过期凭据快照；关闭冷却不清除既有状态，
  仍允许明确额度耗尽、权威 quota reset 和显式清除操作。
- `0002`：恢复可信代理后真实内网客户端的 LOCAL_ONLY 权限，另行签章客户端归属，
  不以代理自己的内网地址代替客户端。公网、缺失／空／畸形转发链及伪造归属不授予 LOCAL；
  代理后的 loopback 客户端仅视为 LAN，CLI token 仍仅允许直接 loopback。
  保留空转发头也识别为代理跳的防护。反向代理必须覆盖外部传入的地址头并准确传递来源；
  完全不携带代理头的代理请求与真正的本地直连无法区分，不应作为安全配置。
- `0003`：在日志模型名旁显示实际发往 Codex 上游的 priority（Fast）闪电及请求中
  明确发出的思考等级；普通、未知和未发送的请求不猜测等级，Fast 只代表请求意图，
  不保证上游实际提供或计费为 Fast。实时与持久化日志同样适用。
  Responses WS 的历史行按每轮提交给上游的帧记录这两个标记，不读客户端原始意图或响应回显，
  未提交的请求不显示标记，也不会沿用同一连接上一轮的值。
  WS 请求日志的 TTFT 记录每轮实测的首输出时间；未观察到输出时留空，不以总耗时替代。
  日志表格在「请求协议」前标出客户端到 OmniRoute 的 `HTTP`、`SSE` 或 `WS`；
  无法判定传输方式的旧记录不显示标签。
  详情页只提示真实 HTTP 状态码的差异；Responses 的 `completed` 等生成状态不作为 HTTP 状态码。
  恢复显式 `reasoning_effort: null` 不回退到嵌套字段、不换行及描述性无障碍标签；
  对已确认对应的实时／持久化日志恢复持久化行优先，保留代际关联，避免隐藏真正的新重试。
  旧 fork.6 的 `213_call_logs_requested_service_tier` 会先保留为
  `legacy-213-call_logs_requested_service_tier`，官方 213 再补齐
  `api_keys.preferred_connections`；226 补齐 `call_logs.requested_service_tier`。
  已运行 fork.1、226 已登记的数据库也会修复 213 账本冲突，保留两列及其值；
  不要手动删除迁移账本或跳过启动前备份。
- `0004`：Neon、Hydrogen 使用 Gemini 配额。账号上报独立 Argon 周窗口时，Argon
  与 Gemini 分开判断耗尽和冷却；确认共享时，按请求模型的窗口和共享额度判断，
  不用另一个模型已耗尽的专属额度剔除仍可用的候选。重启不因历史窗口恢复已退役的独立池。
  禁用 Argon 不等于禁用全部 Gemini 4。额度刷新保留同时修改的连接设置和冷却；
  来源不明的旧 `gemini-4*` 排除项仍保留，需要恢复 Neon/Hydrogen 时可手工移除。
- `0005`：后台每分钟检查本地额度缓存。若明确的 `resetAt` 已到期，且尚无到期后的额度记录，
  只刷新对应账号；获得新额度数据后立即使用该账号已配置的测试模型发送一条测试消息。
  未配置测试模型、连接停用或刷新失败时不发送；测试消息沿用现有提示词和付费模型限制，可能消耗额度。
  同账号同时到期的多个窗口合并处理，已处理的重置点不重试；原全量同步间隔保持不变。
- `0006`：下游 WS Close 不等待正在进行的请求准备或上游握手，即使待处理数据已达上限。
  关闭即丢弃尚未处理的队列；正常 Close 前已提交的上游写入可在短时限内完成，
  下游关闭确认无需等待。下游协议关闭码不会妨碍上游清理；下游关闭后跳过尚未发起的握手，
  若握手已在进行，则关闭迟到的 socket，不发送请求帧。
  TCP 分段到达的大帧按已收到的数据扩容；等待派发的字节才占排队预算。WS 的 16 MiB
  限额按消息有效载荷计算，不把帧头、掩码或控制帧算作输入。内部 `prepare` 保留原始
  JSON 表示，避免合法输入仅因数字重新编码膨胀而被拒绝。内部桥接口默认允许 33 MiB，
  不提高 WS 或其他 API 限额。历史写入遇到 413 时只重试日志，省略过大的输入和输出详情，
  保留省略标记和用量，不重发模型请求。
  容器日志区分 `prepare`、`connect`、同步 `send`、异步 `upstream` 和 `history`，
  只输出受控的诊断字段。`history` 反映桥接请求失败，不代表 SQLite 已确认落盘。
  在尚未发送 `response.create` 时，已识别的瞬时网络错误、已关闭的新 socket，以及
  握手返回 408/500/502/503/504（未提供 `Retry-After`）可以在原账号、原出口静默重试。
  首次尝试不计入预算：准备阶段的代理解析和后续握手合计最多额外重试 5 次。
  握手重试限于首次握手开始后的 20 秒，不截短首次握手；迟到的 socket 关闭，不发送请求。
  非代理故障首次立即重试，连续失败后逐步退避。426、鉴权拒绝、证书错误不按瞬时错误重试。
  无法确定代理配置时不转为直连。
  明确的出口故障不写 Codex 账号冷却；确定未提交的代理故障每次等待 3 秒，沿原出口重试。
  预算耗尽时 WS 桥结束本轮，不主动降级；同一客户端的新请求不能抢在旧租约释放前入场。
  请求已提交且执行状态不明时不重放。
  仍有代理分配但没有可用成员时，WS 不改用直连。Codex HTTP 经显式代理发送后，
  若无法确认是否已送达，外层路由也不会换账号或换目标重发。即使 Codex 本身就是全局兜底模型，
  也返回这次发送的故障，不因 502 再次提交。影子目标的拒绝不会取消或覆盖主请求。
  空闲上游断开时立即关闭下游、释放租约，不给已完成的请求补记失败。每轮更新的
  `x-codex-turn-metadata` 不触发重连，也不把首次握手的 turn ID 填入后续请求；账号、授权或路由变化仍不复用旧 socket。
  上游被替换或因代理故障退役后，旧链增量不转发，交由客户端在新连接上重建输入。
  首帧明确拒绝请求且没有生成证据时，允许客户端修正请求并在原连接重试；
  网关不代为重发。`response.incomplete` 结束本轮，`interrupted` 不计入失败。
  握手前确定 WS 不可用时返回 HTTP 426；仅在读取模型后才能判定的 HTTP-only 路由，
  通过已建立的 WS 通知客户端，不保证客户端立即切换 HTTP。
  已提交请求遇到异步传输中断时，立即关闭下游，只记一次失败，不伪造模型失败帧，
  不重放、不主动降级到 HTTP。日志记录关闭码和提交状态，但不向客户端暴露原始关闭原因。
  同一上游 WS 从握手到关闭只持有一个账号名额；每轮重新执行鉴权、模型与账号策略，
  账号不再符合条件时结束会话，不把另一账号的请求发到旧 socket。
  同一租约中的健康代理池成员不会仅因轮询切换。代理解析重试不再次占用 API key
  请求次数，也不重新选择账号。重复终态不结束后续轮次，失败或取消的 `response.done`
  不记成功；延迟的 413 日志重试使用已完成轮次的请求快照。
  同一 WS 上重叠的 `response.create` 等待前一轮结束，不向正在生成的响应插入 409。
  空闲时原样转发同一响应的终态别名，不重复记账。
  新 WS 单独竞争名额。显式 `maxConcurrent: 0` 不限并发，未配置时上限为 1。
  Responses 续轮：启用详细日志的已认证请求可用 `previous_response_id` 和新的工具结果继续。
  已完成轮次的续接输入和输出保存在原有的调用日志详情文件里，不另写 SQLite 表。
  续接所需的 `encrypted_content` 保留上游原值，因此读取或导出这些详情也能取得它；
  应按完整对话内容保护日志目录和导出文件。关闭详细日志或启用 API key 的 `noLog` 不保存续接详情。
  已交付完整 `response.completed` 后客户端不必再等待 SSE 连接结束；终态交付前取消不保存为完整轮次。
  旧记录若只剩截断或脱敏后的副本、没有可用原文，仍返回 `previous_response_not_found`，不伪造历史。
  请求日志分别标出上一轮历史重建和本轮断流后的续写；重建历史不代表本轮成功或已有模型输出。
  Codex 明确拒绝图片输入时返回请求错误，不按 `STREAM_EARLY_EOF` 换账号重试。
  真正没有错误诊断的提前断流仍按原策略处理；透明重试若收到明确的图片 HTTP 400，
  则返回该次拒绝，不再因前一次断流重发请求。
- `0007`：Codex OAuth 向 `chatgpt.com/backend-api/codex/responses` 及其 `/compact`
  端点发送 HTTP POST 时，用 Zstd 压缩最终 JSON 请求体。直连和代理使用相同的压缩字节；
  不删减上下文，不改变 WebSocket、超时或重试策略。

官方 3.8.53 已包含 PR #18778 的内部重试 turn guard，继续沿用官方实现。
日志去重沿用官方的 attempt generation 与持久化关联机制，并补齐旧版持久化行优先和
旧格式同 ID 行的去重行为，不把不同代际的真实重试合并。
同域名的内外网分流解析不影响来源判断。Nginx 必须覆盖客户端传入的转发头，
路由器必须保留公网源地址；若公网请求被 SNAT 为内网地址，不能据此授予 LOCAL 权限。
补丁不重放已提交且结果不明的模型请求，不修改 Dockerfile、依赖安装或发布流程。
不部署、不重启线上服务。

### 已部署旧版 `0006` 的一次性清理

先备份数据卷，换用修正后的镜像，再从 Docker 宿主机执行以下命令（容器名按需替换）。
新安装无需执行。旧表中的快照不会回填到历史日志；仅靠那些快照续接的客户端需要重发完整历史。

```sh
docker exec -i omniroute node <<'NODE'
const { DatabaseSync } = require("node:sqlite");
const { realpathSync } = require("node:fs");
const { join } = require("node:path");
const db = new DatabaseSync(realpathSync(join(process.env.DATA_DIR || "/app/data", "storage.sqlite")));
try {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    BEGIN IMMEDIATE;
    DROP TRIGGER IF EXISTS trg_call_logs_delete_responses_replay_state;
    DROP TABLE IF EXISTS responses_replay_state;
    DELETE FROM _omniroute_migrations
      WHERE version = '20261202070000' AND name = 'responses_replay_state';
    COMMIT;
  `);
} finally {
  db.close();
}
NODE
```

该命令不删除 `call_logs` 或详情文件。删除表后 SQLite 可以重用空页，但数据库文件不一定立即变小。

`scripts/check/check-workflows.mjs` 的 scheduled guard 仅为精确文件名
`downstream-update.yml` 增加工具层兼容：该工作流只允许 `yooztech/OmniRoute`
仓库的 `schedule` 或 `workflow_dispatch` 事件，手动运行也不能绕过 owner 限制。
其他官方工作流仍要求原有官方仓库 guard；每日更新和工作流审计 gate 均保留，
不调整 baseline。这不是应用行为补丁，不进入 `patches/series`。

## 生成可构建的源码

要求安装 Node.js 和 Git；脚本仅使用 Node.js 标准库，不需要 `npm install`。
输出目录的父目录必须已经存在，输出目录本身必须不存在（空目录和符号链接也拒绝）：

```sh
node downstream/prepare.mjs --output /tmp/omniroute-source
```

脚本从配置的官方仓库抓取完整的 40 位 SHA，校验抓取结果并 detached checkout，
然后按 `patches/series` 的顺序使用 `git am` 应用邮件格式补丁。
应用时使用输出仓库内的本地 Git 身份，不要求维护者配置全局身份或签名。
成功后输出目录的 Git 工作区必须干净；stdout 是 JSON 元数据，Git 诊断写入 stderr。
元数据 `upstreamCommit` 是官方基线，`candidateCommit` 是应用全部补丁后的 Git HEAD；
空队列时两者相同。应用补丁关闭提交签名，并固定 committer 日期为补丁 author 日期，
避免仅因构建时间变化产生不同的候选 commit，便于记录同一基线和补丁队列的实际源码来源。
候选源码的 `git fetch` 失败后每隔 5 秒无限重试，可按 Ctrl+C 取消；其他步骤不会因此重试。
取消或其他步骤失败时返回非零并删除本次创建的输出，不会留下可误用的半成品。
已有输出始终不删除、不覆盖；重新运行请使用新的输出目录。

可以显式覆盖候选 commit（只接受完整 40 位 SHA，不接受 branch/tag/短 SHA）：

```sh
node downstream/prepare.mjs --output /tmp/omniroute-candidate --commit FULL_40_HEX_SHA
```

该参数不修改配置，也不证明候选 SHA 对应配置里的 tag；正式升级应同步更新配置的 tag 和 SHA。
`--config /absolute/path/config.json` 用于隔离测试或自定义配置，补丁从该配置同级的
`patches/series` 读取；默认配置始终相对脚本位置定位，不依赖当前工作目录。
相对补丁路径禁止 `..`、绝对路径、重复条目和指向补丁目录外的符号链接。
空行和以 `#` 开头的整行注释会忽略，其余每行是一个补丁文件名。

## 导出和维护补丁

在单独工作目录中，以配置里的官方 commit 为起点提交真实改动，再导出邮件补丁。
不要把下游工具、工作流或配置本身导入应用源码补丁：

```sh
git clone https://github.com/cheaper-inference/OmniRoute.git /tmp/omniroute-patch-work
git -C /tmp/omniroute-patch-work checkout --detach 191dce8d534ceb56c28a08e71381284a9a87838f
# 在此工作目录修改源码、添加相关自动化测试并提交。
git -C /tmp/omniroute-patch-work format-patch --output-directory /path/to/fork/downstream/patches 191dce8d534ceb56c28a08e71381284a9a87838f..HEAD
```

将需要应用的补丁文件名逐行加入 fork 的 `downstream/patches/series`，按依赖顺序排列。
仅把文件放进目录不会自动应用。提交补丁时记录原因及对应的官方 issue/PR；官方吸收后，
从 series 和目录同时移除已不需要的补丁，不保留兼容空补丁。
出现冲突应在补丁工作目录解决并重新导出，再用一个新的输出目录重新 prepare；不要忽略失败。

## 构建和发布镜像

本地构建需要 Docker Buildx。以下命令只构建，不推送：

```sh
node downstream/image.mjs --output /tmp/omniroute-image-source
```

`image.mjs` 使用 prepare 生成的干净官方源码作为 Docker build context，
使用该源码的根 `Dockerfile`，而不是直接构建 fork 工作区。
默认构建标准 `runner-base`，不扩展 browser/Bun 变体。
构建参数保持 `OMNIROUTE_USE_TURBOPACK=0`、`OMNIROUTE_BUILD_MEMORY_MB=12288`，
与固定官方基线的 Docker 发布流程使用的 12 GiB webpack 堆预算一致，而不是 Dockerfile 默认的 6 GiB。
此前 6 GiB 上限已导致 Next.js 编译报 `JavaScript heap out of memory`；该配置仅调整构建阶段，
不修改运行时堆。堆上限按进程生效，不是整个构建的总内存限制；构建器仍须为原生内存、
其他进程与系统预留余量。正式发布前应审核候选官方 Dockerfile 的 target 和构建参数契约。
默认平台为 `linux/amd64`，使用 `--load` 加载到本地 Docker；多架构构建必须显式 `--push`。

手动推送示例：

```sh
printf '%s' "$GHCR_TOKEN" | docker login ghcr.io --username yooztech --password-stdin
node downstream/image.mjs --output /tmp/omniroute-publish-source --push --platform linux/amd64,linux/arm64
```

本地 GHCR token 应具有目标 package 的写权限；不要提交 token。
GitHub Actions 仅在镜像发布 job 授予 `contents: read` 与 `packages: write`，
完整验证成功后使用仓库提供的 `GITHUB_TOKEN` 登录 `ghcr.io`，不依赖 Docker Hub 账号或凭据。
首次发布后还应检查 GHCR package 的可见性和仓库访问权限，不能假定镜像自动公开。
官方 Dockerfile 的基础镜像仍可能来自公共镜像仓库；GHCR 登录不保证消除其拉取限流。

镜像版本标签为 `3.8.53-fork.7` 和
`sha-191dce8d534c-fork.7`（随配置中的版本、commit、revision 更新），不发布 `latest`。
同时发布 `3.8.53-fork.7-<工具仓库HEAD前12位>` 来源标签；OCI revision label 记录工具仓库完整 HEAD，
额外 label 记录官方 SHA、tag 和补丁序列。应从已提交的工具和补丁构建，避免未提交内容缺少来源记录。
同一配置的版本标签可以被再次构建覆盖，因此部署时应锁定发布所得 digest，
并保留构建来源元数据。
多架构推送的目标为 `linux/amd64,linux/arm64`；不要把本地单平台构建当作多架构发布验证。

`.github/workflows/downstream-image.yml` 在 main 上的 downstream 文件或本工作流变更时运行，
也允许在 main 或受信任的维护分支 `downstream/patch-build` 手动触发；只有
`yooztech/OmniRoute` 的 main push 或这两个分支的手动发布 job 可获得 `packages: write`。
其他分支、其他仓库和所有 PR 均不能进入发布 job。PR 验证 job 仅有 `contents: read` 权限；
它与发布 job 共用 `downstream/validate/action.yml`：配置 Node.js 26 和 Buildx，运行下游工具测试、
prepare 固定候选源码，在候选源码执行 `npm ci` 和 `npm run test:coverage`，保留
statements、lines、functions、branches 四项各 60% 的覆盖率门禁，再通过 `image.mjs`
构建并本地加载 amd64 镜像，执行容器实际的 Docker HEALTHCHECK。复合 action 输出
`metadata-file`（镜像 JSON 元数据的绝对路径）；发布 job 验证通过后才登录 GHCR，
读取该文件直接推送同一冒烟镜像的三个本地标签，不重新构建镜像。
CI 默认发布 amd64；脚本支持的手动多架构发布是另一条显式操作路径，
不能据此声称 CI 已验证 arm64。工作流不自动部署生产环境。

## 本地一条命令完成补丁验证、构建和发布

入口是 `downstream/release.sh`，不是下面仅触发 Actions 的 `publish.mjs`。
它直接在当前机器执行全流程，不需要先合并 PR 或注册 GitHub 工作流。

前置条件：本地安装 nvm（`NVM_DIR` 或 `~/.nvm`），以及 Git、可访问的 Docker daemon 与 Docker Buildx。
包装脚本加载 nvm，优先使用本地已安装的 Node.js 24.15.0；仅在缺失时安装，然后选择该版本（含 npm）。安装或选择失败时停止，不使用 PATH 中的其他 Node。
容器和 CI 的 Node.js 26 配置不变。还需要足够的构建内存（镜像构建使用 6144 MB 的 Node 堆配置，与上游默认一致）。浏览器、外部服务等
额外测试前提仅由具体 patch 的验证命令决定，不再默认安装 Chromium 或运行上游全量测试。
本地推送还需要 Skopeo（例如 Debian／Ubuntu 的 `skopeo` 包），以及通过 Unix socket 连接的 Docker daemon。
发布账号的 GitHub token 必须有目标 GHCR package 的写权限；不需要 Docker Hub 账号。

在 Bash 中安全读取 token，然后执行完整发布：

```sh
read -rsp 'GHCR token: ' GHCR_TOKEN; printf '\n'
export GHCR_TOKEN
export GHCR_USERNAME=yooztech
bash downstream/release.sh
```

包装脚本自动创建唯一的临时工作目录，并使用其中尚不存在的 `output` 路径。
成功、失败以及收到 SIGINT／SIGTERM 后，都会等待发布子进程退出再删除本次临时工作目录，
包括源码、`node_modules` 和构建产物；只在临时目录外保留小型 `.log` 与已生成的 `.image.json`。
控制台打印这些诊断文件的保留位置。SIGKILL 或掉电不能运行退出清理，异常残留需确认无活动任务后手动处理。
`GHCR_USERNAME` 可省略，默认取配置中镜像仓库的 owner。token 只通过 stdin 交给
`skopeo login --password-stdin`，不放入命令参数、元数据或待测试源码的环境。
临时登录文件仅用于本次推送，推送结束后移除。
使用后可执行 `unset GHCR_TOKEN` 清除当前 shell 中的变量。

顺序固定，验证或推送失败均非零退出，不继续发布：

1. 运行下游工具测试，读取固定官方 SHA 与 `patches/series`。
2. 在 `<output>/source` 检出该 SHA，按顺序 `git am` 应用补丁；只 prepare 一次。
3. 校验配置旁 `patches/tests.json`，要求每个实际 patch 均声明回归测试和相关模块测试。
   缺少映射、空测试集合、重复名称、无效命令或已不在 series 中的过期映射均阻止发布。
4. 有 patch 时，在同一候选源码内执行一次 `npm ci`，然后依次执行清单中的测试命令；
   **没有 patch 时不安装候选测试依赖，也不运行候选应用测试**。
5. 从同一候选目录构建一次 `linux/amd64` 镜像并加载到本地 Docker。
6. 启动该镜像 ID 对应的容器，验证健康状态和最小 HTTP 服务冒烟；失败即停止。
7. 仅在验证成功后登录 GHCR，从本次专用本地镜像推送三个标签；不重新构建，不创建本地发布标签，不发布 `latest`。
8. 三个标签全部推送成功后移除本次专用本地镜像引用。清理失败只告警，不改变已成功发布的结果。

这是**官方基线 + 补丁范围验证**，不是全项目测试通过的声明。每个补丁必须同时提供
回归测试和相关模块测试；共享组件、鉴权或迁移变更应显式扩大相关测试集合。
本地发布不默认运行 `test:coverage`、`test:all` 或整个 integration 套件，也不生成全项目
覆盖率结论。PR/CI 现有全量测试与四项各 60% 的覆盖率门禁保持不变，不由此流程替代。

### 补丁验证清单

`patches/tests.json` 与对应 `config.json` 相邻的 `patches/series` 配套；空队列配置示例如下：

```json
{ "version": 1, "patches": {} }
```

加入补丁时，用 series 中的精确文件名作为键，为其提供 `regression` 和 `related` 两个
非空列表。每项为 `{ "name": "唯一测试名称", "argv": ["程序", "参数"], "env": {} }`；
`env` 可省略。`argv` 直接启动程序，不执行 shell 字符串或展开通配符，工作目录为候选源码。
Node 单测应带上项目既有的 tsx、polyfill 与 `tests/_setup/isolateDataDir.ts` 初始化参数。
例如可分别选择补丁新增回归测试文件和受影响模块的现有测试文件，而不是再调用整套 unit。

基础测试环境不继承 `INITIAL_PASSWORD`、`DATA_DIR`、`NODE_V8_COVERAGE` 或发布 token：
避免意外开启鉴权、让单测进程共享数据库或继承外层覆盖率采集。integration 等测试需要
初始密码或其他前提时，由该条测试的 `env` 显式指定；不要放入真实凭据。测试配置属于
受信任的维护代码，不能用 `echo` 等空操作冒充验证，测试本身应验证真实行为。
任一命令失败即停止构建与发布；元数据记录实际执行范围和结果，不把未运行项记为通过。

`3.8.53-fork.6` 将补丁 `0003` 的 `call_logs_requested_service_tier` 迁移改为 UTC 编号
`20261120120000`。启动时仅归档同名的历史 `213` / `226` 账本条目，不改动已有列值，
也不占用官方 `213` / `226`。本版仍固定在 `v3.8.53`。

补丁 `0007` 对齐 Codex CLI 的 HTTP 请求压缩：默认仅压缩发往
`https://chatgpt.com/backend-api/codex/responses` 的 Codex OAuth POST 请求体，
不压缩旧 `/responses/compact`；可设 `OMNIROUTE_CODEX_REQUEST_COMPRESSION=false` 关闭。

#### fork.3 恢复验证（2026-11-09）

唯一目标是恢复 fork.6 升级时丢失的行为，不删除既有功能或放宽安全边界。
`node downstream/prepare.mjs --output /tmp/omniroute-restore-20261109-r3-deliver`
已从固定官方 SHA 干净、按序应用三个最终补丁，候选提交为
`2bdae4fac9fe136185bcbcb801e9a7a1fdf08863`。

在该候选中实际逐条运行 `patches/tests.json` 的全部七条命令，结果如下；
完整 argv、环境与测试文件以该清单为准，未调用完整项目套件：

| 清单命令                                         | 通过测试数 |
| ------------------------------------------------ | ---------: |
| `codex-cooldown-switch-regression`               |         66 |
| `codex-headroom-and-existing-cooling-opt-out`    |          6 |
| `private-proxy-empty-hop-regression`             |         17 |
| `trusted-proxy-authz-and-client-address`         |        109 |
| `request-intent-and-legacy-migration-regression` |         30 |
| `request-intent-badges-ui-regression`            |          2 |
| `request-intent-log-lifecycle-related`           |         47 |

合计 277 项通过，最终无失败、取消或跳过。修复前的 fork.2 候选中，新增的数据库
保护回归有 10 项失败，日志优先级／去重／null 优先级有 3 项失败，真实 HTTP 内网
授权用例仍被 LOCAL_ONLY 拒绝；同样的行为断言在最终补丁下通过。
初轮验证还发现真实额度测试的准备数据没有标明额度耗尽，现已显式标记，保留原断言；
HTTP 测试补齐独立密钥前提。验证环境缺少新版固定的字体／Radix 等依赖，已仅在临时目录
按固定版本补齐，未改项目依赖或锁文件。临时冒烟入口移至候选根目录后使用正确的本机模块解析。

额外完成真实 HTTP 签章到管理策略冒烟：连接韧性接口的 LAN 来源通过，公网／畸形／
空转发被拒，代理 CLI token 不获本地特权；真实 SQLite 冒烟验证最新 DB 开关、fallback
抑制、quota reset／明确额度耗尽、清除和重新启用冷却。Chromium 在 390px 视口验证实际
RequestLoggerV2 与应用 CSS：Fast 是可访问的 SVG 闪电而非文字 bolt，思考等级不换行，
显式 null 不显示嵌套等级。完整 Next 开发预览曾遇到编译／导航问题，改用隔离的实际组件
Vite 预览完成视觉验证；临时服务和脚手架已清理。

未运行 `test:coverage`、`test:all`，未构建或发布镜像，未部署或重启线上服务。

只测试并构建、不上传时省略 `--push`，不需要 token：

```sh
node downstream/release.mjs --output /tmp/omniroute-validate
```

可用 `--config /absolute/path/config.json` 指定另一份固定版本和补丁队列。
直接调用 `release.mjs --output` 时，显式指定的工作目录仍保留用于核查源码、测试结果和
`<output>/image.json`；这与一键包装脚本自动清理的临时目录不同，核查结束后由调用方删除。
元数据记录官方与候选 SHA、patch 列表、实际测试命令及结果、镜像 ID 与冒烟状态。
发布中断会终止正在运行的命令及其子进程组；脚本只删除自己启动的冒烟容器，
不部署、不重启线上服务。只有所有标签都推送成功才声明完整发布成功；
多标签推送不是原子事务，推送失败或部分成功时保留本次专用镜像供排查；
元数据记录其 `localTag`、成功推送的 `pushedTags` 和 `localImageCleanup` 状态。
不会清理历史镜像、其他批次、其他容器、卷或全局构建缓存。不加 `--push` 时仍保留验证镜像。
此入口只验证和发布 amd64；不能将它当作 arm64 或多架构验证。

### 在 Paseo 中运行

仓库根目录的 `paseo.json` 只提供一个 `release` 入口。在工作区 Scripts 面板点一次：

**下游工具测试 → 检出官方版本并应用补丁 → 补丁回归与相关测试
→ 构建镜像 → 容器健康与 HTTP 冒烟 → 登录 GHCR → 推送发布。**

无需分别启动测试、构建或发布任务。默认通过 `gh auth token --hostname github.com`
复用已登录 GitHub CLI 的凭据，并通过 `gh api user` 获取登录用户名，不再提示手填 token。
显式提供的 `GHCR_TOKEN` / `GHCR_USERNAME` 仍优先使用。凭据不写入配置或日志。
GitHub 登录不等于有 GHCR 写权限；OAuth 登录缺少 scope 时，可执行
`gh auth refresh --hostname github.com --scopes write:packages` 后重试。目标 package 的访问权限
及组织 SSO 限制仍需满足。验证失败不会继续发布；发布后的清理告警不影响推送结果。

每次运行自动生成带时间和进程 ID 的独立临时输出路径，避免复用已存在的候选目录。
启动时会显示工作目录和相邻的 `.log` 文件路径，构建与发布的 stdout/stderr 都写入该日志。
发布失败时显示原始非零退出码，并在交互终端等待按 Enter 后才关闭，方便检查错误；
成功不额外等待。非交互调用不等待输入，仍以原始失败码退出，不会将失败伪装为成功。
若通过环境提供凭据，变量必须对 Paseo 启动的脚本进程可见；在另一个终端中执行
`export` 不会改变已运行 daemon 的环境。使用 gh 凭据时用户名默认取该 GitHub 登录账号。
这是按需运行的普通脚本，没有自动启动、worktree setup、端口或常驻服务。
新建 worktree 应选择已经提交此配置的分支作为基线。

配置格式参见 [Paseo 工作区脚本文档](https://paseo.sh/docs/worktrees.md)。

镜像构建使用 Docker 官方 Buildx 插件调用 BuildKit；不是另一套 Docker daemon。
官方 Dockerfile 使用 `RUN --mount=type=cache`，因此需要支持这些语法的 BuildKit。
普通 `docker build` 在启用兼容 BuildKit 时也能构建；本脚本明确采用 `docker buildx build`。

## 通过 GitHub Actions 远程构建并上传

本地只需 Node.js、GitHub CLI `gh`，以及有权在 `yooztech/OmniRoute` 手动运行 Actions
的 GitHub 登录态（首次先运行 `gh auth login --hostname github.com`）。不需要本地 Docker，
也不需要本地 GHCR token；构建和上传使用 Actions runner 与发布 job 的 `GITHUB_TOKEN`。

**前置条件：先将 PR #1 合并到 main。** 当前 PR 尚未合并时，main 没有此工作流，
GitHub 不会注册它为可手动触发的工作流。脚本会先检查 main 上的工作流文件及启用状态，
缺失时明确提示先合并 PR #1 并非零退出，不会假装已经构建或发布。`--ref` 也不能绕过
GitHub 的默认分支注册要求；访问被拒绝同样会保留真实错误，请检查 gh 登录和仓库权限。
fork 中若 Actions/工作流被禁用，还需先在 GitHub Actions 设置中启用。

满足前置条件后，一条命令执行上文现有 CI 验证、构建、上传并等待结果：

```sh
node downstream/publish.mjs
```

默认发布 main。工作流已在 main 注册后，也可显式试跑受信任的同仓库维护分支
（该分支必须已推送且包含本版工作流）：

```sh
node downstream/publish.mjs --ref downstream/patch-build
```

仓库固定为 `yooztech/OmniRoute`，不接受任意仓库或分支；维护分支只有手动 dispatch
可发布，其 push 不会自动发布。该命令不会修改本地分支、提交、合并 PR、部署或重启服务。
它用独立 UUID `request_id` 触发工作流，并按 run-name、事件类型与分支精确匹配本次运行，
不会误跟随另一次发布。注册最多查找 25 次，间隔 5 秒（每次 gh API 调用另有 30 秒上限）；
未找到就非零退出并显示 request_id，便于先检查 Actions，避免盲目重复发布。
找到后运行 `gh run watch --exit-status`；排队或构建期间持续等待，失败、取消、下载失败
或无有效产物均非零退出，不输出成功声明。成功后显示本次 Actions URL 及实际成功推送的
GHCR 镜像标签：这些地址来自该次运行上传的 `downstream-publication/image.json` artifact，
不是根据本地配置推测。artifact 保留 30 天，标签仍遵循上文版本规则，**不发布 latest**。

`patches/series` 定义固定官方基线上的应用补丁。远程一键发布仍执行
完整候选 coverage 与实际容器 HEALTHCHECK；不会降低覆盖率门槛或绕过失败的 CI。

注意两组检查互不替代：fork 工作区的工作流/工具测试通过，不代表固定官方 SHA 的
候选测试通过。`prepare.mjs` 不会把 fork 工作区里的测试清理或调度检查器改动复制进
候选源码；只有 `patches/series` 内的应用补丁会进入构建上下文。官方基线自身若有
依赖漏洞、翻译状态漂移或测试失败，需要分别审核解决，不能靠放宽覆盖率门禁、
刷新无依据的翻译哈希或把失败标为成功来发布。没有完整覆盖率结果就不算验证通过。

## 升级流程

升级通过 PR 审核配置和补丁，不自动部署：

1. 在官方仓库确认候选 tag 实际指向的完整 commit；更新 `config.json` 的 `upstreamTag`、
   `upstreamCommit`，并根据发布内容调整 revision。
2. 检查官方已合并的修复，删除不再需要的补丁；对其余补丁重新基于候选 commit 导出。
3. 在不存在的新输出目录运行 prepare，审查冲突、最终 diff 和官方 Dockerfile 的构建契约。
4. 运行队列测试及项目要求的质量门禁，审核 PR 后再发布 GHCR 镜像。
5. 以 digest 记录通过验证的镜像；生产切换由维护者另外执行，本架构不连接或修改线上部署。

`node downstream/update-upstream.mjs` 可通过 GitHub API 查找最新稳定 release 并更新本地配置；
支持 `--config PATH`。仅在官方版本变化时重置 revision；此命令不部署，也不自动解决补丁冲突。
`.github/workflows/downstream-update.yml` 每天 06:23 UTC 或手动检查最新稳定 release，
读取更新脚本 JSON 输出的 `changed`；只有变更时才先调用同一完整验证复合 action，
通过工具测试、候选依赖安装、四项 60% 覆盖率门禁、本地 amd64 构建和实际容器 HEALTHCHECK 后，
再创建只修改配置的 PR。无变更时跳过验证与创建 PR，不推送镜像。
机器人 PR 的独立工作流可能需要维护者批准；使用 `GITHUB_TOKEN` 创建的 PR 通常不会触发其他工作流。
因此升级 job 在创建 PR 前主动完整验证，不依赖机器人 PR 事件是否触发。
合并到 main 后，发布 job 仍会重新执行完整验证，再推送该次验证过的同一镜像。
仓库设置需允许 GitHub Actions 创建 Pull Request，升级工作流还需 `contents: write` 和
`pull-requests: write`。若仓库限制 `GITHUB_TOKEN` 创建 PR，应由维护者调整仓库权限后再使用自动升级。
镜像发布工作流和升级工作流分离；PR 中的候选更新不是自动生产部署。

本地队列测试使用临时 Git 仓库，不访问官方仓库，也不验证实际镜像：

```sh
node --test downstream/prepare.test.mjs
```

测试覆盖真实补丁改变输出行为、按序应用、失败清理、路径逃逸拒绝、固定 SHA 和拒绝覆盖。
它不能代替真实候选源码构建、项目测试或多架构运行验证。
