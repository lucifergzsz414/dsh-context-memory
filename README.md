# @lucifergzsz/dsh-context-memory

**插件 `0.1.0-rc.5` · 发布候选**　支持 DSH `0.3.0-rc.4` 和 `0.2.2-rc.5`。可[从 npm 或本地包安装](#安装插件)。

A native DeepSeek Harness (DSH) plugin for long conversations. It tracks event changes with exact quotes and retrieves the original messages.
Its event ledger can be rebuilt from the saved session after context compression or a restart. Optional local archives support read-only searches across sessions.

DSH 原生长对话事件记忆与原话回查插件。用户改期时，模型可以查回原话，更新有逐字引文支持的事项；若“那一场”对应多个事项，先保留候选并追问，待用户澄清后只修改选中的一项。已取消事项不能隐式恢复。

当前会话没有已记录事项或待澄清项时，插件注入的**动态事实为空**。长会话的 `context-memory:facts` 始终带上全部活跃事项与待澄清项，已取消事项按修订号最多保留最近 5 条。较早的取消记录仍可通过 `/context-events` 完整查看，取消约束继续生效。常驻工具指引用 4 行，启用跨会话归档时为 5 行。账本随 DSH 原生会话保存；保留原始事件日志即可在对话表面压缩、进程重启后重建记录并按编号取回原话。

动态事实只有一条事项时，`events` 保留对象格式。两条及以上时，`eventColumns` 给出列名，`events` 每行依次包含事项 ID、名称、修订号、状态、属性和原话编号。已取消事项的属性列为 `null`。`pending` 始终保留完整候选、意图和追问。

`context_update_event` 写入对话历史的文字回执只列本次涉及的事项和全部待澄清项。有歧义时会列出所有候选。若有其他事项，`otherEventCount` 表示本次未列出的数量。程序收到的结构化结果仍包含完整事项列表，恢复账本所用的原生回执元数据保持不变。

## rc.5 的变化

在独立 profile 中，普通 `npm install` 只安装插件本身。会话、命令和 Cordis 由 DSH 提供，避免 npm 自动安装的新版组件让旧宿主启动失败。两版宿主继续按原有版本范围检查兼容性。

从插件 rc.4 升级时，无需迁移会话或归档。记忆工具、原话证据和账本格式保持不变。

### 从 rc.3 升级时还会获得的改进

- **同一句里有多件事。** 回查“北楼周三，南楼周五”时，插件按各自的逐字引文区分两场活动，保留整段原话供复核。两场共用的说明仍可共同引用。
- **同名事项需要澄清。** 若证据无法区分“那一场”，搜索结果会标出可供追问的候选。用户澄清后只更新所选事项。确认已取消的一场会关闭追问，保留取消状态。
- **跨会话追踪变更。** 启用归档后，检索会结合事项名称与引文中的共同线索排序，帮助查找后文没有重复全名的变更。没有登记或归档的原话仍需回原会话查找。
- **迁移后复核引文。** 宿主从 V3 迁移到 V4 时可能补齐中断轮次，导致后续消息重新编号。插件会核对原生工具调用与对应原话，无法唯一定位时停止重放。

## 在 DSH 中启用

插件需要 Node.js 24 或更新版本，同时须满足宿主的版本要求。可运行 `dsh --version` 和 `node --version` 核对。

| DSH 版本 | 宿主要求的 Node.js 版本 | 插件选择 |
| --- | --- | --- |
| `0.3.0-rc.4` | `^24.22.3 \|\| >=26.13.1` | 推荐插件 `0.1.0-rc.5`。宿主会跳过旧插件 `0.1.0-rc.3`。 |
| `0.2.2-rc.5` | `>=24.9.0` | 推荐插件 `0.1.0-rc.5`，可避免安装时引入新版宿主组件。 |

### 安装插件

首次试用建议使用独立 profile，也可[从源码建立试用 profile](#从源码建立独立试用-profile)。升级前请备份完整的原生会话日志、已启用的归档和原插件包。

在目标 DSH profile 的 `package.json` 所在目录选择一种安装方式。**本地验收 rc.5** 时，使用候选包并将路径换成实际文件位置。

```sh
npm install ./lucifergzsz-dsh-context-memory-0.1.0-rc.5.tgz
```

**从 npm 安装** 时，`@rc` 指向当前预发版本。先用 `npm view @lucifergzsz/dsh-context-memory@rc version` 确认标签已指向 `0.1.0-rc.5`。如果仍指向 rc.4，请使用上面的本地候选包。

```sh
npm install @lucifergzsz/dsh-context-memory@rc
```

已有锁文件的独立 profile 可直接用 `npm ci` 重装依赖。若从本地文件安装，请保留锁文件所引用的 `.tgz`。

### 配置并验证

将 `@lucifergzsz/dsh-context-memory` 追加到该 profile 的 `package.json` 中的 `dsh.profile.bundles`。保留已有的依赖和 bundle。使用 Web 界面的 profile 可参考以下配置。

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@lucifergzsz/dsh-context-memory"]
    }
  }
}
```

使用上面的 Web bundles 时，在同一 profile 的 `cordis.patch.yml` 中按下例配置工具。从 DSH 0.1 升级到表中的两个版本时，请移除旧的 `tools.mode`，保留其他有效配置。

```yaml
- id: tools
  config: {}
