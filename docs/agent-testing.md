# Agent 测试与调试

本文负责执行方法与证据获取；实验结果集中在[评估记录](agent-evaluation.md)。一般构建和加载入口见[包 README](../packages/devtools-agent/README.md)。

## 本地检查

以下命令在仓库根目录运行：

```sh
pnpm --filter @monkeyagent/devtools-agent check
pnpm agent:test
pnpm test
pnpm --filter @monkeyagent/devtools-agent exec playwright install chromium
pnpm agent:test:browser
```

`agent:test:browser` 会构建 MV3、生成 fixture 扩展，再运行 Playwright。浏览器使用隔离 profile；普通模型流程测试由本地 HTTP 服务器产生流式调用，不消耗真实模型账户。MockScriptStore 验证 Controller/面板/Worker/工具链，不能代替 Monkey 注入。真实安装测试加载完整 `dist-mv3`，在测试 profile 中验证注入。

已构建后可只跑相关测试：

```sh
pnpm --filter @monkeyagent/devtools-agent fixture
pnpm --filter @monkeyagent/devtools-agent test:browser actions.spec.ts harness.spec.ts tool-output.spec.ts
```

| 层次 | 主要覆盖 |
| --- | --- |
| [单元测试](../packages/devtools-agent/test) | 文件原子修订、路径、源码与 HTTP/Network 契约、QuickJS、上下文压缩、skill 挂载、验收反例 |
| [浏览器测试](../packages/devtools-agent/test/browser) | 实际扩展、F12/CDP、原生可信输入、导航与重建控件、取消、文件回执、面板和会话恢复 |
| 真实模型回放 | 相同任务下的自主调用、产物、成本和失败；需单独配置模型与页面状态 |

测试名称和完整清单以 test 目录、package scripts 与 Playwright 为准，不在 README 再维护一份逐文件清单。

