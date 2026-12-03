# OmniWeaver 架构理论解释

> **状态**：理论沉淀稿，待后续优化  
> **最后更新**：2026-10-27  
> **用途**：解释 OmniWeaver 当前平台设计背后的架构理论与模式，供评审、设计讨论和后续演进使用。  
> **注意**：本文是解释性文档，不是新增功能规格；具体实现以代码和其他设计文档为准。

---

## 0. 一句话结论

OmniWeaver 最准确的理论定位是：

> **一个以微内核为基础、控制面与数据面分离、通过能力契约进行延迟绑定的可扩展平台。**

英文可表述为：

> **A microkernel-based, data-driven platform where AI authors sandboxed extension artifacts through capability contracts, while deterministic runtime executes them.**

更短：

> **Stable kernel, extensible artifacts, AI as control plane.**

---

## 1. 为什么需要理论解释

平台设计中已经出现这些特征：

- 平台代码固定，通过 Docker 部署
- 数据源、工作流、页面以数据形式入库
- AI 修改的是上层定义，不是内核
- 运行时确定性执行，AI 不参与每次采集
- 外部 Agent 通过 MCP 使用平台能力
- 插件、适配器、Skills、Roles 都可扩展
- 写入前需要编译、预览、校验

这些不是单一模式，而是多个架构理论的组合。  
把它们拆清楚，可以避免两个问题：

1. 用一个口号解释所有设计，导致过度简化。
2. 为了符合某个模式，增加不必要的抽象。

---

## 2. 理论分层

不同理论回答不同问题：

| 层次 | 理论 | 回答的问题 |
|---|---|---|
| 设计原则 | 开放封闭原则 OCP | 如何扩展而不反复修改核心 |
| 结构模式 | 微内核 / 插件架构 | 核心和扩展如何分工 |
| 边界模式 | 六边形架构 / 端口与适配器 | 核心如何隔离外部工具 |
| 运行模式 | 控制面 / 数据面 | AI 和确定性执行如何分离 |
| 扩展机制 | 延迟绑定 / 解释器 / DSL | 为什么代码可以入库并运行时加载 |
| 治理原则 | 机制与策略分离 | 哪些属于内核，哪些属于上层 |
| 演进模式 | 自适应系统 / MAPE-K | AI 如何监控、诊断和修复 |
| 部署模式 | 不可变基础设施 | 为什么平台镜像不原地修改 |
| 数据模式 | 预设 + 覆盖 | 官方默认内容如何被用户/AI 覆盖 |
| 演化节奏 | Shearing Layers / 分层变化速度 | 哪些层应该稳定，哪些层应该快速变化 |
| 安全模型 | 能力模型 | AI 能做什么，不能做什么 |

这些理论不是互斥的。  
它们分别解释平台的不同侧面。

---

## 3. 开放封闭原则（OCP）

### 3.1 原意

Bertrand Meyer 提出的 Open-Closed Principle：

> 软件实体应该对扩展开放，对修改关闭。

在代码层面，它通常意味着：

```text
新增能力时
  → 通过接口、插件、配置扩展
  → 不修改已有核心实现
```

### 3.2 与 OmniWeaver 的关系

OmniWeaver 确实体现了 OCP：

```text
平台内核稳定
数据源、工作流、页面通过数据/插件扩展
AI 修改上层定义，不直接改内核
```

但需要注意：

> OCP 只在一个**已经定义好的扩展面**上成立。

如果平台要新增一种全新的扩展类型，例如：

- 从数据源扩展到工作流
- 从 HTTP 工具扩展到 Browser MCP
- 从单 Agent 扩展到多 Agent 编排

内核仍然需要演进。

因此更准确的说法是：

```text
内核的日常运行不修改
扩展通过契约完成
但扩展面本身仍会演进
```

### 3.3 结论

OCP 是一个重要原则，但**不是完整架构解释**。  
它不能单独解释：

- 沙箱
- 控制面/数据面
- MCP
- 运行时加载
- AI 修复

这些需要其他理论补充。

---

## 4. 微内核架构 / 插件架构

### 4.1 结构

Microkernel / Plug-in Architecture 是当前最贴近 OmniWeaver 的结构模式。

```text
微内核
  ├── 生命周期
  ├── 调度
  ├── 存储
  ├── 权限
  ├── 沙箱
  ├── 通信
  └── 扩展点

插件
  ├── 数据源
  ├── 工作流
  ├── 页面
  ├── 平台适配器
  └── MCP 能力
```

### 4.2 映射到 OmniWeaver

内核负责：

