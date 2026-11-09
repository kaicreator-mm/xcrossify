# xcrossify — 项目与 DKE 领域范围分析 R0

> 日期：2026-11-10；状态：**SCOPE_CANDIDATE / DOCUMENTATION_AND_SOURCE_SAMPLE / NOT_KNOWLEDGE_QUALIFIED**。  
> 分支：`dke/domain-scope-r0`；从 `main@90823b87c6c2197306d97cbe900bf5e32c3051cd` 创建。业务/产品版本权威不因本研究分支改变。
>
> 本文用于建立后续知识抽取准备清单。已核对主要产品资料及一份代表性真实业务源码，不构成全仓逐行审计、完整源清单、独立领域专家认证、Element Freeze 或 DIS Package 资格声明。项目文档里的“应当”与源码中的“当前实现”必须区别。

## 一、项目定位与核心任务

- **产品/领域主题**：在缅外国用户的生活任务与跨语言行动服务。
- **主要使用者**：在缅华人、外籍居民、短期来访者和需要本地事务协助的人。
- **用户任务闭环**：用户目标 → First 72 Hours / Resident Essentials TaskPack → 个人上下文/前置条件 → 证据与验证 → ActionCard/外部交接 → 用户确认/纠正。
- **版本/事实注意事项**：v0.2.0 PRD 是产品范围入口：First 72 Hours + Resident Essentials，不要按长期愿景当作已实现的通用生活服务平台。
- **相关代码和模块**：
- packages/life-task/src/first-72-hours/pack.ts（五任务及 Readiness）
- packages/life-task/src/{context,constraints,evidence,task,action-card}/（条件、证据、状态）
- packages/core/（外部事实、版本与来源的通用契约）
- apps/{api,web}/（任务呈现与执行适配）

## 二、涉及领域与候选子领域

### 1. 外国用户落地首 72 小时

通信接入、到达目的地、货币/支付、语言沟通、当前情境，特定前置与证据。

DKE 暂定为一个候选职责 Context；要用独立 CQ、所有权、来源和反例决定后续是否拆成 Element 或仅保留 Graph Record。

### 2. 在缅常住生活事务

居住/账单、通信服务、维修/生活服务、文书提醒、任务闭环。

DKE 暂定为一个候选职责 Context；要用独立 CQ、所有权、来源和反例决定后续是否拆成 Element 或仅保留 Graph Record。

### 3. 跨语言行动交接

非母语用户、翻译、地点查询、提供商交接、失败与可用性限制。

DKE 暂定为一个候选职责 Context；要用独立 CQ、所有权、来源和反例决定后续是否拆成 Element 或仅保留 Graph Record。

### 4. 任务状态与用户上下文

First72 TaskPack、UserContext、ActionCard、Readiness、Evidence、外部结果和隐私最小化。

DKE 暂定为一个候选职责 Context；要用独立 CQ、所有权、来源和反例决定后续是否拆成 Element 或仅保留 Graph Record。

## 三、应纳入知识固化范围

- Concept：ForeignUserContext、LocalLifeTask、First72Step、Prerequisite、EvidenceRequirement、ActionCard、Handoff、Completion。
- Rule：前置条件已满足不代表任务 DONE；上下文不能暗自改变任务状态；外部资源及现行政策需可追溯的新鲜度。
- Practice：落地 72 小时高频目标分解、证据查询、跨语言交接和纠正反馈。
- Cases：无 SIM/支付条件、位置不明、任务先决条件缺失、数据过期、交接失败。

来源状态要区分 `PROJECT_POLICY`（产品规范）、`IMPLEMENTATION_BEHAVIOR`（已实现代码行为）、`EXTERNAL_DOMAIN_CLAIM`（外部资料提出的主张）、`OBSERVED_CASE`（真实案例）、`LLM_DERIVED_CANDIDATE`（待审推论）。不能将内部规则或合成测试直接转成广泛领域事实。每个知识候选至少记录：ID、Scope、Source SHA/Locator、适用对象/版本/地区、断言、证据、反例、冲突、UNKNOWN、审查决定及变更失效关系。

