# xcrossify — Five-stage business/domain preparation R2

> 2026-11-10 · [devkit Issue #5](https://github.com/kaicreator-mm/devkit/issues/5) · **BOUNDED BUSINESS MODEL CANDIDATE / NOT DKE QUALIFIED**. 现有 [R0](PROJECT_DOMAIN_ANALYSIS_R0.md) / [R1](https://github.com/kaicreator-mm/xcrossify/blob/cc4b1bdc1eee10177a36ad3125b25eb6fb7cbb2e/docs/dke/PROJECT_DOMAIN_ANALYSIS_R1.md) 保留。清单固定来源 `90823b87c6c2197306d97cbe900bf5e32c3051cd`，参见 [SOURCE_PATH_INVENTORY_R2.json](https://github.com/kaicreator-mm/xcrossify/blob/e051da20c07a8a34b71aaee4267fd181f4fc7c63/docs/dke/SOURCE_PATH_INVENTORY_R2.json)。**全路径/Blob 枚举 ≠ 全源内容审计 ≠ 运行/语义资格**。

## G1 — 项目目标

为在缅甸的外国人/华语用户组织‘抵达前 72 小时及长期生活’的可执行任务和行动卡，在服务时效、身份、语言、隐私前提下减少实际操作错误，不做 City Atlas 的第二份地点数据库。

**参与者与职责**：新抵达访客/常住外国人／服务提供者／XCrossify 任务领域／City Location Platform 地理数据／YISHU 语言服务／用户本人最终结果确认。

**成功判据候选**：真实用户能在明确目标/适用条件下沿业务闭环获得带来源且不虚报结果的产物；业务实际完成、专业正确性和发布资格仍需独立证据。非目标是替代现有 Product 事实源、任意共享跨产品业务真相、自动生成未经来源审核的行业结论。

## G2 — 完整业务体系候选

### 目标导向业务过程
1. 采集最小 UserContext：入境身份/所在区域/语言/任务目标，限制敏感数据暴露
2. 选 First72 或 Resident Essentials 的目标任务，显式记录前置约束
3. 按每条 Claim 获取证据、适用条件、有效时点和服务来源
4. 输出 ActionCard，包括所需材料、风险、下一步、外部交接和 UNKNOWN
5. 用户确认完成、失败、延期或改变计划；外部页面打开不自动等于事项办结
6. 检查服务变化、时间过期、证据撤回，提醒重新评价相关 ActionCard

### 业务对象、状态/关系和所有权
- First72Claim/EvidenceRequirement/Constraint 逐主张验证
- UserContext/Readiness/TaskStepState 记录本人状态而非猜测已完成
- ActionCard/ExternalHandoff/Confirmation 显式分开建议与结果
- Location/ServiceRef/TranslationRef 使用上游只读来源
- Freshness/Conflict/Unknown 影响动作可用性

### 关键异常及恢复路径
- 其中一条 optional 证据缺失却拒绝整个任务包
- observedAt=null 的证据被当作当前开放/可执行
- 用户已有 SIM 卡就自动推断联网办事已完成

当来源过期或缺失、用户未批准、外部依赖失败、结果无法确认时，应保留 `UNKNOWN / NEEDS_REVIEW / BLOCKED` 与继续核查/安全恢复的明示动作，而不是自动推进至业务完成。上述模型仅对主要产品旅程的计划覆盖，不声明所有业务源和例外已被逐文件核验。

## G3 — 领域体系候选

**跨域归属纪律**：XCrossify 持有外籍用户任务/前置/隐私及输出确认；City Atlas 持有居民侧任务；CLP 持有地点事实，YISHU 持有翻译能力；政策和合法性由相关外部权威给出。

## 一、候选知识领域/子领域/边界

| 领域 Context | 具体知识、关系、过程 | 领域所有者与外部边界 |
| --- | --- | --- |
| 首次 72 小时 | 联网/前往目的地/支付/沟通/当前情况 | XCrossify 外籍落地任务所有者 |
| 常住生活事务 | 住房/账单/服务维修/文书提醒 | XCrossify 外籍用户事项语义 |
| 证据主张/ActionCard | First72Claim、EvidenceRequirement、Constraint、Freshness | City Location Platform 提供地点事实、YISHU 翻译，XCrossify 评价用途 |
| 用户进度与隐私 | UserContext、Readiness、TaskStepState、外部 Handoff | 任务记录归本产品；未确认不自动 DONE |

**Element 原则**：上表 Context 是知识范围入口，不自动映射为一个 Element、函数或 Package。全局约束需要明确 owner 与反例；1 个 Claim 不对应 1 个 Element。资料冲突时保存状态及来源，不凭 LLM 置信度抢夺行业权威。

上述 Context 是语义归属候选而非一个 Context = 一个 Element/Package；共享术语/数据引用不转移事实的拥有者；领域关系可有环，实际执行依赖 DAG 必须另行定义。

## G4 — 领域知识范围与具体 Claim 候选

## 三、待抽取的结构化知识候选（不是已晋升知识）

| 编号 | 可验证的具体候选 | 来源类别 | 线索 | 必须能识别的失败/反例 |
| --- | --- | --- | --- | --- |
| X-01 | 每条 First72 主张分别有证据与约束，不因可选证据缺失拒绝整包 | IMPLEMENTATION_BEHAVIOR | checks.ts First72Claim / evaluateFirst72Claims | 一条可选证据缺失使全部任务失效 |
| X-02 | 占位/时间未知的证据不能证明某 ActionCard 当前可用 | PROJECT_POLICY | first-72-hours.test.ts | observedAt=null 却显示当前服务正确 |
| X-03 | 上下文只能辅助就绪度，不推断用户已完成任务 | PROJECT_POLICY | pack.ts 描述及 First72 初始 TODO | 用户已有 SIM 便把联网 Task 标记 DONE |

知识候选后续需要 `id`、`source SHA + locator`、`kind`、`predicate/subject/object`、`applicability`、`review status`、`evidence/contradiction`、`scope owner`、`consumer impact`。以上 PROJECT_POLICY / IMPLEMENTATION_BEHAVIOR / EVIDENCE_STATUS / EXTERNAL_DOMAIN_CLAIM_CANDIDATE 是候选性质标签，**不是 DKE 已批准的规范 enum**，避免另造正式 schema。

显式区分 `PROJECT_POLICY` / `IMPLEMENTATION_BEHAVIOR` / `OBSERVED_CASE` / `EXTERNAL_DOMAIN_CLAIM_CANDIDATE` / `LLM_CANDIDATE`。知识记录至少应含 Git SHA/Blob/locator、origin/许可、Scope/Context、owner、适用版本/时间、证据、反例、未知、冲突、独立 reviewer 和下游 invalidation；框架/模型/模拟测试并非行业权威。

## G5 — DKE 抽取准备

### SC01/SC02 权威版本与全路径源清单

- 当前分析 pin：[`90823b87c6c2197306d97cbe900bf5e32c3051cd`](https://github.com/kaicreator-mm/xcrossify/tree/90823b87c6c2197306d97cbe900bf5e32c3051cd)，不是自动证实无后续活跃版本。
- [R2 全 Git 跟踪路径与 Git Blob SHA](https://github.com/kaicreator-mm/xcrossify/blob/e051da20c07a8a34b71aaee4267fd181f4fc7c63/docs/dke/SOURCE_PATH_INVENTORY_R2.json) 已生成，分类仅按路径启发式，**尚未逐项筛成专业知识相关来源清单或取得每份内容使用许可**。
- 代表性业务代码、测试/第二见证 exact Blob 见 [R1](https://github.com/kaicreator-mm/xcrossify/blob/cc4b1bdc1eee10177a36ad3125b25eb6fb7cbb2e/docs/dke/PROJECT_DOMAIN_ANALYSIS_R1.md)。进一步的现行 Product/分支/PR/Tag 校准及每来源影响分析必须有独立校验记录。

### SC03 文档—代码—测试有界核对

R1 对 checks.ts/evaluateFirst72Claims 和 first-72-hours.test.ts 的有界证据包含逐 Claim 判断、freshness/optional 与完成不可自动推导；尚未核对实时缅甸政策与服务授权。

当前状态 `BOUNDED_R1_SOURCE_TEST_TEXT`，不是全业务源 `DOC_CODE_TEST_MATRIX`，也不是测试结果。未检查的对应关系必须保持 `DOC_ONLY / CODE_ONLY / UNKNOWN`，冲突则为 `CONFLICT`，需要专业来源则 `EXTERNAL_ORACLE_REQUIRED`。

### SC04 CQ、反例与验证方案

1. 某条可选证据缺失是否必须阻断 First72 所有任务？
2. 什么时候 observedAt=null 的 ActionCard 必须显示 UNKNOWN 而非‘可用’？
3. 用户打开外部办事网址是否表示实质业务完成？

对每条 CQ 必须有一条固定源码/权威资料的正例、一条缺源、一条过期或冲突、一条错误归属/非法晋升反例；保留 `ABSTAIN/UNKNOWN`，独立 Reviewer 不能只是同一模型自我重述。候选最小包需 3–5 个 Claim、1 个跨 Context Relation、2–3 个 CQ 和真实 failure case，作为 [domain-forge #209](https://github.com/kaicreator-mm/domain-forge/issues/209) 的受限输入。

### SC05 阶段阻塞和权限界线

实时身份/签证/通信/金融规则需要权威发布来源、日期和适用外国人群；项目模拟任务完成不等于真实服务办理。

**验收判定**：`G1=STRUCTURED_CANDIDATE`；`G2=BUSINESS_MODEL_CANDIDATE`；`G3=CONTEXT_CANDIDATE`；`G4=CLAIMS_AND_CQ_CANDIDATE`；`G5=PATHS_ENUMERATED_ONLY`；`EXTRACTION_READY=NO`；`INDEPENDENT_ORACLE=NOT_RUN`；`SAP_QUALIFIED=NO`；`ELEMENT_FREEZE=NO`；`DIS_PACKAGE=NOT_GENERATED`。

**后续推进**：对全路径机器清单做人工领域源筛选、业务全链 DOC↔CODE↔TEST 核对、真实反例与独立专业资料来源准入；再将本项目源证据包交给 domain-forge #209，且只在 [devkit #5](https://github.com/kaicreator-mm/devkit/issues/5) 更新经过真正验收的 G1..G5 状态。
