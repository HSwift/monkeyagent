# 项目文档索引

Agent 当前文档按“使用、架构、能力状态、验证证据”组织。接口参数以随扩展打包的 API 手册为准，历史方案不再承担当前使用说明。

## 从哪里开始

| 目的 | 入口 |
| --- | --- |
| 构建、加载扩展、配置模型、开发预览 | [Agent 包 README](../packages/devtools-agent/README.md) |
| 理解模块边界、执行链路、会话与存储 | [当前架构](devtools-agent-design.md) |
| 查询已实现能力、尚未实现的候选项和取舍 | [能力状态与后续范围](agent-browser-helpers-plan.md) |
| 运行测试、导出调试包、准备真实模型回放 | [测试与调试](agent-testing.md) |
| 阅读公共网站对照和 skill 补测结论 | [轨迹与实验评估](agent-evaluation.md) |

## Agent 运行时文档

以下文件随扩展打包，不是另一套面向维护者的设计方案。

手册中的 `/docs/...`、`/skills/...` 是 Agent 虚拟路径；下表链接指向仓库中的实际源文件。

| 文档 | 唯一负责的内容 |
| --- | --- |
| [总入口](../packages/devtools-agent/src/agent/guides/agent-guide.md) | 选择 skill 和 API 手册，不重复各接口参数 |
| [REPL 契约](../packages/devtools-agent/src/agent/guides/repl-api.md) | 执行环境、变量生命周期、直接返回值与外层工具结果、通用诊断 |
| [浏览器 API](../packages/devtools-agent/src/agent/guides/browser-api.md) | 页面预览、原生动作、等待、导航、CDP、上下文和浏览器事件 |
| [文件 API](../packages/devtools-agent/src/agent/guides/file-tools.md) | 路径、读写修订、全文/范围、源码、Glob/Grep |
| [输出与工件](../packages/devtools-agent/src/agent/guides/tool-output.md) | 自动大结果保存、显式 output_file、输出阶段错误与恢复 |
| [脚本 API](../packages/devtools-agent/src/agent/guides/script-api.md) | 导入、安装、启停、版本、已安装脚本验证 |
| [HTTP](../packages/devtools-agent/src/agent/guides/http-api.md) / [Network](../packages/devtools-agent/src/agent/guides/networks-api.md) | 新建扩展请求 / 读取已有 F12 请求；两者不合并成一个语义 |
| [调试工作流](../packages/devtools-agent/src/agent/guides/debugging-workflow.md) | 日志游标、失败诊断、断言覆盖和证据边界 |

任务流程保留在三个短 skill：[数据提取](../packages/devtools-agent/src/agent/skills/extract-page-data/SKILL.md)、[页面交互](../packages/devtools-agent/src/agent/skills/interact-with-page/SKILL.md)、[用户脚本开发](../packages/devtools-agent/src/agent/skills/develop-userscript/SKILL.md)。系统提供元数据和虚拟路径，模型通过已有 Read 按需读取正文与引用文档。

## 其他功能与历史

- [Userscript MCP handlers 与结构化结果](mcp-script-results.md)：独立于 Agent 面板的功能，不并入 Agent API 手册。
- [历史快照](archive/README.md)：保留整理前的需求、设计、包 README 和公开页面轨迹评估；只作历史证据。
- [旧页面工具需求入口](agent-page-tools-requirements.md)和[旧轨迹评估入口](agent-debug-trace-1-review.md)保留导航，当前内容已合并到上述文档。

## 维护约定

接口变更更新对应 API 手册；任务经验更新对应 skill；能力交付状态更新能力清单；测试方法更新测试指南；新的测量和失败更正写入评估记录。README 与设计文档使用链接，不再维护第二份参数或实验表格。

`debug/` 和对照构建是本地证据，不保证出现在新 checkout。文档标明实际验证范围；调用数、工具执行成功、任务通过和安装成功分别陈述。

仓库测试仅使用公开页面或合成夹具；私人站点轨迹保留在被 Git 忽略的本地目录，不进入源码、测试和文档。
