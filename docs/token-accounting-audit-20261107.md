# TokenWidget 用量账本修复审计（2026-11-07）

本文件记录已落地的修复，不是方案。工作区没有 Git。近期改动按文件修改时间和修复前备份判断。未读 `.cursor-task-20261107`。未执行 git init、clone、commit、push 或 PR。未改用户凭据，未打开第三方内部数据库，未改原始日志。未停止或重启用户进程，未启动 Electron。

## 调查结论

修复前今日格（`qoder-today`）只加 Cursor Dashboard 当日聚合和 Qoder 日志。热力图走另一套读取：cc-switch、Codex transcript、Opencode、Zed，窗口约 5 个月。Qoder 与 Cursor 不进热力图。累计只是这 5 个月的和。Codex 把 transcript 尾部 16KB 里的累计 `total_tokens` 取最大值，整段算到文件 mtime。日界用本机 `Date` 本地日历和 SQLite `localtime`。

本机当前时区是 `Asia/Shanghai`（`Intl.DateTimeFormat().resolvedOptions().timeZone`）。默认日界仍显式固定为上海，不跟随以后的系统时区变化。

公开仓库于 2026-11-07 用 `Invoke-WebRequest` 读取，HTTP 200，没有登录错误。更早的 WebSearch / WebFetch 被拒绝，没有再用它们。

| 来源 | 仓库 | 本次核对的版本 |
| --- | --- | --- |
| token-monitor | https://github.com/Javis603/token-monitor | 最新 release `v0.87.0`，发布于 2026-11-06T03:41:37Z，标签提交 `b3dd5e25bd9ab89620eb6380c863e335d8b8751e`（2026-11-06T03:11:28Z，`chore: release v0.87.0`）。HEAD `5db133fb722b32f6e48093fe1990b3f08649ecac`（2026-11-07T03:39:22Z，`feat(clients): track Prime Agent and Jcode usage (#1390)`）。`localDayKey` 在 v0.87.0 的 `src/shared/history.js` 仍是操作系统本地日历，没有照抄。 |
| tokscale（token-monitor 的扫描器，不是 cc-switch） | 上游 https://github.com/junhoyeo/tokscale ；fork https://github.com/Javis603/tokscale | 清单 `scripts/vendor/tokscale.json`：commit `f4abd5820a4d8381a3db61f27d3a6f049cb86968`，release tag `token-monitor-f4abd582`，`baseVersion` `4.21.0`。token-monitor 不读 `cc-switch.db`。 |
| cc-switch | https://github.com/farion1231/cc-switch | 最新 release `v4.0.26`，名称 `CC Switch v4.0.26`，发布于 2026-11-05T15:25:55Z，标签提交 `f621d4216189ef06bcc6acd3588c84937b9794e1`（2026-11-05T14:47:54Z）。官方站点 ccswitch.io。这不是 token-monitor 的子模块。 |

公式原文：

- https://github.com/farion1231/cc-switch/blob/v4.0.26/src-tauri/src/services/sql_helpers.rs
- https://github.com/farion1231/cc-switch/blob/v4.0.26/src-tauri/src/services/usage_stats.rs
- https://github.com/Javis603/token-monitor/blob/v0.87.0/src/shared/history.js
- https://github.com/Javis603/token-monitor/blob/v0.87.0/src/electron/renderer/toolDetails.js
- https://github.com/Javis603/token-monitor/blob/v0.87.0/src/shared/providers/codex/localUsage.js
- https://github.com/Javis603/token-monitor/releases/tag/v0.87.0
- https://github.com/farion1231/cc-switch/releases/tag/v4.0.26

