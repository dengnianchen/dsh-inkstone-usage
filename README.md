# dsh-inkstone-usage

端砚墨点用量：在 DSH 输入框下方常驻一枚浮标，显示书生·端砚（Intern InkStone）的**墨点余额**与 **5 小时 / 7 天窗口用量**；按间隔把平台查询结果**合并进本地镜像**，因此其它机器、其它客户端消耗的墨点也会体现在这里。

> 墨点是服务端按账号扣减的，本地 DSH 账本只知道「这台机器做了什么」，回答不了「5 小时窗口还剩多少」。所以这个插件的核心不是读本地日志，而是**定期把平台结果落在本地**。

## 功能

- **常驻浮标**：`墨点 1,234 · 5h 32% · 7d 61%`，健康状态用一个点表示（已同步 / 同步失败 / 登录态失效 / 未配置）。
- **全局看板**：左侧栏「全局面板」里的**墨点用量**入口，打开是整页看板：
  - 剩余 / 今日墨点 / 今日请求 / 今日 Token 四张指标卡；
  - **模型墨点趋势**堆叠面积图，支持 今天 / 24 小时 / 48 小时 / 7 / 14 / 30 天切换（前三档按小时分桶），按模型分层；
  - **模型用量分布**：左侧环形占比图 + 右侧吞吐量横条排名（输出 token / 耗时），下方统计表（请求数、输入/输出 Token、墨点、平均耗时、Tokens/s、墨点/请求，含总计行）；
  - 限速窗口（无窗口的账号直接说明）、墨点包表；
  - **TPM / RPM**：按分钟统计的 token 与请求速率柱状图，用水平虚线标出平台限额（含 90% / 70% 参考线），支持 30 分钟 / 1 小时 / 6 小时窗口；长窗口取区间内最忙的一分钟，不做平均，避免掩盖逼近限额的时刻；
  - **用量明细**表：时间、模型、Key、输入/输出/缓存 Token、墨点、耗时、状态；按模型和状态筛选，分页（每页 20 条），时间窗口跟随上面的天数切换；
  - **同步历史**：最近 8 次同步的时间、耗时、全量/增量、各接口结果。
- **展开面板**：剩余墨点、墨点包数量、5h 与 7d 窗口进度条（含重置倒计时）、今日墨点 / 请求数 / Token、近 7 天柱状图、最近 4 条请求。
- **本地镜像（唯一读源）**：同步时把平台的余额、窗口、墨点包、每日汇总，以及**整个窗口的请求记录**落进 `state.json` 与 `logs.jsonl`；看板的每一张图、每一页明细都只查本地，从不直连平台。
  - 打开看板、切时间段、翻页、筛选都是**毫秒级**本地查询；
  - token 过期或断网时，历史数据照常可看；
  - 平台接口只被后台同步调用，`rpm_limit` 不受看板操作影响。
- **远端合并**：快轮询 60s（余额 + 窗口），慢轮询 5min（汇总 + 明细 + 墨点包 + 请求记录）。一次 range 查询就带回平台自己的 `daily_usage` 按日序列，所以补历史不需要逐天打接口。
- **两种调度**：默认由宿主进程自己定时（`schedule: host`）；也可以交给系统 cron（`schedule: cron`），由 `bin/sync.mjs` 每 5 分钟跑一次，宿主只做一次启动同步，之后从磁盘读取 cron 写入的结果。
- **凭据安全**：uaa-token 存在 DSH 凭据库（`ctx.credentials`），不写进配置文件；每次请求重新解析，换 token 立即生效。

## 安装

```sh
dsh plugin --profile web install github:dengnianchen/dsh-inkstone-usage#v0.1.0-alpha.7
```

或在 Web GUI 的 **Plugins** 页添加。首次安装后需要重启宿主（新包名）。

## 配置

首次使用：展开浮标 → 粘贴 `uaa-token` → 保存并同步。

token 取法：登录 <https://discovery.intern-ai.org.cn> 后打开 DevTools → Application → Local Storage → 键 `uaa-token`。

