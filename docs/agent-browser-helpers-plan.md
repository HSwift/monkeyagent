# Agent harness 当前能力与后续范围

维护日期：2026-12-02。此文件合并原页面工具 R1–R6 需求与 helper 方案的当前状态。参数和返回值以 API 手册为准；历史设计和公开页面实验分别见[历史快照](archive/README.md)与[评估记录](agent-evaluation.md)。

## 取舍原则

围绕数据提取、页面交互和用户脚本开发等公开网站任务，优先解决已经看到的重复探索、数据搬运和接口不一致。接口补通用能力与自洽契约，skill 处理流程与用法；不把每次模型误用变成新接口或隐式兼容。

浏览器与文件能力继续使用 Read / Write / Edit / Glob / Grep / repl 六个内置工具，浏览器能力仍经现有 QuickJS REPL、Controller 与原生 CDP，不构建完整 browser harness 平台。用户配置的远程 MCP 工具单独动态注册，接入方式见[包 README](../packages/devtools-agent/README.md)。

## 已实现

| 能力 | 当前范围 | 权威契约 |
| --- | --- | --- |
| 文件与修订 | 命名工具和 fs 共用观察 revision；全文/字符范围、读写/删改/重命名 | [文件 API](../packages/devtools-agent/src/agent/guides/file-tools.md) |
| 页面预览 | bu.state 紧凑 AX、当前 dialog/main 优先；inspect_element 聚焦结构与链接 | [浏览器 API](../packages/devtools-agent/src/agent/guides/browser-api.md) |
| 页面动作与等待 | 数字 backendDOMNodeId 点击、input/textarea 替换/清空、条件等待并返回当前 ID；主文档范围 | [浏览器 API](../packages/devtools-agent/src/agent/guides/browser-api.md) |
| 原生协议与导航 | 保留 browser.send 原生 CDP；既有 evaluate/navigate/reload/contexts/events | [浏览器 API](../packages/devtools-agent/src/agent/guides/browser-api.md) |
| 源码与搜索 | /source 按需发现；Grep 字符窗口；身份、缓存、扫描范围与迟到结果检查 | [文件 API](../packages/devtools-agent/src/agent/guides/file-tools.md) |
| 新 HTTP 请求 | 扩展侧 http.request，固定正文结构与取消/限额 | [HTTP](../packages/devtools-agent/src/agent/guides/http-api.md) |
| 历史 Network | 复用原生 F12 HAR 和 getContent，按需读取、不重放请求 | [Network](../packages/devtools-agent/src/agent/guides/networks-api.md) |
| 输出与工件 | 显式 output_file、自动大结果保存、分页读取和结果卡下载 | [输出](../packages/devtools-agent/src/agent/guides/tool-output.md) |
| 脚本管理 | 导入、安装、启停、宿主版本与 scripts.verify；browser.verify 兼容保留 | [脚本 API](../packages/devtools-agent/src/agent/guides/script-api.md) |
| 诊断 | 参数签名、宿主 code/details、语法位置、undefined 警告；不重写原生协议 | [REPL](../packages/devtools-agent/src/agent/guides/repl-api.md)、[调试](../packages/devtools-agent/src/agent/guides/debugging-workflow.md) |
| 上下文与 skill | 最小摘要压缩、三个按需工作流、只读 /skills 与文档 | [架构](devtools-agent-design.md#上下文与按需-skill) |

已有结果卡片/文件查看器的下载，不等于已经实现一个通用下载 REPL helper。

## 尚未注册的候选接口

下表是候选，不应在模型指南里写成可调用能力；是否实施仍需独立收益证据。

| 候选 | 原因与边界 |
| --- | --- |
| save_page_text | 大文本直接保存为现有工件，避免模型搬运多 MB 字符串；仅文本，不扩展通用数据引用系统 |
| download_file / wait_for_download | 工作区文本下载与同次下载回执；不隐式重触发，不扩展完整浏览器下载平台 |
| drain_events | 在现有 seq 缓冲上减少读旧日志和游标错误；先验证比已有 events 分页多出的收益 |
| js / cdp / reload / wait 别名 | 历史命名对齐提案，当前未注册；继续使用 browser.evaluate/send/reload 与 sleep |
| AX 局部范围或导航压缩 | 无 main landmark 的页面可能被侧栏占预算；不默认引入 DOM/AX 融合或 diff 缓存 |

暂不引入 PageDataRef、通用 artifact 转换系统、locator/Playwright 对象树、AX WASM、多标签页平台、Node 服务、上传/剪贴板/拖拽完整动作集。原生 select、contenteditable、子 frame 的高层动作不属于当前 type helper 范围，按真实需求另评。

## 原需求的归属

| 原编号 | 当前状态与文档位置 |
| --- | --- |
| R1 /source、R1.2 字符窗口 | 已实现，文件 API |
| R2 扩展 HTTP | 已实现，HTTP API |
| R3 evaluate 与错误 | 已实现固定字符串求值、错误位置/预览和宿主详情；函数入参未加入 |
| R4 原生 Network | 已实现，Network API |
| R5 显式输出、大结果与压缩 | 已实现，输出 API 和当前架构 |
| R6 语法定位与研究项 | 位置诊断已实现；历史大响应扩展、state 自动镜像等未作为本轮承诺 |

原草案的目标百分比、工期、候选参数及未复核统计保留在[页面工具需求快照](archive/agent-page-tools-requirements-before-consolidation.md)，不是当前交付保证。

## 参考实现的采用边界

Browser Use 提供常见动作命名和替换输入等语义参考；Codex 提取包提供观察输出、聚焦 DOM 和事件游标思路。保留当前 REPL/CDP 形式，不复制其服务、完整动作集、对象树或生命周期平台；外部展示索引不当作本项目 backendDOMNodeId。

这些是当时固定版本的静态比较，不是当前第三方产品能力或性能保证。当前接口以本项目的运行时注册和 API 手册为准。

## 后续如何推进

先看[实验记录](agent-evaluation.md)确认问题属于缺能力、契约、模型误用还是验收漏洞，再决定接口、文档或 skill 的改动。新能力同时对齐运行时注册、参数校验、Controller 分派和对应手册；不要仅复制工具名。

验证方法统一在[测试指南](agent-testing.md)。需要模型效率结论时固定同任务/模型/范围，保留失败和更正；单版本补测、实现阶段和完整任务分别报告。
