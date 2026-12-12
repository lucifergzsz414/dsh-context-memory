# @lucifergzsz/dsh-context-memory

A native DeepSeek Harness (DSH) plugin for long conversations. It tracks event changes with exact quotes and retrieves the original messages.
Its event ledger can be rebuilt from the saved session after context compression or a restart. Optional local archives support read-only searches across sessions.

DSH 原生长对话事件记忆与原话回查插件。用户改期时，模型可以查回原话，更新有逐字引文支持的事项；若“那一场”对应多个事项，先保留候选并追问，待用户澄清后只修改选中的一项。已取消事项不能隐式恢复。

当前会话没有已记录事项或待澄清项时，插件注入的**动态事实为空**。长会话的 `context-memory:facts` 始终带上全部活跃事项与待澄清项，已取消事项按修订号最多保留最近 5 条。较早的取消记录仍可通过 `/context-events` 完整查看，取消约束继续生效。常驻工具指引用 4 行，启用跨会话归档时为 5 行。账本随 DSH 原生会话保存；保留原始事件日志即可在对话表面压缩、进程重启后重建记录并按编号取回原话。

动态事实只有一条事项时，`events` 保留对象格式。两条及以上时，`eventColumns` 给出列名，`events` 每行依次包含事项 ID、名称、修订号、状态、属性和原话编号。已取消事项的属性列为 `null`。`pending` 始终保留完整候选、意图和追问。

`context_update_event` 写入对话历史的文字回执只列本次涉及的事项和全部待澄清项。有歧义时会列出所有候选。若有其他事项，`otherEventCount` 表示本次未列出的数量。程序收到的结构化结果仍包含完整事项列表，恢复账本所用的原生回执元数据保持不变。

## 在 DSH 中启用

需要 Node.js 24 或更新版本和已安装的 DSH。如果已取得本地预发包，在目标 profile 目录内安装，将示例路径换为实际包的位置。

```sh
npm install ./lucifergzsz-dsh-context-memory-0.1.0-rc.3.tgz
```

待该版本发布到 npm 后，也可按版本安装。

```sh
npm install @lucifergzsz/dsh-context-memory@0.1.0-rc.3
```

将 `@lucifergzsz/dsh-context-memory` 追加到该 profile 的 `package.json` 中的 `dsh.profile.bundles`。已有 bundle 继续保留。使用 Web 界面的 profile 示例：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@lucifergzsz/dsh-context-memory"]
    }
  }
}
```

插件 `0.1.0-rc.3` 已支持 DSH `0.2.2-rc.5`，可直接使用上面的预发包。插件 `0.1.0-rc.2` 只声明兼容 DSH 0.1 系列，新宿主会跳过旧包。

使用上面的 Web bundles 时，在同一 profile 的 `cordis.patch.yml` 中按下例配置工具。升级到新版 DSH 时，请移除旧的 `tools.mode`，保留其他有效配置。

```yaml
- id: tools
  config: {}
```

在 DSH `0.1.1-rc.2`，空配置让工具服务采用原生模式。在 `0.2.2-rc.5`，基础 bundle 已提供原生执行器，旧字段 `tools.mode` 会导致启动校验失败。两版的账本重建都依赖 DSH 为 `context_update_event` 保存的具名工具调用和成功回执。Code Mode 内嵌调用不支持写账本。重启该 profile 后，输入 `/context-events` 可查看当前会话账本和待澄清项。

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
| `context_search_originals` | 按字面线索找当前会话的原话候选。支持单个 `query` 或 1～6 个 `queries`、用户或助手角色过滤，及按相关性或最近优先排序。`evidence` 已含候选和相邻原话的完整文本块。只查用户发言时指定 `role: "user"`，证据足够就无需重复回读。 |
| `context_read_originals` | 核对发言者、补查后续更正或取消时，按 `seqs` 精确读取，按 `aroundSeq` 读邻近窗口，或以 `fromEnd` 从最近原话向前翻页。每次最多 20 条。 |
| `context_update_event` | 附逐字引文创建、修改、取消或澄清事项。引文须在提供的原话块中唯一精确匹配；有歧义时保留候选，等待后续用户原话澄清。 |
| `context_search_cross_session` | 启用归档后可用。默认列出其他会话的有效事项，返回来源会话、原话编号和引文；支持中文双字检索及按相关性排序，也可按状态筛选、按偏移分页。 |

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

插件 `0.1.0-rc.3` 候选包已用 DSH `0.1.1-rc.2` 和 `0.2.2-rc.5` 的真实 CLI 离线验证。启用归档时，两版均注册 4 个工具和 5 条命令，能检索原话、逐字回读、写入已确认事项，并在另一个进程从宿主 JSONL 重建账本。新版的失败工具回执也已验证会从账本和归档中排除。

24 轮确定性测试另覆盖同轮双事件、两次连续压缩、分支隔离及跨会话召回。上述宿主兼容测试使用虚构对话；模型的实际回复表现以先前六轮实测为限。

```sh
npm run typecheck
npm test
npm run build
npm run test:smoke
```

许可证采用 [MIT](LICENSE)。
