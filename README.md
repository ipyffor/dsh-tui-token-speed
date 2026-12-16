# dsh-tui-token-speed

在 dsh-TUI 提示框下方的底栏里**常驻显示当前模型的 token 生成速度**。

A dsh-TUI ecosystem plugin that keeps a decoding-speed readout (`tok/s`) visible
in the prompt footer: live estimates while streaming, provider-usage figures once
a step settles, and the last completed turn's speed while idle.

## 显示行为

插件激活后立即占住底栏字段 `token-speed:rate`，不会等到第一次输出才出现：

| 状态 | 底栏文本 | 颜色（`colorBySpeed: true` 时） |
| --- | --- | --- |
| 还没有可测样本 | `— tok/s` | `dim` |
| 流式输出中的实时估算 | `~42 tok/s` | ≥50 `success`、≥20 `accent`、其余 `warning` |
| 回合进行中，步骤已按 usage 结算 | `42 tok/s` | 同上 |
| 回合结束 / 空闲（保留最近值） | `42 tok/s` | `dim` |

- 数字：小于 10 保留一位小数，其余取整。
- 鼠标悬停时，底栏补充行会显示 `detail`：当前是实时估算、usage 结算还是上一回合值，以及累计输出 token 与解码时长。
- 回合结束后的数值会一直保留，直到下一回合产生新的可测样本；悬停详情会标明 `last turn N`，避免被误读为实时速度。
- 切换到一个从未产生样本的顶层会话时，字段回到 `— tok/s`。

## 测速口径

测速状态机与 dsh-TUI 内置 TPS 读数采用同一思路：

- **流式估算**：监听 `agent/assistant-stream` 的 token 增量（文本、思考、工具调用参数），从该步骤首个 token 到达起计时；解码跨度超过 500ms 才给出实时样本，避免极短输出得到夸张数值。文本 token 数按脚本加权估算（ASCII 约 4 字符/token，CJK/全角约 1.4，其他约 2）。
- **步骤结算**：`assistant/message` 到达时，用 `usage.outputTokens` 替换该步骤的估算（适配器没有上报 usage 时退回估算值，并在文本前保留 `~`）；解码时长取首个 token 到消息提交的时间。
- **回合速度**：把同一回合各已结算步骤的输出 token 与解码时长分别累加后再相除。**工具执行时间、请求等待时间不计入**；失败或被放弃的 attempt 不进入回合统计。
- **无定时器**：只在事件到达时更新；实时刷新最多每 500ms 写一次底栏，步骤结算与回合结束立即刷新。

## 兼容性与限制

- 已在 **dsh-tui 0.20.2**（DSH 0.2.2-rc.5）上核对 `ctx.tuiStatus.setField()` 与 `agent/assistant-stream` 形状。
- 插件声明 `inject: ['tuiStatus']`（`cordis.patch.yml` 行里也写了同样的依赖）：冷启动时即使本插件行先于 `dsh-tui-extensions` 加载，Cordis 也会等 `tuiStatus` 就绪后再 `apply`，不会因一次性探测不到服务而永久空转；宿主缺少该服务（较旧的 dsh-tui）时插件保持 pending、静默不生效，不会让 TUI 启动失败；`setField` 缺失时同样在 `apply` 内空转。
- **底栏字段是全局的**：dsh-TUI 没有向插件暴露「当前选中的会话」。插件以最近产生顶层活动的会话为准；如果一个已打开会话在切到后台后继续运行，它可能接管读数，直到另一个会话再产生活动。切换会话本身在插件看来是静默的，新会话的下一次 `turn/start` 才会把字段切到该会话自己的读数。
- **只统计顶层会话**：`header.origin === 'subagent'` 或 `delegationDepth > 0` 的子代理会话及其流会被忽略，避免子代理输出覆盖主底栏；子代理 token 不计入显示速度。
- 宿主设置 `/settings → statusBar.pluginFields` 可一次关掉所有插件底栏字段，`statusBar.pluginFieldsOrder` 可按字段/槽组排序或单独隐藏；这是用户选择，插件不会绕过。
- `setField` 由宿主按 `maxCells` 截断过长的文本；本插件默认 16 cell，`~999 tok/s` 之类远在范围内。

## 安装

先在仓库内构建：

```sh
pnpm install
pnpm build
```

然后在 dsh-TUI 中安装本目录（或发布后的包名 `@dsh-tui-ecosystem/dsh-tui-token-speed`）：

```text
/plugin install <本目录路径或包名>
```

也可以使用 dsh CLI（参见模板与准入指南中的 profile 说明）：

```sh
dsh plugin --profile dsh-tui add <包名或本地路径>
```

安装后重启/新开 dsh-TUI 会话，底栏即应出现 `— tok/s`。若想调整默认位置，在 profile 的 `cordis.patch.yml` 中覆盖 `token-speed` 行的 `config`（覆盖行会整体替换 `config`，请写全所有需要的键）。

## 配置

`cordis.patch.yml` 的 `token-speed` 行或 profile 覆盖层：

| 键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `slot` | `left-tail` \| `right-head` \| `right-tail` | `right-head` | 底栏槽位；`statusBar.compact` 默认开启时三槽只决定链内顺序 |
| `maxCells` | number | `16` | 文本上限，夹到 1..32 |
| `minColumns` | number | `0` | 终端窄于此列数时隐藏，夹到 0..400 |
| `showDetail` | boolean | `true` | 是否提供悬停详情 |
| `colorBySpeed` | boolean | `true` | 是否按速度着色；关闭后一律 `dim` |

无默认值之外的特殊模式，也不提供点击动作（未声明 `onClick`）。

## 结构

```text
src/index.ts          插件契约、TUI 底栏接线、DSH 事件订阅与发布节流
src/token-speed.ts    纯逻辑测速状态机、token 估算、文本/tone/detail 格式化
test/                 Node 内置测试运行器用例（针对 lib/types 构建产物）
dsh-plugin.json       声明面（Community v0.15 manifest）
cordis.patch.yml      向 profile 插入 token-speed 行
lib/types/            构建产物（随包发布）
scripts/check-manifest.mjs 离线 manifest 形状检查
```

## 开发与验证

```sh
pnpm install
pnpm build
pnpm test
node scripts/check-manifest.mjs
npm pack --dry-run --json   # 确认 dsh-plugin.json、lib、cordis.patch.yml 在包内
```

- 自动化测试覆盖估算器、测速状态机（500ms 门槛、usage/估算回退、多步骤累加、失败/放弃 attempt、revision 去重）与插件接线（占位符、节流、句柄替换、子代理过滤、会话切换/销毁、卸载清理、缺少服务降级）。
- 真实 TTY 里的底栏渲染需要在安装后的 dsh-TUI 会话中人工确认；本仓库的 CI 不启动交互式终端。

## 来源与声明

本包由 [`dsh-tui-ecosystem/plugin-template`](https://github.com/dsh-tui-ecosystem/plugin-template) 模板起步，遵循其 ESM 与配置契约：

- [插件准入与开发指南](https://github.com/ccch1mneyyy/dsh-TUI/blob/main/tui-profile/docs/plugin-admission-and-development.md)（接缝十一「状态行」及其底栏字段 `setField`）
- [dsh-TUI 仓库](https://github.com/ccch1mneyyy/dsh-TUI)

许可证：MIT。
