# @lucifergzsz/dsh-context-memory

DSH 原生长对话事件记忆与原话回查插件。用户改期时，模型可以查回原话，更新有逐字引文支持的事项；若“那一场”对应多个事项，先保留候选并追问，待用户澄清后只修改选中的一项。已取消事项不能隐式恢复。

当前会话没有已记录事项或待澄清项时，插件注入的**动态事实为空**。常驻工具指引用 4 行，启用跨会话归档时为 5 行。账本随 DSH 原生会话保存；保留原始事件日志即可在对话表面压缩、进程重启后重建记录并按编号取回原话。

## 在 DSH 中启用

需要 Node.js 24 或更新版本和已安装的 DSH。在目标 profile 目录内安装 npm 预览包：

```sh
npm install @lucifergzsz/dsh-context-memory@0.1.0-rc.1
```

也可从 GitHub Release 下载本地预发包并安装（将示例路径换为实际包的位置）：

```sh
npm install ./lucifergzsz-dsh-context-memory-0.1.0-rc.1.tgz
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

在同一 profile 的 `cordis.patch.yml` 中将原生工具模式设置为：

```yaml
- id: tools
  config:
    mode: native
```

账本重建依赖 DSH 为 `context_update_event` 保存的具名工具调用和成功回执。Code Mode 内嵌调用不支持写账本。重启该 profile 后，输入 `/context-events` 可查看当前会话账本和待澄清项。

### 可选的跨会话归档

默认只处理当前会话。要允许同一 profile 中的其他会话按需查到已确认事项，在同一个 patch 中追加：

```yaml
- id: context-memory
  config:
    archivePath: ./context-memory-archive.jsonl
```

相对路径以 DSH **启动时的工作目录**为基准；如需从多个目录启动，请给出指向该 profile 内文件的固定绝对路径。父目录须已存在。归档使用本地 JSONL，保存已确认状态及其逐字引文，无需数据库。新会话只在调用归档工具时读取这些事实；召回结果不会自动写进当前会话账本。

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
| `context_search_originals` | 按字面线索找当前会话的原话候选。支持单个 `query` 或 1～6 个 `queries`、用户或助手角色过滤，及按相关性或最近优先排序。 |
| `context_read_originals` | 按 `seqs` 精确读取，按 `aroundSeq` 读邻近窗口，或以 `fromEnd` 从最近原话向前翻页。每次最多 20 条。 |
| `context_update_event` | 附逐字引文创建、修改、取消或澄清事项。引文须在提供的原话块中唯一精确匹配；有歧义时保留候选，等待后续用户原话澄清。 |
| `context_search_cross_session` | 启用归档后可用。默认列出其他会话的有效事项，返回来源会话、原话编号和引文；可按关键词、状态和页码偏移筛选。 |

## Slash 命令

| 命令 | 用途 |
| --- | --- |
| `/context-events` | 查看当前事实和待澄清项。 |
| `/context-archive [关键词]` | 查看或搜索其他会话的有效事项；`--all` 包含取消项，用户显式输入 `--clear` 可清空整个归档文件。 |
| `/context-history [编号]` | 留空列最近 20 条消息，给编号读完整原始事件，`before 编号` 向前翻页。 |
| `/context-search 问题` | 按文字线索找原话；用返回的 `nextCommand` 继续翻页。没有共同用词的改述可能漏检。 |
| `/context-review --at 编号 --offset 偏移` | 顺序回看指定快照中的原始对话。可从搜索结果的 `originalReview.startCommand` 开始。 |

## 兼容性与验证范围

已在安装版 `@deepseek-ai/dsh@0.1.1-rc.2` 验证。一次较早的 DeepSeek Flash 实测使用一组 6 轮虚构对话：第 5 轮取消并保存后退出 CLI，第 6 轮另起进程恢复原生会话、读回四条原话，正确区分了剩余和已取消事项。该次回复曾用到“不再提醒”的措辞，实际工具只记录了取消；插件没有外部定时提醒能力。

24 轮确定性测试另覆盖同轮双事件、两次连续压缩、冷重建、分支隔离及跨会话召回。公开预发包采用离线验收；新增归档和指引的真实模型表现仍待验证。DSH `0.2.0` 尚未验证。

```sh
npm run typecheck
npm test
npm run build
npm run test:smoke
```

许可证采用 [MIT](LICENSE)。