本地只读摘录在 `.tm-research/`，以及 `%TEMP%\tokenwidget-audit-src\` 下的 `sql_helpers.rs`（9073 字节）和 `usage_stats.rs`（234948 字节）。Widget 运行时不加载这些文件。

## 统一公式

今日、热力图窗口、lifetime 都由 `token-ledger.js` 的 `buildUsage` 生成。窗口是 5 个公历月：以配置时区的今天为终点，`shiftCivilMonths(today, -(5-1))` 为起点。界面标题仍是「近 5 个月总用量」，英雄数字是窗口合计。`lifetime` 是账本里全部已见到的天数，单独字段，不改标题。

`today` 等于今天这个日键的格子。`bySource` 是同一天按来源拆开的数，相加等于 `today`。

日界：`token-time.js`。优先级是调用参数、`TOKEN_WIDGET_TIMEZONE`、项目 `usage-config.json` 的 `timezone`、再 `%USERPROFILE%\.codex-usage-tracker.json` 的 `timezone`，最后 `Asia/Shanghai`。非法时区名回落到上海并置 `fallback`。用户的 `usage-config.json` 没有 `timezone` 字段，因此实际日界是上海 0 点。示例配置写了该字段，没有改用户配置。

### cc-switch v4.0.26

`CACHE_INCLUSIVE` 应用：`codex`、`gemini`、`grokbuild`。语义常量 0 legacy、1 total、2 fresh。

- semantics 2：fresh input = `input_tokens`
- semantics 1 且应用属于 inclusive 且 `input >= cache_read + cache_creation`：fresh = input − read − creation
- semantics 0 且应用属于 inclusive 且 `input >= cache_read`：fresh = input − read
- 其余：fresh = input

真实总量 = fresh + output + cache_creation + cache_read。命中分母 = fresh + cache_creation + cache_read，分子 = cache_read。没有 reasoning 列。reasoning 只有被上游折进 `output_tokens` 时才会计入。

会话导入去重对应 `effective_usage_log_filter`：`session_log` / `codex_session` / `gemini_session` / `opencode_session` 在 600 秒内遇到成功代理行（status 200–299；缺 status 列时视为可匹配，因为旧库回退没有该列），且原始 `input`、`output`、`cache_read` 相同，并满足 `cache_creation` 的两条例外，则丢掉会话行、保留代理行。`claude-desktop` 只和会话侧的 `claude` 互认。模型比较：两边规范化后相等，或任一侧为 `unknown`；只有 `codex` + `codex_session` 才允许用代理 `request_model` 对上会话模型。空模型与空模型相等，不再把任意空模型当成通配。

请求 id 相同的行只计一次。同一文件重放、改名副本靠事件 id 去掉。

Rollup 的 `date` 是 cc-switch 写入时的操作系统公历日。明细日志新于本地午夜截止点的日子保留明细；已滚动的日子以 rollup 为完整日。同一天、同一应用不把明细和 rollup 相加：只有 rollup 就用 rollup；rollup 大于明细则改用 rollup 并标近似；明细大于或等于 rollup 则保留明细，不相等时标近似。操作系统时区与配置时区不同时，rollup 日标 `rollup-date-is-os-local`。

### 各来源的缓存、reasoning 与近似

| 来源 | 缓存 | reasoning | 近似 |
| --- | --- | --- | --- |
| cc-switch 其余应用（含 Claude） | 计入。口径见上 | 无独立列，`not-separated` | 明细与 rollup 冲突、时区与 rollup 日不一致、schema 回退时标出 |
| Codex transcript | `total_token_usage.total_tokens` 的增量；`cached_input_tokens` 已在总量内，不再加一次。miss = max(0, input 增量 − cached 增量) | 不另加。`reasoning_output_tokens` 若存在，已在 total 内 | 计数器下降视为重置并计入新值。文件名前缀被截断时，第一帧只作基线，不当成从 0 起的增量。同一 session UUID 的副本合并。没有任何带时间的快照时，才把最终总量放到 mtime 并标 `untimed-cumulative-on-mtime` |
| Opencode | 会话计数是互斥项之和：input + output + reasoning + cache_read + cache_write | `tokens_reasoning` 计入 | 快照落在 `time_created`。请求行能覆盖会话时用请求；快照更大则把差额标近似补上；请求更大则保留请求并标近似。对不上会话 id 的快照保持近似 |
| Zed | 除 `total_tokens` 外的 `*_tokens` 相加，cache 只计一次 | 有 `reasoning_*tokens` 就计入；没有不能证明总量不含 reasoning | 连续累计读数取增量，下降视为重置。整天落在 `updated_at`，该日一律近似 |
| Qoder | Anthropic inclusive：`input_tokens` 已含 cache read，只再加 cache creation | 仅当事件有 `reasoning_tokens` 或 `reasoning_output_tokens` 时加入 | 按文件名和事件 id/哈希去重，改名副本和重放行只计一次。缺字段标 partial |
| Cursor | Dashboard 四项互斥相加：input + output + cacheRead + cacheWrite | 本客户端的 `GetAggregatedUsageEvents` 没有 reasoning 字段 | 只计入接口实际返回的那个公历日，不编造其他日期。历史因此不完整；这不等于把每一格都标成近似。`cursorPartial` 单独为真 |

本机日志与 cc-switch 代理（codex、opencode、qoder、zed）：600 秒内 token 数相同的行只保留本机侧，未匹配的代理行保留。两边都有、但没有任何一行对上时，保留较大的一边，并写 `unmatched-overlap-kept-max`。这避免整日翻倍，也避免一次精确匹配之后丢掉其余独有行。

跨来源的命中率定义不同，合并命中率标为近似。

旧账本不是 version 2 / parserVersion 2 的整份丢弃，不把 v1 的日合计加进来。磁盘缓存是 `.cache/usage-ledger.json`，键为文件 size、mtime 和 parserVersion。测试设置 `TOKEN_WIDGET_ISOLATED=1`，不传 fixture 时抛出 `TOKEN_WIDGET_ISOLATED refuses default home paths`，不会打开用户的 `~/.cc-switch`、`~/.codex`、`~/.qoder`、Zed 或 Opencode 数据库。生产读取仍是只读。

## 备份与还原校验

业务改动之前完成。备份在项目外：

- 备份：`D:\Code\codexlab\CodexUsageTracker\TokenWidget-repair-backup-20261107-125627`
- 还原演练：`D:\Code\codexlab\CodexUsageTracker\TokenWidget-repair-restore-check-20261107-125627`
- 清单：备份目录 `SHA256SUMS.txt`，创建时间 `2026-11-07T12:56:27.1569903+08:00`
- 还原核对时间 `2026-11-07T12:56:59.4102114+08:00`，`restore_mismatches=0`

第一次还原复制用了 `Copy-Item -LiteralPath` 加通配符，通配符没有展开，核对目录是空的，`Get-FileHash` 报 `PathNotFound`。随后删除空目录，改用会展开通配符的 `Copy-Item -Path` 再哈希。没有绕过权限。没有 permission denied。

| SHA256 | 字节 | 备份时 mtime | 文件 |
| --- | ---: | --- | --- |
| 0EDB63EB523B6E2D076F3A25731C717DCCC091F9ADBB0D22F8A82B99249CF022 | 41392 | 2026-11-07T10:18:57 | main.js |
| 5D57A203B2CBD558FE15E3A46BF88E62475C8E16A71D01F12C7992564114524A | 1201 | 2026-11-07T10:02:02 | preload.js |
| ADE405C86C1A9FB2334B977A7F4F1A53B96CF4B21D245B792BB619B9CCCDE33F | 18976 | 2026-11-03T12:05:36 | token-history.js |
| D0579442343E1C17E373C7D749A022430405ED99920B73EE57CCEBB31FC2EC48 | 3671 | 2026-11-03T13:44:46 | qoder-logs.js |
| E1F4ABD3F18FDC43D469EE82E75E667CF5E2D1E380E52212C0FD2498D3C405C0 | 27873 | 2026-11-03T14:30:12 | usage-service.js |
| DF06903D09EC676B5A421997FEC848937A6DFA0601CE3D8818915DBB49D856AE | 3031 | 2026-09-18T21:48:13 | codex-files.js |
| A9CE6D5D5F5CC62847DCDBEAFD18F525953FC0CF52CFFB2CCA139026A8C407FE | 1421 | 2026-11-03T12:02:37 | opencode-db.js |
| 49A9580DE67F82D9942629F8496D75B92626C5E14CE2DBCDA38D832A71613687 | 53537 | 2026-11-07T10:13:44 | renderer\app.js |
| FF57E879174B9573304E49DD2E5E3DC439EED2D879B406F4E6E08E0FDA281A3F | 655 | 2026-11-03T13:45:51 | package.json |
| CEA660BD9AFDC0292F4CD5DC789564EE779AC2AC2F218B68CB3AEE3D8E8D983D | 590 | 2026-09-18T17:39:16 | usage-config.json |
| B30ED98F53B902CB3F0403AD2FDEF169C5443E6126D4CC1406633E2FDB5AEB8D | 805 | 2026-11-03T13:45:48 | usage-config.example.json |
| 1F579296D927A0A4DA3A7F5205D01603B28599DB0921ACB27DC5CBC8AD10C47C | 94 | 2026-09-29T16:31:19 | .cache\balance.json |

每条都有对应 `RESTORE_OK`。修复结束后再次哈希：`usage-config.json` 仍是 `CEA660BD9AFDC0292F4CD5DC789564EE779AC2AC2F218B68CB3AEE3D8E8D983D`，`.cache\balance.json` 仍是 `1F579296D927A0A4DA3A7F5205D01603B28599DB0921ACB27DC5CBC8AD10C47C`，`preload.js` 与 `opencode-db.js` 与备份相同。项目内没有生成 `.cache\usage-ledger.json`（测试写在临时目录）。

## 改过的文件

| 文件 | 现 SHA256 | 字节 | 改动 |
| --- | --- | ---: | --- |
| token-time.js | 242DC64A197AFF2001BED94A80901FA1302CF62B876C9B5F0A9C3011FDE4F963 | 4860 | 新文件。上海日界与可配置 IANA 时区 |
| token-ledger.js | BFD74A8070AAB0D4714E5AB57DD8F4DF8666934A0EDD0688882FEFFD7D46A562 | 27826 | 新文件。统一账本 |
| token-history.js | 8530B0D2CB9C64C012E642D17F6C5D8D55D7AAFD9FF19C8E26B2A2F2A843F27C | 17782 | 只做读取和缓存，公式交给账本 |
| qoder-logs.js | F73DEBD5A38C92850EB93CEDA59FD80E15C85572C06B13D4B555E4F17A411A18 | 6664 | 时区、事件 id、reasoning 仅在字段存在时计入 |
| codex-files.js | 417F1F491E1930B9032E58D92764868A7313547C17FE06B43FF0E24C02784BC8 | 3339 | `listSessionFiles` 接受显式根目录；空数组不再退回用户主目录 |
| usage-service.js | 8B507168C850947C5AB2669EE287A5FBB70E753FBE068AE8B6C8FAE86873B260 | 28696 | 今日格改为账本当日合计 |
| renderer\app.js | 069182FAE9779E2129B05AC3E503E7900F6B1836CCE2829FEC6F8753F13097DD | 53916 | 格子读 `tokens`；仅近似日写 `data-inexact="1"`；来源行补上 Qoder、Cursor |
| main.js | A659C0A8ECF1D7DE0DF537729F3906305AD686356124FC049ED38C38CF70ABA9 | 41384 | 只改了 `dataSources['qoder-today']` 的说明字符串 |
| package.json | BA03117337D54D5458E413F71B10D08989CBB57D6A2175B5457ABC00AD719798 | 820 | `check` 覆盖新文件；`test` 跑回归 |
| usage-config.example.json | 4CFE523657FCD78B9F22D282F36ECEB8C4376ACE1767B564D5F03DBA39FFBFC0 | 998 | 示例增加 `timezone` |
| test\token-accounting.test.js | A732EF165F58A1FBC67AF0BF1F99E91A55367A9A12182BEC4508272CF31B151F | 20551 | 新回归 |

`main.js` 与备份的逐行差异只有这一处：

- 旧：`'qoder-today': 'Cursor 官方日用量 + 本机 Qoder 日用量'`
- 新：`'qoder-today': '与热力图同一账本的当日合计'`

渲染器不读 `dataSources`。窗口几何、`setBounds`、宽高常量没有改。

## 命令与结果

工作目录 `D:\Code\codexlab\CodexUsageTracker\TokenWidget`。Node v24。PowerShell 命令没有使用 `&&`；`npm run check` 内部的 `&&` 由 npm 脚本执行。

最终测试：

```text
node --test test/token-accounting.test.js
ℹ tests 14
ℹ pass 14
ℹ fail 0
ℹ duration_ms 463.4424
```

覆盖：上海午夜与可配置时区、非法时区回落、cc-switch fresh/real total、请求 id 与会话导入去重（含相同折算总量但原始 input 不同必须两笔都留、codex_session 的 cache_creation 例外）、累计增量/重置/截断前缀/文件重放、今日=热力图=窗口且 lifetime 含窗口外 rollup、未匹配重叠取较大边、精确匹配后保留多余代理行、Opencode 会话不双计、Zed 重置、rollup 与明细不互加、Qoder 重放/改名/reasoning/上海与 UTC、v1 账本丢弃、二次读取 parses=0、rebuild 结果相同、隔离模式拒绝默认家目录。

中间有一次失败：`unmatched overlap keeps the larger side and says so`，`days[0].reasons` 在跨来源合并时丢掉了原因数组。`addBucket` 改为同时复制 `reason` 与 `reasons` 后，14 项通过。

语法检查：

```text
npm run check
npm-check-exit=0
```

`node --check` 覆盖 `main.js`、`preload.js`、`usage-service.js`、`token-time.js`、`token-ledger.js`、`token-history.js`、`codex-files.js`、`opencode-db.js`、`qoder-logs.js`、`renderer/app.js`、`test/token-accounting.test.js`。没有启动 Electron，没有对用户主目录做全量 Codex 扫描。

GitHub：

```text
GET https://api.github.com/repos/Javis603/token-monitor/releases/latest  status=200  tag=v0.87.0
GET https://api.github.com/repos/Javis603/token-monitor/commits/v0.87.0   status=200  sha=b3dd5e25bd9ab89620eb6380c863e335d8b8751e
GET https://api.github.com/repos/Javis603/token-monitor/commits/HEAD      status=200  sha=5db133fb722b32f6e48093fe1990b3f08649ecac
GET https://api.github.com/repos/farion1231/cc-switch/releases/latest     status=200  tag=v4.0.26
GET https://api.github.com/repos/farion1231/cc-switch/commits/v4.0.26     status=200  sha=f621d4216189ef06bcc6acd3588c84937b9794e1
GET raw sql_helpers.rs / usage_stats.rs @ v4.0.26                         status=200
```

## 界面没有改外观、尺寸、位置

以下文件的修改时间都早于备份时刻 12:56，本次没有写入：

| SHA256 | mtime | 文件 |
| --- | --- | --- |
| A47216E21496E41912AF7D885C7DCD7E8EF403FA0E8FA75EBFE96D45554A0908 | 2026-11-07T10:15:31 | renderer\styles.css |
| 4658B5028423D72732BC741CA4C9762F88115AF00454FEF9D861FEC6B5A8386D | 2026-11-07T10:11:19 | renderer\index.html |
| 21FF79CF0AA2BCED66894104CA6505F773A9AF6E47D369E5BE9289081C049D36 | 2026-11-07T10:30:42 | .cache\position.json |
| 0F4F87DB4567232A7F1756AA1534EC1314777B39C3BF5209F87CF9739321CDDC | 2026-11-07T12:54:20 | .cache\theme.json |

`styles.css` 没有 `data-inexact` 规则。`index.html` 第 99 行仍是「近 5 个月总用量」。来源注记字符串变长（补上 Qoder、Cursor，近似时追加「 · 含近似」），字号仍是 7px，长行可能换行。这是数据标记，不是样式或坐标改动。正在运行的窗口不会自己换上新账本。

## 需要用户自己做的事

请自行重启 TokenWidget。本次没有结束或拉起该进程。重启后第一次历史扫描会读本机 Codex / cc-switch / Qoder / Zed / Opencode，并写入 `.cache\usage-ledger.json`。隔离测试没有写这个文件。

## 限制

- Cursor 只有请求日的聚合。其他日期不补数，lifetime 因此不含 Cursor 历史。缺历史本身不把热力图每一格标成近似。
- cc-switch rollup 日是写库机器的本地公历。本机现在是上海，与默认日界一致；若改 `timezone` 后与系统时区不同，这些日子标近似。
- 同一天本机与代理完全对不上时保留较大一侧，并标 `unmatched-overlap-kept-max`，不是逐行精确并集。
- Opencode 对不上 session id 的快照按 `time_created` 入日，标近似。
- 会话去重按原始 token 列实现了 v4.0.26 的过滤条件。模型别名只实现了源码里 Codex `request_model` 这一条，没有实现 Dashboard 展示用的 `pricing_model` 折叠。
- 合并命中率混用了不同的 miss 定义，标近似。
- 热力图的日期轴用账本给出的 `from`/`to` 字符串逐日展开。在没有午夜夏令时缺口的时区里，这些字符串与账本日键一致。本机时区是上海。
- Qoder 月环仍是本机日志的本月/今日（同一解析器和时区），不是代理桶。今日格才是合并账本。
- `.tm-research` 是公开源码摘录，不是运行依赖。