- 调度
- 存储
- 沙箱执行
- 权限和凭据
- 生命周期
- 能力注册
- MCP Server

扩展负责：

- 采集逻辑
- 平台适配
- 数据处理
- 页面逻辑
- 外部能力接入

### 4.3 为什么这是主模式

它直接解释了平台的核心承诺：

```text
扩展不重部署
插件热插拔
内核保持稳定
```

---

## 5. 六边形架构 / 端口与适配器

### 5.1 原意

Hexagonal Architecture / Ports and Adapters 强调：

```text
核心领域逻辑
  ↕ 端口
外部适配器
```

核心不依赖具体外部工具，外部工具通过适配器接入。

### 5.2 映射到 OmniWeaver

```text
核心领域
  sources / items / runs / workflows
        ↕
端口
  collector contract
  MCP protocol
  HTTP API
  storage interface
        ↕
适配器
  RSS / HTTP / Browser / Obscura
  PostgreSQL
  Codex / WorkBuddy
  内部 AI SDK
```

### 5.3 价值

它解释了：

- 为什么浏览器是适配器
- 为什么 MCP 是端口
- 为什么外部模型可以替换
- 为什么核心不被具体外部工具污染

---

## 6. 控制面 / 数据面

### 6.1 定义

来自分布式系统和网络架构：

```text
控制面：定义、配置、修改系统行为
数据面：执行实际的数据处理
```

### 6.2 映射到 OmniWeaver

控制面：

```text
数据源代码
工作流代码
页面定义
Skills
Roles
MCP 工具
```

由 AI 或用户修改。

数据面：

```text
定时采集
HTTP 请求
解析
入库
工作流运行
页面渲染
```

确定性执行，不调用 LLM。

### 6.3 为什么重要

它解释了平台的核心运行原则：

```text
AI 在控制面修改定义
运行时在数据面确定性执行
```

AI 不是每次采集的参与者，而是修改采集定义的人。

---

## 7. 延迟绑定 / 解释器 / DSL

### 7.1 延迟绑定

Late Binding：

```text
定义在运行时绑定
而不是编译时写死
```

OmniWeaver 的数据源代码、工作流代码、页面定义保存在数据库，运行时读取、编译、执行。这是典型延迟绑定。

### 7.2 解释器 / DSL

平台更像一个领域运行时：

```text
数据源 = DSL 程序
工作流 = DSL 程序
页面 = DSL 程序
AI = 程序生成器
```

这解释了：

- 为什么代码要入库
- 为什么需要沙箱
- 为什么需要契约
- 为什么 AI 不能直接改内核
- 为什么需要编译和预览

### 7.3 理论标签

可归入：

- Interpreter Pattern
- Language-Oriented Programming
- Data-Driven Architecture
- Programmable Platform

---

## 8. 机制与策略分离

### 8.1 原意

操作系统和微内核设计中的经典原则：

```text
Mechanism：怎么做
Policy：做什么
```

### 8.2 映射到 OmniWeaver

机制在内核：

- 沙箱
- 调度
- 存储
- HTTP
- 浏览器
- 权限

策略在扩展：

- 采集哪个站点
- 用什么解析逻辑
- 如何分页
- 如何处理数据

这解释了为什么具体站点逻辑不应该写进内核。

---

## 9. 自适应系统 / MAPE-K

### 9.1 模型

Autonomic Computing 的 MAPE-K：

```text
Monitor
Analyze
Plan
Execute
Knowledge
```

### 9.2 映射到 AI 修复

```text
Monitor：观察运行失败
Analyze：读取错误码、日志、代码
Plan：诊断原因、生成修复方案
Execute：生成代码、预览、保存
Knowledge：Skills、契约、历史经验
```

AI 修复不是孤立功能，而是平台的自适应控制回路。

未来自动发现新源、自动优化工作流，也可以放在这个框架里解释。

---

## 10. 不可变基础设施

### 10.1 原意

Immutable Infrastructure：

```text
服务器不原地修改
变更通过替换新实例完成
```

### 10.2 与 OmniWeaver 的关系

部分适用：

```text
平台镜像不可变
运行时容器不原地修改
```

但不是完整描述：

```text
数据库里的数据源、工作流、页面是可变的
```

更准确的说法是：

```text
不可变计算 + 可变定义
```

因此不宜把“AI 修改全部入库”直接称为 Immutable Infrastructure。  
它更接近“不可变运行时 + 外部化可变状态”。

---

## 11. 预设 + 覆盖

### 11.1 原意

Preset & Override：