也可以直接写进 DSH 凭据库或环境变量（环境变量名默认 `INKSTONE_UAA_TOKEN`）。其余参数在 `cordis.patch.yml` 的 `config` 里改：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `baseUrl` | `https://discovery.intern-ai.org.cn` | 控制台与接口同源地址 |
| `tokenRef` | `INKSTONE_UAA_TOKEN` | 凭据引用名（同时是环境变量名） |
| `refreshMs` | `60000` | 余额 / 窗口轮询间隔 |
| `summaryRefreshMs` | `300000` | 汇总 + 明细轮询间隔 |
| `historyDays` | `14` | 看板默认时间跨度与 summary 区间（7–31 天）；**不影响本地记录留存** |
| `schedule` | `host` | `host` 宿主自轮询；`cron` 交给系统 cron（见下） |
| `dataDir` | `<DSH_HOME>/inkstone-usage` | 镜像目录 |
| `timeoutMs` | `12000` | 单请求超时 |
| `enabled` | `true` | `false` 暂停轮询 |

## 数据流

```
        ┌─────────────── 后台同步（宿主定时 或 系统 cron）───────────────┐
        │                                                              │
端砚 API ──► credits/balance ──► state.json  (余额 / 窗口 / 墨点包)
        ├─► usage/summary   ──► state.json  (今日 / 区间 / 按日序列)
        └─► usage/logs      ──► logs.jsonl  (整窗口请求记录，按 request_id 去重)
                                                              │
                             ┌────────────────────────────────┘
                             ▼
                    看板 / 浮标（只读本地）
                    趋势 · 模型分布 · 明细分页 · 筛选 · 同步历史
```

**本地记录无保留期上限**——和原工具一样，同步下来的请求记录会一直留着。平台只保留几天，`logs.jsonl` 才是长期账本。

填库是增量的：首次运行把平台还能查到的全部翻完（本机 18 页 ≈ 6 秒），之后从第 1 页往下翻、**遇到整页都是已知 `request_id` 就停**，所以 5 分钟一次的 cron 通常只翻 1 页（≈0.6 秒）。

写入方式是**追加**而非重写：一次同步只把新增记录 append 到文件末尾，稳态开销是几百字节而不是整个语料库。平台修正过的记录（同一 `request_id` 状态从 FAILED 变 SUCCEEDED）会再写一遍，当重复行累积到一定量时自动 `compact()` 重写一次去重。

以本机 14 天、1702 条记录为例：`logs.jsonl` 约 500 KB，看板各类查询 0–2 ms。按每月约 3.5 万条估算，一年约 25 MB；启动时全量载入内存约需 1–2 秒（一次性）。

## 定时同步（cron）

想让系统而不是 DSH 进程来驱动同步，把配置改成 `schedule: cron`，然后加一条 crontab：

```sh
# 1) 查插件的实际安装路径
readlink -f ~/.dsh/profiles/web/node_modules/@dyapple/dsh-inkstone-usage

# 2) 先手工跑一次，确认能读到凭据
DSH_HOME=$HOME/.dsh node <上面的路径>/bin/sync.mjs

# 3) 每 5 分钟一次
crontab -e
*/5 * * * * /usr/bin/env node <上面的路径>/bin/sync.mjs --quiet >> ~/.dsh/inkstone-usage/sync.log 2>&1
```

`bin/sync.mjs` 与宿主用的是同一个同步内核（`lib/sync.mjs`），所以两边谁写 `state.json` 都遵守同一套合并规则；宿主的 `/state` 接口会比对文件 mtime，发现 cron 写过就重新读取。退出码：`0` 成功、`1` 同步失败、`2` 没有可用 token。

参数：`--data-dir` `--base-url` `--token-ref` `--history-days` `--quiet` `--json`。

## 用到的平台接口

与网页控制台完全同源，鉴权头 `Authorization: Bearer <uaa-token>`：

| 接口 | 用途 |
| --- | --- |
| `GET /api/tokenplan/v1/credits/balance` | `available_credits`（即网页「我的墨点」）、`active_package_count`、`usage_windows["5h"/"7d"]`、`rpm_limit` / `tpm_limit`（TPM·RPM 图里的限额线） |
| `GET /api/tokenplan/v1/credits/packages?status=all&page=1&page_size=50` | 墨点包 |
| `GET /api/tokenplan/v1/usage/summary?start_date&end_date` | 数字在 `summary` 里（`consumed_credits`、`total_tokens`、`request_count`、各类 token），按日序列在 `daily_usage` 里 |
| `GET /api/tokenplan/v1/usage/logs?...&page=1&page_size=20` | 请求明细（`deducted_credits`、ISO 格式 `created_at`；**page_size 只能是 20/50/100**），支持 `model` / `status` / `start_date` / `end_date` 筛选与分页 |

