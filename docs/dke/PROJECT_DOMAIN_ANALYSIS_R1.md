# xcrossify — DKE 项目与领域分析 R1：证据化深化

> **SCOPE_CANDIDATE_R1 / NOT_KNOWLEDGE_QUALIFIED**；日期 2026-11-10。研究分支 `dke/domain-scope-r0` 从 `main@90823b87c6c2197306d97cbe900bf5e32c3051cd` 创建。保留 [R0](PROJECT_DOMAIN_ANALYSIS_R0.md) 原始领域范围；本文是**可复核的增量细化**，不是独立创建一份同名领域真相。已读真实代码/现有测试文本，但未运行测试或逐行完成整个代码库的扫描。
>
> 主题：**外国人在缅首次落地与常住生活任务、证据与行动卡**。此处说的是项目含有哪些 DKE 知识候选，而非产品是否已交付成功，更不是所有专业知识的真实性证明。

## 一、候选知识领域/子领域/边界

| 领域 Context | 具体知识、关系、过程 | 领域所有者与外部边界 |
| --- | --- | --- |
| 首次 72 小时 | 联网/前往目的地/支付/沟通/当前情况 | XCrossify 外籍落地任务所有者 |
| 常住生活事务 | 住房/账单/服务维修/文书提醒 | XCrossify 外籍用户事项语义 |
| 证据主张/ActionCard | First72Claim、EvidenceRequirement、Constraint、Freshness | City Location Platform 提供地点事实、YISHU 翻译，XCrossify 评价用途 |
| 用户进度与隐私 | UserContext、Readiness、TaskStepState、外部 Handoff | 任务记录归本产品；未确认不自动 DONE |

**Element 原则**：上表 Context 是知识范围入口，不自动映射为一个 Element、函数或 Package。全局约束需要明确 owner 与反例；1 个 Claim 不对应 1 个 Element。资料冲突时保存状态及来源，不凭 LLM 置信度抢夺行业权威。

## 二、证据来源（精确输入与阅读边界）

| 类别 | 来源 | Blob / 状态 | 当前能证明 |
| --- | --- | --- | --- |
| 主要代码 | [`packages/life-task/src/first-72-hours/checks.ts`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/src/first-72-hours/checks.ts) | `df63d234d2175fd789a9afc79c88ea3c00d52de2` | 该提交的实现/业务契约 |
| 对应测试 | [`packages/life-task/tests/first-72-hours.test.ts`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/packages/life-task/tests/first-72-hours.test.ts) | `e50542be4180c352dd570bb4cbec44bf0824766f` | 已定义的断言、负例；**未在本轮执行** |
| 产品文档 | [`docs/v0.2.0/PRD.md`](https://github.com/kaicreator-mm/xcrossify/blob/90823b87c6c2197306d97cbe900bf5e32c3051cd/docs/v0.2.0/PRD.md) | 完整 Blob 待 SC01 对齐 | 项目规定的期望，不等于外部专业事实 |

本分支 R1 中只引用源数据，不复制凭据、用户信息或受限制的第三方内容。一个引用来源的文件路径若将来变化，必须重新绑定新的精确 Git Blob 并记录原来的历史结论。

## 三、待抽取的结构化知识候选（不是已晋升知识）

| 编号 | 可验证的具体候选 | 来源类别 | 线索 | 必须能识别的失败/反例 |
| --- | --- | --- | --- | --- |
| X-01 | 每条 First72 主张分别有证据与约束，不因可选证据缺失拒绝整包 | IMPLEMENTATION_BEHAVIOR | checks.ts First72Claim / evaluateFirst72Claims | 一条可选证据缺失使全部任务失效 |
| X-02 | 占位/时间未知的证据不能证明某 ActionCard 当前可用 | PROJECT_POLICY | first-72-hours.test.ts | observedAt=null 却显示当前服务正确 |
| X-03 | 上下文只能辅助就绪度，不推断用户已完成任务 | PROJECT_POLICY | pack.ts 描述及 First72 初始 TODO | 用户已有 SIM 便把联网 Task 标记 DONE |

知识候选后续需要 `id`、`source SHA + locator`、`kind`、`predicate/subject/object`、`applicability`、`review status`、`evidence/contradiction`、`scope owner`、`consumer impact`。以上 PROJECT_POLICY / IMPLEMENTATION_BEHAVIOR / EVIDENCE_STATUS / EXTERNAL_DOMAIN_CLAIM_CANDIDATE 是候选性质标签，**不是 DKE 已批准的规范 enum**，避免另造正式 schema。

## 四、Competency Questions 与负面测试

| CQ | 需要回答 | 核心反例/拒绝条件 |
| --- | --- | --- |
| CQ1 | 有无当前、可审来源支持这张落地行动卡？ | 旧服务商联系资料/地点不存在 |
| CQ2 | 一步可执行与已经完成能否分开表达？ | 就绪度 YES 但用户仍未实际行动 |

每个 CQ 应在产生图谱后逐个证明它由正确 Scope 中的 source/claim/relation 回答；全局聚合引用完备不等于本 Scope 的 CQ 真正可答。来源缺失、修订、适用范围不符必须 UNKNOWN 或 STALE，不给虚假的 SUCCEEDED。

## 五、可并行继续做的两个实事

1. 把 First72 每一步的 Claim/Requirement/Constraint/ActionCard 与 tests 映射成表；另外区分 Resident Essentials。
2. 验证缅甸本地服务来源的可用性、版权、日期/语言和资料更新时失效范围。

本轮的深度边界：**单条代表性源码 + 一条真实测试源码 + 相关 PRD/README 入口**；尚未完成所有核心模块目录逐文件抽取、外部可靠性调查、模型/人工独立审核、知识冲突裁决、跨版本消费者归因。不能因文件读回成功宣称 DKE Conformance PASS。

`DOMAIN_SCOPE_CANDIDATE=YES`；`FULL_CORPUS=NOT_BUILT`；`SCHEMA_ADOPTED=NO`；`ELEMENT_FREEZE=NO`；`SAP_QUALIFIED=NO`；`DIS_PACKAGE=NOT_GENERATED`。

## 六、统一协调入口

DKE 证据/验证方法仍以 [domain-forge #209](https://github.com/kaicreator-mm/domain-forge/issues/209) 作为唯一主索引。未来正式知识生产需先建立源有效期、外部权威映射、知识候选资格及失效反例；不得与原项目的业务 Product/L1 决策混并。