## 四、排除或外部权威

- 地理地点事实应引用 City Location Platform，不把地图/POI 复刻为自有知识权威。
- 翻译执行属于 YISHU；CrawlKit 原始网页和政策并非不经核查的可用指引。
- 外籍用户身份和隐私数据不作为公共领域知识实例；不存证件/支付凭据。

## 五、原始证据入口（同一个 main 精确提交）

- [`README.md`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/README.md)
- [`docs/v0.2.0/PRD.md`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/docs/v0.2.0/PRD.md)
- [`docs/v0.2.0/L2_ARCHITECTURE_EVIDENCE.md`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/docs/v0.2.0/L2_ARCHITECTURE_EVIDENCE.md)
- [`docs/tasks/v0.2.0/STATUS.md`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/docs/tasks/v0.2.0/STATUS.md)
- [`packages/life-task/src/first-72-hours/pack.ts`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/src/first-72-hours/pack.ts)
- [`packages/life-task/src/constraints/`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/src/constraints/)
- [`packages/life-task/src/context/`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/src/context/)

**真正直接检查的源码锚点**：[`packages/life-task/src/first-72-hours/pack.ts`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/src/first-72-hours/pack.ts)；Git Blob `d82d109ea672553ffcc3b3cbe5102d95a4b60696`。其余入口需要后续逐个核查及建立证据清单；并未声称所有源码文件已检查。

### 跨项目知识权威边界

- 与 City Atlas 可能复用任务行动/证据词汇，但外籍身份、语言、落地前置和法规上下文属于本领域特定条件。
- 与 TripHub 共享旅途中资源引用，不共享长期旅行 Journey 生命周期。

## 六、候选 Competency Questions（不是已通过测试）

1. **CQ1** 某外籍人士到达缅甸后，首 72 小时哪些任务已经可行动、哪些前置条件未知？
2. **CQ2** 若 SIM 已办理，是否能够仅删除冗余建议而不伪造已完成任务？
3. **CQ3** 政策/服务条件来源过期时哪些行动卡不能继续推荐？
4. **CQ4** 如何区分打开外部应用和用户实际完成办事？

每题需准备正例、错误来源、过期/冲突版本、漏掉横向关系或不当归属的反例。只有定位来源并验证实际结论后，才能从 candidate 晋升；结构检查绿灯不能替代语义审查。

## 七、待调查事实与执行顺序

- 实时服务提供商、法规和有效日期必须由当地可靠渠道独立验证。
- 与 City Atlas 共享规则的范围尚未由来源先行盲审验证。

- **SC01 — 版本校准**：绑定当前有效 Product/L1、实际业务开发分支和 exact SHA，区分历史 README。
- **SC02 — 全源清单**：枚举领域模型、规则、核心算法、外部资料、业务案例、相应测试；按可访问/可传播权限分类。
- **SC03 — 规则对齐**：PRD↔源码↔测试标记 MATCH / DOC_ONLY / CODE_ONLY / CONFLICT。
- **SC04 — 独立语义审查**：复查词汇、Source/Claim、例外、反例和不确定范围。
- **SC05 — DKE 建模**：再选择合适的 Context/Global/Recursive Element 拆分策略，检查组合和增量变化。
- **SC06 — 消费准入**：仅将已资格化、具体消费者需要的子图映射到 DIS/DomainHarness，不急于生成 Package。

`FULL_CODE_REVIEW=NOT_RUN` / `INDEPENDENT_DOMAIN_ORACLE=NOT_RUN` / `KNOWLEDGE_GRAPH=NOT_BUILT` / `SAP_QUALIFIED=NO` / `ELEMENT_FREEZE=NO` / `PACKAGE=NOT_GENERATED`。

研究归档留在该项目 Git 分支；DKE 方法与 Demo 单一进度源仍由 [domain-forge #209](https://github.com/kaicreator-mm/domain-forge/issues/209)、Product 范围候选 [#207](https://github.com/kaicreator-mm/domain-forge/issues/207) 维护，不建立新的竞争性知识真相。