MCP 单元和浏览器测试使用本地模拟 HTTP/SSE/OAuth 服务，覆盖工具注册、参数与结构化结果、PKCE/刷新、取消、站点配置/授权隔离、跨站后的旧操作拒绝、站点清理、迟到授权回调及旧全局配置的显式迁移，不使用个人 MCP 地址或授权。公开服务的可选只读 smoke test 使用 [DeepWiki 官方 MCP](https://docs.devin.ai/work-with-devin/deepwiki-mcp)，验证当前 site 的模型工具注册及读取公开仓库目录；默认不让外部网络影响本地 suite。完成构建与 fixture 生成后可运行：

```sh
MONKEYAGENT_PUBLIC_MCP=1 pnpm --filter @monkeyagent/devtools-agent test:browser public-mcp.spec.ts
```

该 smoke test 使用模拟模型控制调用，验证真实 MCP 链路；不能据此声称真实模型的工具选择能力或效率。真实模型测试单独使用隔离 profile，其服务地址、授权和任务内容不写入源码、默认配置或测试用例。

## 导出调试证据

### Agent 面板可用

在右上角 **More actions** 菜单点击 **Export debug pack**，下载当前 session 的 `monkeyagent-debug-<站点>-<时间>.zip`。

| 路径 | 内容 |
| --- | --- |
| manifest.json | 格式/扩展版本、范围、数量与局限 |
| settings.json | 模型配置，不含 API Key |
| agent/ | 导出时重建的 system prompt、工具 schema、docs 与 skills |
| session/ | 对话、模型消息、run、工具操作、REPL 历史、可读 transcript |
| workspace/ | 绑定、当前文件及文本工件 |
| browser/ | 目标标签页与当前内存中的 CDP 事件 |

导出实现位于 [src/debug/](../packages/devtools-agent/src/debug)。截图正文不导出；/source 是临时视图，不自动导出索引和正文。API Key、常见认证字段和认证 URL 会遮盖，文件/网页内容仍需检查后再分享。导出的提示词与文档按导出时状态重建，不能逐句归因于更早执行时的版本。

### 面板无法打开

在扩展管理页打开 Monkey 的 Service Worker Console，粘贴运行 [export-debug-data.js](../packages/devtools-agent/scripts/export-debug-data.js)。成功后 JSON 进入剪贴板，保存为本地文件。默认选择最近 session；指定任务时修改脚本顶部 sessionId，使用它打印的会话列表。

脚本只读 Agent 数据库，不读取 Monkey 其他数据库；导出当前模型配置但不含密钥。原始模型 HTTP 流、完整浏览器历史事件并未持久化；旧任务可能没有逐步 token 用量。需要当前事件时，在关闭 F12/重载前先通过 Debug REPL 保存：

```js
const events = [];
let after = 0;
for (;;) {
  const batch = await browser.events({after,limit:200});
  if (!batch.length) break;
  events.push(...batch);
  after = batch[batch.length-1].seq;
}
const path = `/workspace/debug-events-${Date.now()}.json`;
await fs.write(path, JSON.stringify(events));
return {path,count:events.length};
```

这条可选 REPL 会创建工作区文件。缓冲已淘汰或关闭 F12 后丢失的事件不能补回；读取日志与诊断规则见[调试指南](../packages/devtools-agent/src/agent/guides/debugging-workflow.md)。

## 公共网站与 skill 回放

[public-site-benchmark.ts](../packages/devtools-agent/scripts/public-site-benchmark.ts) 固定四题：Books 首页提取/筛选源码、Quotes 两页提取、The Internet 异步控件。

```sh
pnpm --filter @monkeyagent/devtools-agent test:public-sites --all
# 单项前先建立参考数据和缓存
pnpm --filter @monkeyagent/devtools-agent test:public-sites --prepare
MONKEYAGENT_PUBLIC_CASE=controls MONKEYAGENT_VARIANT=after \
  pnpm --filter @monkeyagent/devtools-agent test:public-sites
```

公开测试使用独立模型配置和新建运行 profile，不读取私人页面轨迹、登录态或初始工作区。运行前先构建完整扩展，通过 `test:public-sites --setup` 在隔离的 Agent 面板配置模型；密钥仅保存在本地 profile。将要比较的两版 `agent/` 目录分别保存到 `debug/public-site-benchmark/bundles/before-agent` 和 `after-agent`，再执行回放。驱动从原网页建立独立参考，模型不知道验收答案；空工作区、相同提示词、无途中人工引导。每轮最多 8 分钟或 70 次调用。成对执行交替顺序；单项执行在报告中标为 single-variant。

| 环境变量 | 用途 |
| --- | --- |
| MONKEYAGENT_PUBLIC_BUNDLES | 冻结构建目录，默认 debug/public-site-benchmark/bundles |
| MONKEYAGENT_PUBLIC_MODEL_PROFILE | 隔离模型配置目录，默认 debug/public-site-benchmark/model-profile |
| MONKEYAGENT_PUBLIC_OUTPUT | 独立报告目录，默认 debug/public-site-benchmark |
| MONKEYAGENT_PUBLIC_CACHE | 共用读取缓存目录；含 Set-Cookie 响应不落盘 |
| MONKEYAGENT_BASELINE_BUNDLE | MONKEYAGENT_PUBLIC_BUNDLES 下的基线构建目录，默认 before-agent |
| MONKEYAGENT_BASELINE_REVISION | 报告中的基线标签，默认 2c240f3a |
| MONKEYAGENT_PUBLIC_CASE / MONKEYAGENT_VARIANT | 单项选择：books/quotes/controls/filter，before/after |

例如技能对照使用已保存的 `helpers-v14-agent`、标签 `interface-helpers-v14`，另设 `debug/public-site-benchmark-skills` 报告目录，避免覆盖早期结果。不要用当前重新构建的 Agent 覆盖历史构建后仍沿用旧标签。

数据题严格比对字段、值、数量和顺序。控件题检查按钮点击前的勾选、存在、启用和输入值，以及最终状态；验证逻辑见 [public-site-validation.ts](../packages/devtools-agent/test/public-site-validation.ts)。源码题只在模型结束后由驱动检查筛选、清空、重置和原数据保留，不验证安装。临时运行 profile 结束后删除，产物、轨迹和截图保留。

## 记录与更正

报告应包含原提示词、模型配置、构建身份、原始 operations、产物与独立验收。缓存和运行顺序需标注；累计输入 token 含重复历史，墙钟时间含服务和生成开销。

发现验收漏洞时保留原自动结果，追加复核证据并更正最终 verdict；不能只保留成功重跑。预设功能检查、成对模型比较、单版本补测分别记录。现有结果和验收范围统一见[评估记录](agent-evaluation.md)。
