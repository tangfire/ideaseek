# IdeaSeek 专业产品需求清单

这份清单补充架构文档之外的产品级要求。它关注用户能否理解、控制、恢复和复核一个长时间运行的科研工作流。

## P0：首次使用与可理解性

- `ideaseek start` 在执行高成本任务前展示输入摘要、运行模式、预计论文任务数、模型费用范围、GPU 时间范围、磁盘需求和需要用户确认的科学问题。
- `ideaseek plan --question "..."` 只生成计划、候选 comparison、协议草案和资源估算，不启动 Agent 或实验。
- `ideaseek next` 对每个阻塞说明：原因、影响、已完成内容、推荐选项、可复制命令和是否会产生费用。
- 在用户不知道该准备什么时，IdeaSeek 先输出研究材料缺口评估：缺少的论文/数据集/comparison/指标/场景/权限、优先级、证据、补充方式、成本和解锁阶段；缺少推荐材料不应阻塞无关工作，缺少 required 语义或公平性条件必须阻止依赖实验。
- `ideaseek explain <task|decision|artifact>` 能说明一个结果由哪些输入、版本、Agent、工具和规则产生。
- 首次运行提供小样本 demo/fixture，用户不用准备真实论文和数据也能检查安装是否正确。
- 破坏性或高成本操作显示确认摘要；普通低风险解析和重试不反复打断用户。

## P0：运行控制与可观测性

- 前台、后台、attach、watch、事件回放、plain、JSON 和交互模式行为一致。
- `status` 提供阶段、任务、阻塞、资源、预算、最新事件、预计等待原因和最后心跳。
- 任务详情能查看脱敏日志、输入/输出 artifact、重试历史、错误类别、checkpoint 和下一步。
- pause 是安全边界暂停；cancel 保留结果；强制终止标记可能丢失的任务；每种操作都有明确反馈。
- 终端断开、supervisor 重启、机器重启、模型额度耗尽和 GPU OOM 都显示可恢复路径。
- 长时间后台任务可以配置本地通知或可选 webhook；通知不包含 secret、论文全文或敏感数据。

## P0：成本、资源和安全

- 启动前估算并显示模型 token/费用、GPU 小时、CPU/内存、磁盘和预计墙钟时间；硬配额阻止超支。
- 资源计划由论文、comparison 代码、数据画像和实验协议综合生成；全量多 GPU 训练的资源需求在 handoff 中交付，而不是让探索流程等待它。
- 核心用户价值是跨研究方向复用同一科研探索引擎；验收不能只证明某一个方向可用，还要用第二个不同任务族检查没有方向硬编码。
- 运行中显示已用/剩余预算，接近阈值时暂停新任务或请求用户决定。
- 任务按 GPU 显存、CPU、内存、磁盘和容器权限准入；不能只按 GPU 数量静态并发。
- 凭据只显示存在性和权限范围；支持轮换；失效后不重跑成功任务。
- 原始论文、数据、upstream 仓库和用户代码的保留/删除策略可配置，清理只删除平台拥有的缓存。
- 多用户/共享服务器至少有项目目录隔离、运行锁、artifact 访问边界和审计作者；单用户 MVP 也不能把 secret 写入项目。

## P0：科研结果与交付

- 报告区分原论文结果、本地 comparison 结果、idea 结果、失败实验和未测试场景。
- 每个结论可跳到证据片段、数据 snapshot、切片、代码 commit、环境、run 和日志。
- `handoff` 包含全量实验配置、split manifest、环境锁文件、运行命令、数据准备说明、资源估算和已知风险。
- Full Research 必须形成有证据的 comparison matrix：覆盖与研究问题相关的经典/近期强基线/最近邻/benchmark 方法；逐项区分 required、reference-only、excluded、blocked，附论文证据、目标 venue/子领域依据、代码来源、许可证、实现差异和复现状态。最终 required 清单由研究者确认，不能只由模型静默决定。
- 成稿（`paper compile`）前必须满足可机器核验的证据边界：① 有 ≥quick 档的 own-method 实验证据（smoke-only 拒绝编译；quick-only 必须在手稿中携带 `Evidence tier:` 档位声明）；② 存在 `baseline-adequacy-v1` 判定且 verdict=adequate（由 `ideaseek comparison assess` 的 agent 依据注册表/协议/论文出具，缺或 inadequate 拒绝编译；实验阶段仅警告）；③ 编译日志无未解析引用/引文、figure float 必须真实包含渲染产物。判断质量（新意/基线是否已发表/证据强度）归 agent 判定产物（novelty-check、baseline-adequacy-v1、evidence-strength-v1、idea review 量规），平台只强制"产物存在且当前"——缺 novelty 报告阻断实验入口（`--waive-novelty` 审计豁免），`set-status SUPPORTED` 要求 analysis verdict 与 evidence-strength 产物同时在场，声明 seeds≥2 却产出逐位相同结果（零方差）阻断 supported（`--waive-zero-variance` 记录 Decision 豁免）。
- 有可信官方/作者仓库时，核验来源、commit、license 后隔离导入并复现；无可用代码时才按论文重实现，标记 `paper-reimplementation — NOT official code`，并记录假设、缺失细节和置信度。
- 全量 comparison 与 IdeaSeek 方法尽可能使用同一数据/split、指标、模型选择与调参预算、seed/repeats 和资源规则；无法统一的部分必须记录 deviation。文献原报告数字与本地复现实验结果分开呈现。
- 支持用户指定 CCF A/B 或其他目标 venue 作为规划背景，并以近期相关论文/正式要求产生可追溯检查项；不承诺录用，也不以 venue 名称替代科研审查。
- 报告可导出 Markdown、JSON 和引用/BibTeX；大 artifact 只输出引用和路径，不复制进报告。
- 用户可以标记 idea 有用/无效/已有工作/实验无效，反馈保留为事件并可进入评测集。

## P1：长期维护和扩展

- schema、配置、插件、DSH、模型和实验协议版本可迁移、回滚和解释。
- 依赖下载、容器镜像和解析缓存支持离线/内部镜像。
- 数据集、论文和 comparison 的增量更新有差异预览，用户知道哪些下游结果会失效。
- 支持项目归档、复制、导出和在另一台 Linux 机器恢复；恢复前校验 artifact hash 和运行环境。
- 当前目录默认绑定一个项目；从任意目录查看/打开历史项目；命令必须显示项目路径并防止跨项目误操作。
- 有独立 gold set、固定实验项目和故障注入回归，不把真实私有项目默认用于平台训练或评测。

## 不应默认做的事情

- 不默认启动全量训练、全量 benchmark 或外部数据下载。
- 不默认自动排除 comparison、改变主指标、改变测试集用途或发布结果。
- 不把模型自评、相似度分数或单次 quick 提升写成创新已经证明。

## 完成定义

一个产品功能只有在正常路径、用户拒绝路径、配置缺失路径、权限失败路径、重启恢复路径和可观测性路径都可解释时，才可以从本清单打勾。实现、测试、文档和 `PROGRESS.md` 更新必须在同一个模块交付中完成。