`usage/summary` 还支持 `model=<名称>` 过滤：按模型的时间序列就是「先取一次不带 model 的 `model_credit_rank` 得到模型列表，再对每个模型各查一次」。

模型的平均耗时与 Tokens/s 只能从请求行算：`usage/summary` 不返回任何计时字段，所以这两列基于最近 300 条请求抽样，表头会注明样本量。「今天」的小时视图同理——平台没有小时级序列（`granularity` 参数被静默忽略），由当天的请求行按小时累加得到。

**这些是控制台内部接口，没有公开文档，字段可能随前端改版变化。** 插件对每个字段都做了多候选读取和缺省降级：读不到就显示 `—`，不会白屏；`state.debug` 里保留了各接口返回的 key 列表，便于改版后排查。

另外控制台的 OPTIONS 预检返回 405 且没有 CORS 头，所以**请求只能由宿主端发起**——浏览器端直连一定被拦，这也是这个插件必须有宿主半的原因。

## 数据与隐私

- 只读四个 `GET` 接口，不写平台任何数据（不领取免费墨点、不改预警阈值）。
- uaa-token 只发给 `baseUrl` 指向的端砚域名，存在 DSH 凭据库，不落日志、不进镜像文件。
- 镜像只存用量数字与模型名，`state.json` 位于 `dataDir`，删除即可重置。

## 已知限制

- 内部接口不受版本承诺；字段已按 2026-12-13 的真实返回对齐（见上表），改版后靠 `state.debug` 里各接口的 key 列表定位。
- 页面每 20s 读一次本地镜像；真正的平台轮询在宿主，关掉页面不影响镜像更新。
- 平台接口只提供**日粒度**（`granularity` 之类参数会被静默忽略），但本地记录带逐条时间戳，所以「今天 / 24 小时 / 48 小时」是按小时从本地记录聚合的，不受平台粒度限制；更细的分钟级没有做，因为看板不需要且会显著增加点数。
- 平台保留的请求历史有限（本机实测约 4 天）；更早的记录只存在于本地 `logs.jsonl`，删除该文件即永久丢失那部分（这是本地账本而非缓存）。
- 本地记录不设上限，因此 `logs.jsonl` 会随使用时长增长；全量载入内存，一年量级约 25 MB / 1–2 秒载入。
- `summary.request_count` 是**成功请求**口径，而 `logs.jsonl` 含失败请求；模型表的「请求数」用前者，耗时与 Tokens/s 用窗口内全部记录，悬停可看两者的差值。
- 5h/7d 之外的时间窗口（如平台日后新增）需要在 `WINDOW_KEYS` 里补。

## 变更

- `0.1.0-alpha.7` — 新增 TPM / RPM 柱状图，用水平虚线标出平台限额；长窗口按"区间内最忙一分钟"聚合而非平均。
- `0.1.0-alpha.6` — 新增「24 小时 / 48 小时」滚动窗口（按小时分桶）；修正小时分桶跨天时的键冲突（`20` 曾把昨天与今天合并），x 轴在日界改显日期。
- `0.1.0-alpha.5` — 本地请求记录不再有保留期上限（对齐原工具）；写入改为增量 append + 自动 compact，同步窗口改为"追到平台最早一条"，不再受 `historyDays` 限制。
- `0.1.0-alpha.4` — 看板改为纯本地读：新增 `logs.jsonl` 请求记录库，同步时增量落库，趋势/模型分布/明细分页筛选全部查本地（3.7s → 1–2ms），token 失效不再影响查看历史。
- `0.1.0-alpha.3` — 模型用量分布补上右侧吞吐量横条图（与原工具的双图布局一致）。
- `0.1.0-alpha.2` — 看板对齐原工具：堆叠面积趋势图、今天（小时）/7/14/30 天切换、模型用量分布环形图与统计表、明细表补充输入/输出/缓存 Token 列、同步历史。
- `0.1.0-alpha.1` — 首个版本：宿主轮询与本地镜像合并、输入框浮标、展开面板、凭据录入、近 7 天柱状图与最近请求；左侧栏全局看板；`bin/sync.mjs` 支持系统 cron 驱动。