```

重启该 profile，在会话中输入 `/context-events`。空账本的 `factView.ledgerRevision` 应为 `0`，`factView.facts` 和 `pending` 都为空数组。

若旧宿主仍提示会话或命令组件版本不兼容，可运行 `npm ls @deepseek-ai/dsh-session @deepseek-ai/dsh-commands` 检查其他插件是否也安装了这些组件。先在独立 profile 复核，保留宿主的版本检查。

在 DSH `0.1.1-rc.2`，空配置让工具服务采用原生模式。`0.2.2-rc.5` 和 `0.3.0-rc.4` 的基础 bundle 已提供原生工具服务。账本重建依赖 DSH 为 `context_update_event` 保存的具名工具调用和成功回执。Code Mode 内嵌调用不支持写账本。

### 可选的跨会话归档

默认只处理当前会话。要允许同一 profile 中的其他会话按需查到已确认事项，在同一个 patch 中追加：

```yaml
- id: context-memory
  config:
    archivePath: ./context-memory-archive.jsonl
```

相对路径以 DSH **启动时的工作目录**为基准；如需从多个目录启动，请给出指向该 profile 内文件的固定绝对路径。父目录须已存在。归档使用本地 JSONL，保存已确认状态及其逐字引文，无需数据库。新会话只在调用归档工具时读取这些事实；召回结果不会自动写进当前会话账本。

若写入进程被强制结束后持续提示归档锁被占用，先确认所有写入同一归档的 DSH 进程均已退出，再移除 `<archivePath>.lock` 并重启。

### 从源码建立独立试用 profile

在源码仓根目录执行。试用脚本位于仓库的 `tools/`，试用环境默认开启独立归档。

```sh
npm install
npm run build
node tools/install-trial-profile.mjs
node tools/install-trial-profile.mjs --apply
dsh --profile context-memory-trial
```

第一次运行脚本仅预览目录和文件，`--apply` 才写入。可加 `--profile <名称>`、`--dsh-home <目录>` 或 `--no-archive`；指定独立 DSH home 时，按脚本打印的环境变量与命令启动。脚本会拒绝 `default` 及任何已存在的同名 profile。

## 原生工具

| 工具 | 用途 |
| --- | --- |
| `context_search_originals` | 用 `query` 或 1～6 个 `queries` 按字面搜索。可按角色过滤，按相关性或最近优先排序。`evidence` 带回候选和相邻原话。指定 `role: "user"` 时，还会补入命中事项当前有效的原话证据，包括取消和已澄清的变更。没有关联到后续修订时，多带一条后文。 |
| `context_read_originals` | 按 `seqs` 精确读取，按 `aroundSeq` 读邻近窗口，或以 `fromEnd` 从末尾翻页。要查后续更正，可传 `afterUserSeq`，只读该编号之后的用户原话。分页默认 5 条，最多 20 条，续页保持起点并传 `offset: nextOffset`。 |
| `context_update_event` | 附逐字引文创建、修改、取消或澄清事项。引文须在提供的原话块中唯一精确匹配；有歧义时保留候选，等待后续用户原话澄清。 |
| `context_search_cross_session` | 启用归档后可用。默认列出其他会话的有效事项，返回来源会话、原话编号和引文；支持中文双字检索及按相关性排序，也可按状态筛选、按偏移分页。 |

例如，先用 `{"role":"user","query":"藤篮"}` 找到编号 42 的安排。若仍需核对后续变更，向回读工具传 `{"afterUserSeq":42,"limit":5}`。搜索的 `hasMoreCandidates` 只表示字面候选是否还有下一页。相邻发言和同一条消息中的多个事项都需要结合原文判断指代。

一条用户消息包含多件事时，逐项调用 `context_update_event`，每次引用能在原文块中唯一定位的本项子句。例如“第二场取消，第一场改到周六。”可分别引用“第二场取消”和“第一场改到周六”。“两场都取消”应当共同引用。对象不清楚时先登记歧义并追问。

若各项既引用了同一段背景，又都提供了其中的子句，账本按子句位置区分事项。子句外的共同地点等信息仍可检索。搜索回包的 `text` 保留整块原话。只有独立定位且与其他事项不重叠的引文才会出现在 `links` 中，每项含 `eventId` 和逐字 `quote`。共用整段且没有独立子句时，搜索可用段内只出现一次的线索对照登记名称来查找后续变更，无法区分就保留可能相关的事项。

多条查询线索分别匹配后取并集。相邻消息若仅登记另一事项的改期或取消，且引文覆盖整条消息，搜索可略去这条上下文。直接命中的原话和所选事项当前事实引用的消息仍保留。字面候选、顺序、分页和原话回读范围不变。

### 同名事项如何确认

两个同名事项在同一条原话里登记、共用同一段引文时，单独搜索其中的特定线索可能仍对应多项。此时 `role=user` 的回包在相关原文块附加 `ambiguities`。每组包含可直接用于登记的 `candidates` 和中立的 `question`。可区分的初始属性按候选顺序列在 `originalHints` 中，仅供辨认原安排。`cancelled` 列出已经取消的候选编号。`hasMoreCandidates` 仍只管翻页。

例如“雨燕展台周三，白鹭展台周四。”都登记为“展台”，用户现在只想改其中一场。

1. 只查历史时保留两边证据。确认要改一项但对象不明时，用 `context_update_event` 登记 `ambiguous`，带上全部候选、问题、变更意图和本轮用户原话，再询问用户。已有同一请求的 `pendingId` 可沿用。明确共同修改时逐项引用共同原话。
2. 用户后续确认后，用 `resolve` 提交对应的 `pendingId`、`eventId` 和澄清原话。确认已取消的事项会关闭追问并返回 `notApplied: "already_cancelled"`，不会恢复事项或改动其他候选。全部已取消时不登记变更。等待期间所选事项的修订号发生变化时需要重新核对。
3. 只有用户明确确认了专名，才可在 `resolve` 决定中另填 `identityQuote`。例如用户回答“原定周三的雨燕展台。”，可填“雨燕展台”，同时在 `evidence` 中逐字引用旧消息里的“雨燕展台”（带旧 `seq`）和本轮澄清。此后用该专名回查可收窄变更范围。只确认时间就只更新本次事项，共用地点等背景信息不能当作专名。

### 回退到 rc.3

请同时恢复与旧插件兼容的宿主，例如 DSH `0.2.2-rc.5`。若宿主升级时重排了会话序号，优先使用升级前的日志副本。单独回退插件不会撤销宿主的会话格式迁移。

请保留完整的原生会话日志，包括配对的工具调用和结果。原生调用保留完整决定和专名，v1 回执保留事实与逐字证据。rc.3 不支持按已确认的专名收窄检索。

新写入的追问如果含已取消候选，rc.3 可以读取当前事实，但不会显示这条待答任务。请切回新版继续澄清。新版可从同一份原始日志恢复候选、问题、意图及待答编号。用户确认后，rc.3 可以读取实际变更，确认已取消项时事项保持原状。

早期试验版若已将这类候选直接写入 `ambiguous` 回执，或在回执中写入 `identityQuote`，rc.3 仍可能拒绝重放。请用新版打开原日志，不要删候选或跳过回执。

## Slash 命令

| 命令 | 用途 |
| --- | --- |
| `/context-events` | 查看当前事实和待澄清项。 |
| `/context-archive [关键词]` | 查看或搜索其他会话的有效事项。`--all` 同时列出已取消项。 |
| `/context-archive --compact` | 将同一事项的多行修订压缩为一行，保留最新状态及引文，返回压缩前后的行数。 |
| `/context-archive --remove <sessionId> <eventId>` | 从归档删除指定会话中的一项，返回删除结果和剩余项数。含空格的 ID 用 JSON 双引号括起，例如 `"session A"`。 |
| `/context-archive --clear` | 清空整个归档。压缩和删除操作仅由用户通过 slash 命令发起。 |
| `/context-history [编号]` | 留空列最近 20 条消息，给编号读完整原始事件，`before 编号` 向前翻页。 |
| `/context-search 问题` | 按文字线索找原话；用返回的 `nextCommand` 继续翻页。没有共同用词的改述可能漏检。 |
| `/context-review --at 编号 --offset 偏移` | 顺序回看指定快照中的原始对话。可从搜索结果的 `originalReview.startCommand` 开始。 |

## 历史模型实测（早期版本，6 轮）

在安装版 `@deepseek-ai/dsh@0.1.1-rc.2` 的一次 DeepSeek Flash 实测中，6 轮虚构对话共 0 报错。对话表面从 23 个节点压缩至 3 个。第 5 轮取消事项并保存后退出 CLI，第 6 轮在新进程中恢复原生会话、重建账本，读回 4 条原话，正确区分了仍有效和已取消的事项。该次回复曾用到“不再提醒”的措辞，实际工具只记录了取消。插件没有外部定时提醒能力。

## 兼容性与验证范围

插件 `0.1.0-rc.5` 的离线验收使用 Windows x64、Node.js `24.22.3`、npm `11.19.1` 和 DSH `0.3.0-rc.4`、`0.2.2-rc.5` 的真实 CLI。在新建 profile 中安装本地包，调用三个原生工具，写入事项后执行 `npm ci`。重启后修改事项，再次重启核对当前事实和两次发言的原话。

五组虚构会话覆盖正常迁移、中断后补齐一次或两次轮次结束事件、相邻同文消息和显式指定来源。两版均能在 V3 → V4 重编号后恢复澄清与取消后的事实，按新序号核对原话。

在 `0.3.0-rc.4` 中，另逐轮核对待澄清项，并通过原生工具逐组回读、搜索和更新事项。测试程序用官方编码器将追加后的 V4 日志写入独立文件，再由新 CLI 进程恢复。此次验证使用隔离 profile，未对现有用户会话执行原地升级。

两版宿主还分别使用公开评测材料和虚构对话验证跨会话归档。每题最多返回 5 条，核对证据、顺序和回包内容。每次新建归档的写入时间按当次记录核对。

24 轮确定性测试另覆盖同轮双事件、两次连续压缩、分支隔离及跨会话召回。本次验收没有调用外部模型。历史六轮实测使用的是早期插件。

```sh
npm run typecheck
npm test
npm run build
npm run test:smoke
```

许可证采用 [MIT](LICENSE)。
