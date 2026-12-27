# @lucifergzsz/dsh-context-memory 0.1.0-rc.5

本次候选修复了旧版 DSH 在安装插件后无法启动的问题。使用 DSH `0.2.2-rc.5` 和 `0.3.0-rc.4` 的用户都可以在独立 profile 中直接安装，重装依赖时也可直接运行 `npm ci`。

## 从 rc.4 升级

插件 rc.4 安装时，npm 可能把新版会话和命令组件装进旧宿主的 profile，导致 `tool-executor-native` 和 `agent-loop` 无法激活。rc.5 将 Cordis、会话和命令包声明为可选的 peer 依赖。DSH 提供这些服务，仍按原有版本范围检查兼容性。

本次只调整安装行为。三个默认工具、可选跨会话归档、引文校验和账本格式均与 rc.4 相同。只升级插件无需迁移原生会话或归档。

## 安装与确认

1. 先备份目标 profile、完整会话日志和已启用的归档。DSH `0.2.2-rc.5` 要求 Node.js `>=24.9.0`，DSH `0.3.0-rc.4` 要求 `^24.22.3 || >=26.13.1`。
2. 在目标 profile 的 `package.json` 所在目录安装候选包。按实际位置替换路径，保留文件供以后按锁文件重装。

   ```sh
   npm install ./lucifergzsz-dsh-context-memory-0.1.0-rc.5.tgz
   ```

3. 升级时保留原有的 `dsh.profile.bundles` 和归档路径。首次安装请按 [README](https://github.com/lucifergzsz414/dsh-context-memory#在-dsh-中启用) 添加插件和工具配置。重启该 profile，输入 `/context-events` 检查事项及待澄清问题。
4. 使用 npm 预发渠道时，确认 `rc` 标签已指向本版后，可直接运行 `npm install @lucifergzsz/dsh-context-memory@rc`。

## 兼容与回退

如果共享 profile 中的其他插件显式依赖某一版 DSH 组件，升级本插件不会改写它们的依赖声明。遇到版本冲突时，请先用独立 profile 核对。

需回退到插件 rc.4 时，请先保留升级后新增的会话和归档，再恢复原有 profile 及锁文件。旧宿主重新安装 **rc.4** 时仍需使用该版本的 `--omit=peer` 选项。无需为插件设置版本豁免。

## 验证范围

在 Windows x64、Node.js `24.22.3` 和 npm `11.19.1` 下，使用两版真实 DSH CLI 和本地候选包离线验证。覆盖默认安装、按锁文件重装、三个原生工具调用、两次重启后的事实与原话核对。另回放五组 V3 → V4 重编号会话，以及 100 道公开材料题和 12 道虚构跨会话检索题。检索验证核对证据和排序，全程未调用外部模型。
