# DevTools Agent 当前架构

维护日期：2026-12-03。本文解释已经实现的模块与运行语义；构建/加载见[包 README](../packages/devtools-agent/README.md)，精确参数见[运行时文档索引](README.md#agent-运行时文档)，后续候选项见[能力状态](agent-browser-helpers-plan.md)。

## 模块边界

Agent 是独立的 `packages/devtools-agent/` 包，随 Monkey 的 Chromium MV3 构建发布。React、AI SDK、CodeMirror、QuickJS/WASM、IndexedDB 与模型调用在包内；Monkey 提供 ScriptStoreAdapter 对应的脚本管理能力。既有 MCP 功能保持独立。

| 模块 | 职责 | 源码入口 |
| --- | --- | --- |
| DevTools Controller | inspected tab、面板通信、执行队列、模型循环、持久化与工具分派 | [controller.ts](../packages/devtools-agent/src/devtools/controller.ts) |
| 面板 | 对话、文件/上传、Changes、Debug、模型设置、草稿状态 | [panel/](../packages/devtools-agent/src/panel) |
| Agent | 六个工具、文件操作、输出、上下文压缩、提示词与技能索引 | [agent/](../packages/devtools-agent/src/agent) |
| MCP 客户端 | 远程服务配置、OAuth/PKCE、工具发现与动态注册 | [mcp/](../packages/devtools-agent/src/mcp) |
| REPL | QuickJS Worker、异步宿主调用、取消、执行限制与语法定位 | [repl/](../packages/devtools-agent/src/repl) |
| 浏览器 | 原生 debugger、页面观察/动作、资源与 F12 Network | [browser/](../packages/devtools-agent/src/browser) |
| 工作区 | 站点隔离、文件修订、session、工件和只读资源 | [workspace/](../packages/devtools-agent/src/workspace) |
| 脚本服务 | 导入、安装、启停、绑定、版本和验证记录 | [scripts/](../packages/devtools-agent/src/scripts) |
| 宿主适配 | Monkey 脚本读取/保存/启停及版本读取 | [agent-script-api.js](../src/background/utils/agent-script-api.js) |

Agent 不直接依赖 Monkey 的业务数据库、Vue 页面或通用设置模块。适配 DTO 定义以 [protocol/types.ts](../packages/devtools-agent/src/protocol/types.ts) 为准；不在设计文档复制第二份接口。

## 执行链路

```mermaid
flowchart TD
  Panel[React Agent 面板] <-->|MessageChannel| Controller[DevTools Controller]
  Controller --> Loop[AI SDK ToolLoopAgent]
  Loop --> Model[配置的模型 API]
  Loop --> Files[Read / Write / Edit / Glob / Grep]
  Loop --> Repl[repl]
  Files --> Workspace[独立 IndexedDB 工作区]
  Repl --> Worker[QuickJS Worker]
  Worker <-->|宿主调用| Controller
  Controller --> Browser[BrowserSession / Network]
  Browser --> Page[绑定网页及 owned child sessions]
  Controller --> Scripts[ScriptService]
  Scripts --> Adapter[ScriptStoreAdapter / Monkey]
  Controller --> Resources[只读 docs / skills]
```

`devtools.html` 取得 inspectedWindow.tabId 并启动 Controller；可见面板负责展示和输入。切换 F12 内置面板不会停止执行，切换浏览器活动标签页也不会改变绑定目标。关闭 F12 会结束运行，不提供脱离 DevTools 的后台 Agent。

模型、手动 REPL、编辑器安装操作共用一条串行队列。AI SDK 管理多轮工具循环，模型结束或用户停止时退出；**当前没有固定的 30-step 上限**。旧方案中的建议值不是当前行为。

工具结果保留执行状态、值/错误、耗时、观察、工件与诊断。可恢复参数错误进入下一轮；终止连接错误与取消单独保存。运行中追加要求在步骤边界进入上下文，未消费的要求保留待继续发送。

## 执行环境与能力分层

- QuickJS 运行模型生成的 JavaScript，支持 await、显式 return 与跨调用 state；不提供 Node、shell 或 DOM。
- 页面 JavaScript 经 browser.evaluate 的字符串表达式执行；浏览器低层逃生口保留 CDP 参数和原始结果。
- state/inspect 与 click/type/等待是薄 helper，不是新的 locator 或浏览器对象平台。
- 原生 Network 历史读取与新建扩展 HTTP 请求是两套语义，不互相隐式重放。
- API 层保证契约和通用能力，文档与 skill 指导工作流；模型误用不触发自动猜参数或业务选择器修正。

精确类型、单位、限额和别名分别归 [REPL](../packages/devtools-agent/src/agent/guides/repl-api.md)、[浏览器](../packages/devtools-agent/src/agent/guides/browser-api.md)、[文件](../packages/devtools-agent/src/agent/guides/file-tools.md)、[HTTP](../packages/devtools-agent/src/agent/guides/http-api.md)、[Network](../packages/devtools-agent/src/agent/guides/networks-api.md) 和[输出](../packages/devtools-agent/src/agent/guides/tool-output.md)手册维护。

## 工作区、资源与会话

工作区按站点 eTLD+1（含私有后缀）隔离：同站子域、协议和端口共享文件/脚本绑定，session 独立保存对话与运行。IP 和 localhost 按主机名。优先使用浏览器 publicSuffix 接口，失败时用打包的 tldts 规则，不联网获取规则。

| 虚拟根 | 内容 | 写入与展示 |
| --- | --- | --- |
| /workspace | 当前脚本和任务文件 | 可编辑；Files 抽屉 |
| /artifacts | 工具全文、图片等工件 | 只读；文本可分页查看/下载 |
| /docs | 精确 API 文档 | 只读；按需加载 |
| /skills | 短任务工作流 | 只读；模型通过 Read 等现有工具访问 |
| /source | 当前页面及 owned child targets 的源码 | 临时只读；仅工具按需发现 |

默认 Files 树提供 workspace/docs/artifacts；source 和 skills 不因此承诺额外的目录 UI。资源目录返回元数据，正文在读取时加载，源码不自动持久化。

Read/Write/Edit 与 REPL 文件读写共用观察修订；底层事务比较当前 revision，拒绝并发覆盖。人工自动保存遇冲突保留草稿。普通工作区文件只保留当前内容，宿主中的脚本按 scriptId 保留最近 20 个变化版本；未变化的保存与启停不生成代码版本。Changes 的恢复只载入草稿，安装前仍检查外部修改。

IndexedDB 保存 workspaces、sessions、files、conversations、runs、operations 与 artifacts；旧数据迁移保留 session 和当前内容，同名不同内容保存迁移副本。API Key 保存在独立扩展配置项，不进入工作区、提示词、REPL 或调试导出。

远程 MCP 配置与 OAuth 凭据保存在按 site workspaceId 分区的独立扩展配置项，配置锁与授权锁也按站点隔离；只有当前 site 启用的服务会注册到模型，同名服务可在其他站点配置不同端点和授权。面板显示作用域，所有配置/测试/授权 RPC 携带预期 workspaceId，跨站导航后旧操作会被拒绝，设置页和草稿关闭。每次任务开始发现本站启用服务的完整分页工具列表，以服务名前缀避免与内置工具重名；保留服务端 JSON Schema，工具定义进入该次 run 记录和上下文预算。工具经原串行执行队列调用，沿用操作记录、输出持久化、取消及 unknown 语义，任务结束关闭客户端。连接/授权失败会明确终止任务，要求重新授权时由用户在面板操作，不在模型循环中弹登录窗口。

站点清理会删除本站 MCP 配置及授权，其他站点和全局模型配置保留。OAuth 凭据写入在站点配置锁内校验配置和 generation；清理后即使重加同名服务，旧授权回调也不能写回。旧版全局 MCP 配置只作为未启用的迁移来源，用户在目标站点明确导入后，配置和已有授权才移入该站点，随后删除旧全局来源，不复制给所有站点。

MCP 使用打包的 AI SDK 客户端，支持远程 Streamable HTTP 与旧 SSE，OAuth 通过 chrome.identity 完成动态客户端注册、PKCE、回调校验和 token 刷新。自动注册不可用的服务可使用预先取得的 Bearer token 或自定义请求头；不承诺启动本地 stdio 进程、MCP Apps、资源/提示词 UI 或任意本机命令。

## 会话生命周期

| 场景 | 行为 |
| --- | --- |
| 同站刷新/导航 | 保留工作区，重新获取失效的上下文和句柄 |
| 跨站导航 | 停止当前任务，切换目标站点工作区/session |
| 停止/超时 | 取消模型和待执行工具；终止 Worker 状态；不回滚已发出的操作 |
| 关闭/重开 F12 | 保存文件、对话与记录；恢复该标签页的历史选择，不重放工具 |
| 同 session 多窗口 | Web Locks 保证执行独占；快速重开等待旧窗口释放 |
| Clear context | 停止并清除本段消息、队列、REPL 临时状态与摘要，保留文件/绑定/模型设置 |
| New session | 创建独立对话，继续使用本站共享文件 |
| Delete session | 从历史列表确认删除会话、消息、运行/操作记录及该会话工件；保留共享文件与脚本绑定。删除当前会话时先停止任务，再创建空会话；被其他窗口占用的会话需先关闭对应窗口 |
| Clear site data | 从更多操作确认清理本站全部 Agent 数据；停止同站所有 Agent 窗口任务，清除会话、文件、工件、运行/操作记录、绑定和本站 MCP 配置/授权，再打开空工作区 |

站点清理沿用工作区站点范围（同一 eTLD+1，包含私有后缀），确认框显示具体站点。已安装的 Monkey 脚本及其版本、全局模型配置、其他站点数据和网页 cookies/storage 均保留。普通 Controller 持有共享工作区 Web Lock；清理方先排队独占锁，通过 BroadcastChannel 通知同站窗口停止并等待持久化和手动写入完成，再执行一次跨 store 删除事务。窗口恢复时重新获取共享锁、工作区和会话；工作区 generation 变化同时清除面板内的编辑草稿。上述删除仅由面板 RPC `session.delete(id)` / `workspace.clear(workspaceId)` 提供，不暴露为模型工具。

后台生命周期模块根据 DevTools Port 断开清理连接，不承载模型循环。操作开始/结束/未知状态按 operationId 保存；unknown 或部分失败后先查当前效果，不自动重放。浏览器事件是有界内存缓冲，完整历史不能由重新打开 F12 恢复。

## 上下文与按需 skill

系统包含工具、目标、目录元数据和技能名称/描述/路径，文件、源码、网络正文和 skill 正文按需读取。技能注册使用打包 Markdown，复用虚拟文件系统，不新增加载工具、执行权限或插件框架。

自动压缩阈值默认 64000 tokens，0 关闭，正数至少 1024。它是结合输入估算和 provider 用量的阈值，不是精确窗口识别。到完整工具边界后用同模型做无工具摘要，保留最近交互与最新要求；摘要/覆盖边界按 session 持久化，原始对话不改写。

只有正常结束且有效缩小输入的摘要才替换上下文；截断、空内容、超限或请求/保存失败时继续使用原上下文，本轮不重复自动尝试。压缩不重启 REPL 或重放操作，刷新面板仍会重建 Worker。技能正文已不在上下文时允许重新读取。

## 脚本事实与验证

保存、安装、注入、行为通过是不同状态。ScriptService 导入到新工作区路径，apply 使用宿主保存链路，保存本身不刷新页面。安装前重读宿主以发现外部修改；这不是与 Monkey 编辑器的跨模块原子 CAS。

scripts.verify 记录当前已安装修订上的最新布尔检查，不是测试套件，也不自动关联导航。工作区/宿主变化或禁用会使旧 verification 不再有效。模型应按用户任务分别处理源码交付、安装、数据与交互，不把驱动 eval 当成真实 Monkey 注入。

具体状态和字段以[脚本 API](../packages/devtools-agent/src/agent/guides/script-api.md)为准。验证质量、失败更正和当前安装限制见[评估记录](agent-evaluation.md)。

## 构建与依赖

Vite 独立生成 DevTools、面板、Worker、WASM 和清理入口，宿主构建复制到 agent 目录；React 等资源不进入 Monkey 普通页面公共 bundle。代码、依赖与 WASM 随包，不从 CDN 加载运行时代码。

普通 UI 开发使用 Vite/Mock adapter；真实浏览器与注入测试使用构建扩展。MV3 集成与其他构建目标分开，模块内部使用 chrome API。组件来源和许可见 [THIRD_PARTY.md](../packages/devtools-agent/THIRD_PARTY.md)。

首版边界仍为单 Agent、绑定网页、JavaScript userscript 与现有文件系统。完整 Playwright/locator、多标签页管理、Node/npm、虚拟终端、远程控制和 Firefox 调试后端不因参考其他 harness 自动进入范围。

整理前完整方案及组件选型依据保留在[历史快照](archive/devtools-agent-design-before-consolidation.md)。
