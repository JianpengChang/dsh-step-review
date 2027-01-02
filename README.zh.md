# Step Review · 分步审阅

DeepSeek Harness 的「分步审阅」插件：按 Timeline 每回合只推进一个叶子，完成即停下，让你在 diff 上逐行评论后决定是否继续。

**English: [README.md](README.md)**

面向内核/驱动这类改动：一次只推进一个可验证的步骤，diff 看清楚了、意见写完了，才放行下一步。

## 特性

- **一步一回合**：agent 每回合只推进一个 Timeline 叶子，完成后调用 `review_step` 工具，工具用 `concludeTurn()` 确定性地结束回合——于是这一回合的 `workspace/changes` 差分**正好等于这一步的改动**。
- **只审阅改了文件的步骤**：改源码 / 配置 / 文档的步骤需要审阅——点「通过」放行，右侧面板可以逐行评论；装工具、跑构建、只读调查这类步骤只暂停，按钮是「继续」，不需要给结论。
- **等审阅期间改不了代码**：叶子标记完成（`status: "done"` 或 `done: [n, n]` 填满）之后，`write` / `edit` / `apply_patch` / `str_replace_editor` / `bash` / `subagent` / `subagent_fork` 全部被拒。`tools/pre-execute` 在审批弹窗之前就拦，`tools.guard` 再做一层单调兜底；拒绝理由直接回给模型。
- **GitHub PR 式的行内评论**：接管官方「变更」审阅面板，点已编辑文件 → 右侧 diff → 每行左侧 `+` 写意见（`Ctrl/⌘+Enter` 保存，`Esc` 取消）。单栏/分栏、换行、用系统应用打开都在。
- **意见不一定是"改代码"**：可以问「为什么这么写」、要求解释、或只是确认。投递给 AI 的消息要求**逐条回应**——该改的改，不该改的说明原因，而不是一律返工。
- **结论回投不吵**：通过/意见以 `source: { form: 'notice' }` 发回，对话里只占一行可展开的通知，不是用户气泡。
- **重载不丢门**：待审状态可从会话日志重建——插件重载、DSH 重启后，未回答的审阅仍然在，冻结也照旧。

## 安装

本包是完整的 DSH bundle：**没有 npm 依赖、没有构建步骤**。Host 半只 import `node:crypto`，Client 半只用浏览器模块表里的 `react`。

```bash
git clone https://github.com/JianpengChang/dsh-step-review.git
```

然后在 DSH 里安装（三选一）：

1. **Plugins → Add plugin → 选目录**（最简单）；
2. `dsh plugin add /absolute/path/to/dsh-step-review`；
3. 让 agent 用 `plugin_manager` 的 `install_bundle`，`target` 传目录绝对路径。

本地目录安装是软链，**源码目录不能删**。需要 DSH 版本匹配（`engines.dsh: ^0.3.0-rc.4`），装在哪个 profile 就只在哪个 profile 生效。

## 使用

1. 说清楚要做的 feature。agent 会先用 `timeline_*` 把工作拆成可验证的叶子，并且**每回合只做一个**。
2. 叶子做完（自测/编译通过）后，它调用 `review_step` 提交本步说明，并结束回合。
3. 你点「已编辑 N 个文件」卡片里的文件 → 右侧出 diff → 行上写意见。
4. 二选一：
   - 点卡片右下角的 **`通过`** → AI 继续下一个叶子；
   - 点面板底部 **`发送审阅意见`** → 意见逐条进会话，AI 改完对同一个叶子复审。

面板里没有额外的审阅入口，也没有"本步说明"——只看 diff、只写意见。

## 配置

bundle 行可带 `config`：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `stepTool` | `review_step` | 提交审阅的工具名 |
| `denyTools` | `["write","edit","apply_patch","str_replace_editor","bash","subagent","subagent_fork"]` | 等待审阅期间被拒绝的工具 |
| `pause` | `always` | `always` 每步都暂停；`files` 只有改了文件的步骤暂停；`never` 不停，一次做完整个计划 |

`subagent` 默认也在名单里：子 agent 跑在自己的会话，按会话冻结看不见它。**以后新装的写工具（例如 SSH/MCP 编辑器）要手动加进这个名单**，否则能绕过冻结。

冻结与门禁同一条规则：**当前回合并没改过文件时不会冻结**，安装/调查类步骤保持原来的行为。

## 工作原理

```
agent  完成第 N 个叶子 → review_step(step, summary, files, notes)
                          ├─ 记录门（step/summary/files/变更 seq/回合号）
                          └─ exec.concludeTurn()  → 回合结束，本轮 diff = 本步改动
你     点文件看 diff → 行评论 → 发送审阅意见（或点「通过」）
                          └─ POST /api/step-review.submit
                               ├─ 有待审步骤：带步骤上下文的结论，撤销冻结
                               └─ 无待审步骤：普通「第 N 轮审阅意见」
                               agent.followup(...) → 下一回合
```

- 标签的**类型与地址**沿用官方 `changes-review`，本包以 `extension` 优先级注册自己的实现，官方那份被「遮蔽」而不是删除；**停用插件立刻回落到官方实现**，地址与参数完全兼容。
- diff 数据仍来自官方路由 `/api/changes.summary`、`/api/changes.diff`；本包只新增 `/api/step-review.state` 与 `/api/step-review.submit`，都在 Connection 的认证栅栏内。
- 样式全部走宿主主题 token（`--dsw-alias-*`、`--ds-font-family-code`、`--dsw-radius-sm`、`--dsw-shadow-lv3`），字号 `inherit` 跟随 profile 设置。

## 限制

- 门的缓存是内存态，重启后靠会话日志重建（日志里有 `review_step` 调用就能恢复）；日志被裁剪到找不到调用时，门就没了。
- 「变更」diff 来自 per-turn git 工作区快照，**不区分是谁改的**：同一工作区里另一个会话并发改的文件也会算进你这个回合。
- 不在 git 仓库里时（例如某些 remote 工作区镜像），只记录 `write`/`edit`/`apply_patch` 的整文件改动。
- 面板只读官方变更路由；官方关闭或剥离变更记录能力时，面板只剩空状态。

## 目录结构

```
index.js            Host 半：门禁工具、冻结、系统提示、两条路由
client.js           Client 半：接管变更审阅面板 + 通过按钮
cordis.patch.yml    bundle 入口行
locale/{zh,en}.json 插件页标题/描述
icon.svg            插件图标
test/panel.mjs      面板无头测试（假 hook runtime + 假 fetch）
test/host.mjs       Host 无头测试（假 ctx，跑通冻结/门/提交/恢复）
```

## 开发

无需构建。改完 `index.js` 需要在 Plugins 里重开该插件（或让 agent 调 `set_plugin`）让 Host 半生效；`client.js` 有 HMR，约 0.5s 自动换新。

```bash
node test/panel.mjs   # 摘要 → 文件 → diff → 行评论 → 提交；含 409 分支与重试
node test/host.mjs    # 叶子完成 → 冻结 → review_step → 状态 → 提交 → 解冻 → 恢复
```

## License

[MIT](LICENSE)
