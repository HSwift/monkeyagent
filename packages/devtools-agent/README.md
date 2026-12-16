# DevTools Agent

运行在 Chromium F12 中的 Violentmonkey Agent：通过对话读取页面、提取数据、操作控件，以及编写、安装和验证用户脚本。模型循环、工作区、QuickJS REPL 与界面属于本包，Monkey 通过脚本适配器接入。

[文档索引](../../docs/README.md) · [架构](../../docs/devtools-agent-design.md) · [当前能力与后续范围](../../docs/agent-browser-helpers-plan.md) · [测试与调试](../../docs/agent-testing.md) · [实验结果](../../docs/agent-evaluation.md)

## 构建和使用

在仓库根目录执行：

```sh
pnpm install
pnpm build:mv3
```

1. 在 Chromium 扩展管理页开启开发者模式，加载 `dist-mv3/`。
2. 开启 Monkey 的 **Allow User Scripts / 允许用户脚本**，用于真实脚本注入。
3. 打开目标网页和 F12，选择 Agent；窄窗口中可能在更多面板菜单内。
4. 在 Agent 设置填写兼容 Chat Completions 的 Base URL、模型 ID 和 API Key。Base URL 通常到 `/v1`，不含 `/chat/completions`。
5. 描述任务范围。源码交付、只读提取、操作页面和安装脚本使用不同的完成条件。

Agent 只进入 MV3 构建；普通 `pnpm build` 保留原 MV2 目标。生产使用不依赖 Vite、本地服务或 CDP WebSocket。修改构建后重新加载扩展并重新打开 F12。

## 独立开发

```sh
pnpm agent:dev
```

打开 `http://127.0.0.1:5173/panel.html`。普通 UI 预览使用 MockScriptStore 与真实 IndexedDB/QuickJS/AI SDK，不伪造网页调试成功。

```sh
pnpm agent:build
pnpm --filter @monkeyagent/devtools-agent fixture
```

加载 `packages/devtools-agent/fixtures/extension/` 可验证同一 Controller、面板、Worker、WASM、CSP 和 debugger 链路；它不模拟 Monkey 网页注入。宿主持续构建使用 `pnpm dev:mv3`。

## 能力和文档入口

模型内置六个工具：Read / Write / Edit / Glob / Grep / repl。页面预览、click/type/条件等待、浏览器原生协议、文件与脚本管理通过 REPL 提供；完整能力状态以[当前清单](../../docs/agent-browser-helpers-plan.md)为准。启用的远程 MCP 服务会额外注册顶层工具。

更多操作中的 **MCP servers** 为当前 site 添加远程 Streamable HTTP 或 SSE 服务，支持 Bearer token、自定义请求头及自动客户端注册的 OAuth/PKCE。侧栏用两行卡片显示服务基础信息，并提供启停开关；点击卡片，在弹窗的 **Configuration / Tools** 页签编辑配置、连接/授权，或搜索工具、展开参数。工具列表首次打开时加载，可手动刷新。site 沿用工作区的 eTLD+1 范围（含私有后缀），同站子域共享，设置页显示具体站点；配置与授权按 site 隔离，只有本站启用的服务会在任务开始时连接。模型按 `mcp_<服务名>__<工具名>` 直接调用服务端参数，不经 REPL；修改配置在下一次任务生效。调用使用现有串行队列、取消和运行记录，清理站点数据会一并删除本站 MCP 配置与授权。本包不启动本机 stdio 进程。

之前的全局 MCP 配置不会自动生效。可在目标 site 的 MCP 设置页点击 **Import previous configuration**，将旧配置及已有授权移入该站点，其他站点不会继承。

任务流程通过[数据提取](src/agent/skills/extract-page-data/SKILL.md)、[页面交互](src/agent/skills/interact-with-page/SKILL.md)、[用户脚本开发](src/agent/skills/develop-userscript/SKILL.md)三个 skill 按需读取。系统只提供名称、描述和路径，正文位于只读 `/skills/<name>/SKILL.md`。

[运行时总入口](src/agent/guides/agent-guide.md)负责路由，[REPL 契约](src/agent/guides/repl-api.md)解释返回值与变量生命周期。浏览器、文件、脚本、HTTP、Network 和输出各自维护单独手册，不在 README 复制参数。

Files 的 New file 弹窗可创建文件或上传 UTF-8 文本（最多 2 MiB 文件字节），同名时需更换路径。Changes 的 Restore to editor 只恢复草稿，仍需显式安装。Debug 提供手动 REPL 和运行证据。人工草稿与并发修订独立处理，Enter 发送、Shift Enter 换行，Ctrl/⌘ + `.` 停止执行。

Session history 中每条会话旁的删除按钮可删除该会话；删除当前会话会停止任务并打开空会话，共享文件保留。更多操作中的 **Clear site data** 清除确认框所示站点的全部 Agent 会话、文件、工件、运行记录和脚本绑定，并停止同站其他 Agent 窗口中的任务。已安装的油猴脚本及版本、模型配置、其他站点和网页自身数据保留。

模型设置中的 **Context window (tokens)** 显示服务端报告的上下文窗口。点击 **Detect** 可重新读取，也可以手动输入 token 数，清空后恢复使用报告值。自动压缩使用设定阈值与有效窗口中的较小值，阈值为 0 时关闭。会话恢复、跨站切换、Clear context 和存储规则见[架构](../../docs/devtools-agent-design.md)。

## 检查和调试

```sh
pnpm --filter @monkeyagent/devtools-agent check
pnpm agent:test
pnpm agent:test:browser
```

调试包从右上角 **More actions → Export debug pack** 导出；面板不可用时有 Service Worker 导出脚本。具体方法、公开网站模型回放及本地准备要求统一见[测试与调试](../../docs/agent-testing.md)。模拟模型浏览器测试不能证明真实模型效率，实验结论与失败更正统一见[评估记录](../../docs/agent-evaluation.md)。

组件来源和许可见 [THIRD_PARTY.md](THIRD_PARTY.md)。构建生成 THIRD_PARTY_LICENSES.txt 并随扩展发布。