```text
系统提供默认实现
用户或上层可以覆盖
```

### 11.2 映射到 OmniWeaver

适合解释：

- 内置数据源包
- 官方适配器
- 默认工作流
- 默认页面
- 默认 Skills / Roles

但它解释不了：

- 运行时沙箱
- 控制面/数据面
- MCP 能力
- 插件生命周期

所以它是数据分发与覆盖策略，不是平台主架构。

---

## 12. Shearing Layers / 变化速度分层

### 12.1 原意

Stewart Brand 的 Shearing Layers 认为建筑由不同变化速度的层组成：

```text
结构变化最慢
设备、空间、家具变化更快
```

### 12.2 映射到 OmniWeaver

```text
变化慢：
  内核、契约、存储

变化中：
  SDK、MCP、角色

变化快：
  数据源、工作流、页面、Skills
```

平台设计应该让变化快的层不要拖累变化慢的层。

这解释了：

- 为什么平台代码固定
- 为什么扩展要入库
- 为什么 AI 修改不能碰内核
- 为什么 Skills 和 Roles 要尽量轻

---

## 13. 能力模型

### 13.1 原意

Capability-based Security：

```text
不是“你是谁”
而是“你被授予什么能力”
```

### 13.2 映射到 OmniWeaver

```text
source-maintainer 获得 source.* 能力
data-processor 获得 pipeline.* 能力
viewer 只有读能力
```

这比传统 RBAC 更适合 AI Agent，因为 Agent 的行为是动态的，权限应该按能力授予。

---

## 14. OmniWeaver 的完整映射

```text
结构：
  微内核 + 端口适配器

扩展：
  延迟绑定 + 解释器 / DSL

运行：
  控制面 / 数据面分离

治理：
  机制与策略分离

演进：
  自适应系统 / MAPE-K

部署：
  不可变计算

数据：
  预设 + 覆盖

安全：
  能力模型
```

---

## 15. 需要避免的过度解释

### 15.1 不要把 OCP 说成“平台永远不变”

OCP 只适用于已定义的扩展面。  
新增扩展类型仍然需要内核演进。

### 15.2 不要把“AI 修改全部入库”说成完整不可变基础设施

运行时可以不可变，但定义是可变的。  
更准确是“不可变计算 + 可变定义”。

### 15.3 不要把微内核理解成“内核越小越好”

微内核的价值是：

```text
机制稳定
边界清晰
扩展可控
```

不是单纯追求小。

### 15.4 不要把预设 + 覆盖当成完整平台架构

它只解释默认内容和覆盖关系，不解释运行时、沙箱、MCP 和控制面。

### 15.5 不要用一个理论解释所有层

不同层使用不同理论，组合起来才是完整解释。

---

## 16. 推荐对外表述

### 中文一句话

> OmniWeaver 是一个微内核式的、控制面与数据面分离的可编程信息平台：AI 在控制面生成扩展制品，运行时在数据面确定性执行。

### 英文一句话

> A microkernel-based, control/data-plane separated programmable information platform: AI authors extension artifacts in the control plane, while deterministic runtime executes them in the data plane.

### 设计文档中的简短标签

```text
Microkernel + Control/Data Plane + Late Binding
```

---

## 17. 后续可优化的问题

1. 是否把“控制面/数据面”正式写入 DESIGN.md 的核心架构原则？
2. 是否使用“可编程平台 / Programmable Platform”作为对外技术定位？
3. 微内核的边界应该包含哪些能力？
4. 扩展点如何分类：数据源、工作流、页面、Skills、Roles、MCP？
5. AI 作为控制面主体时，如何描述其权限和审计边界？
6. MAPE-K 是否适合作为 AI 自动修复的理论框架？
7. 是否需要单独定义“平台扩展面演进”策略，避免 OCP 被误解？

---

## 18. 参考理论

- Bertrand Meyer, *Object-Oriented Software Construction*：Open-Closed Principle
- Frank Buschmann et al., *Pattern-Oriented Software Architecture*：Microkernel / Plug-in
- Alistair Cockburn：Hexagonal Architecture / Ports and Adapters
- Stewart Brand, *How Buildings Learn*：Shearing Layers
- IBM Autonomic Computing：MAPE-K
- Capability-based Security：Dennis & Van Horn
- Language-Oriented Programming / Interpreter Pattern
- Data-Driven Architecture / Programmable Platform

---

## 19. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-10-27 | 初稿：整理 OCP、微内核、六边形、控制面/数据面、延迟绑定、MAPE-K、不可变基础设施、预设覆盖、能力模型等理论映射 |
