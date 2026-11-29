# 研究质量链优化 · 服务器专项验收（QUALITY_ACCEPTANCE.md）

本文件验证"研究质量链优化"5 phase 的质量门在**真实链路**上生效。与 `ACCEPTANCE_SERVER.md` 并行执行：安装/铁律/证据格式/修复自主权沿用该文件；**论文质量相关断言以本文件为准**。

背景：上一轮服务器测试的产出——烂 idea（消融打平主方法）、对比基线全是自写变体、数据集像 demo（小切片当证据）、渲染硬伤——正是本次优化要消灭的缺陷。验收的核心思路：**逐条证明旧的偷懒路径现在会被拦截，然后用真实材料跑到一篇门禁全绿的论文**。

## 门禁清单（验收对象）

| 上一轮的缺陷 | 门 | 拦截点 |
|---|---|---|
| idea 无新意/从未判断 | novelty 缺失或过期即阻断；每条 claim 必须带 `evidence[]` 引证；degraded 本地 pass 7 天新鲜度时钟 | `idea experiment` 入口 |
| 基线非 SOTA、全是自写变体 | `baseline-adequacy-v1` agent 判定（≥1 已发表基线，带引证行）+ `comparison plan` 规划近期强基线清单 | `paper compile`（`comparison gate` 只警告） |
| 零基线也放行 | comparison 注册表为空 → gate 阻断 | `comparison gate` / `next` |
| 数据集像 demo、无溯源 | 评审输入携带 `dataset-candidates`/`dataset-acquisitions`（来源+hash），量规新增 `dataset quality` 轴；数据集走 `discover→authorize→acquire` 自主获取 | `idea review` |
| smoke 小切片当论文证据 | 证据档位门：smoke 档禁编译；quick 档手稿必须含 `Evidence tier:` 声明 | `paper compile` |
| 双种子结果全同（零方差） | 阻断 `set-status SUPPORTED`，`--waive-zero-variance` 记 Decision | analysis 阶梯 + set-status |
| 无判定产物直设 SUPPORTED | analysis verdict 与 `evidence-strength-v1` 产物必须同时在场 | `set-status SUPPORTED` |
| 渲染硬伤 | 未解析引用、figure 未入 float 环境、smoke-only 表行 | `paper compile` |
| 论文声明与结果不符 | plan claim 与 analysis verdict 机械对账 | `paper plan` |
| 成稿无人审 | `manuscript-review-v1`（`--review`，warn 门） | `paper compile --review` |

## 铁律

沿用 `ACCEPTANCE_SERVER.md`：密钥零接触（key 只由用户亲自 export 或 `/models setup` 隐藏输入）；`papers/`、`datasets/`、`comparisons/` 原件只读；不得删除任何检查换绿；证据 append-only 进 `docs/ACCEPTANCE_EVIDENCE.md`；修复遵守其"有界修复自主权"（单点缺陷可修+回归测试+小 commit+推送，3 次失败记 BLOCKED）。

## 阶段

### Q0 — 拉取与构建（确认被测代码）

```bash
cd <workspace>/ideaseek && git pull --rebase origin main && bash setup.sh
git log --oneline -5        # 顶部应含质量门与 setup 持久化相关提交（2025347 之后）
grep -c resolve_persistent_node_prefix setup.sh   # ≥1：DSW 持久化前缀特性在场
node dist/cli.js --version
node dist/cli.js doctor     # 只记录 presence，绝不打印 key
```

setup.sh 已把 node/pnpm 装进 `/mnt/workspace/.ideaseek-tools/`（DSW 重启不丢，重跑只是快速软链）。**会话工具持久化（一次性，可选）**：若 `qoderclicn` 等会话工具装在系统目录（`/usr/local`、`/root`），重启同样消失——手动迁移一次：

```bash
mkdir -p /mnt/workspace/.ideaseek-tools/bin
B=$(readlink -f "$(command -v qoderclicn)") && cp -a "$B" /mnt/workspace/.ideaseek-tools/bin/qoderclicn && chmod +x /mnt/workspace/.ideaseek-tools/bin/qoderclicn
```

此后每个会话 `bash setup.sh` 会把 `.ideaseek-tools/bin` 挂上 PATH（setup.sh 只认目录、不认工具名）。注意：持久副本不跟随工具自更新——工具升级后重跑上面两行刷新。

### Q1 — Linux 全量回归（门禁的机器侧证据）

```bash
cd <workspace>/ideaseek && pnpm test > /tmp/gate-linux.log 2>&1; echo EXIT=$?
```

断言：主 lane + 交互 lane + python **0 failed**。基准（Windows gate36）：主 219 文件/1976 通过/4 跳过、交互 4 文件/59 通过、python OK；Linux 数字可略异，以 0 failed 为准。任一失败 → 按修复自主权处理（根因 → 回归测试 → 小 commit → 推送），修不了记 BLOCKED。

### Q2 — 全新项目真实链路（负路径自然触发）

**用全新目录 `<workspace>/journey-q`**，不要复用 journey-a 旧状态（旧产物早于新契约，会把验收耗在考古上）。放入 ≥2 篇真实论文后走链：`init` → `scan` → ingest → ideate/create。

1. **断言 A**：idea 尚无 novelty 报告时 `idea experiment <id>` → exit 2，提示 `ideaseek idea novelty` 或 `--waive-novelty`
2. `idea novelty <id>` → 读 `ideas/<id>/novelty.json`：每条 claim 有非空 `evidence[]`，`ref` ∈ candidates 或 `local-index`，锚点 claim 引证了自己的 `closestPaperRef`
3. 若报告 `priorArtDegraded: true`：随后 `idea experiment` 的 stderr 出现 `prior-art degraded` 警告（新鲜放行；把 `generatedAt` 改老于 7 天再跑 → 阻断并点名双出口，即新鲜度时钟；`stale --idea` 同步行显示时钟过期）——用完恢复原值
4. **断言 B**：0 条 comparison 时 `comparison gate` 阻断并提示 `comparison discover`
5. **自主找 SOTA**：`comparison plan`（Comparison Planner 综合研究问题/语料/近期文献提出清单，须含近期强基线与直接最近邻）→ `comparison matrix --confirm` 应用到注册表；或走 `comparison discover` 候选 → 注册**已发表**方法（官方 repo 或论文实现）。**自写骨架只允许用于 smoke 过门，不得作为论文证据**——这正是上一轮的病灶。断言：注册表 ≥1 方法带已发表来源论文
6. **自主找数据集**：`datasets discover --question "<研究问题>" --json` → `datasets explain <id>`（来源/许可/大小/与问题的关联理由）→ `datasets authorize <id> --grant --reason "..."` → `datasets acquire <id> ... --confirm` → `data describe`。**断言 G**：`knowledge/dataset-candidates.json` 与 `knowledge/dataset-acquisitions.json` 存在，records 带 `sourceUrl` + `sha256`（真实下载溯源，非 demo 手放数据）
7. `comparison assess` → `knowledge/baseline-adequacy.json`：`verdict` + 非空引证 `evidence[]`
8. `protocol propose` → `confirm protocol`：声明的 `baselineEntries` 未注册 → 拒绝锁定并给出注册命令（注册后通过）
9. 实验 `--scale quick`、≥2 seeds：若种子结果全同 → `set-status SUPPORTED` 被零方差阻断（**断言 C**）；`--waive-zero-variance` 记 Decision 后可过
10. `idea analyze` → 生成 `ideas/<id>/experiments/evidence-strength-v1` 产物（contract 正确、带引证）
11. **断言 D**：缺 analysis verdict 或缺 evidence-strength 产物时 `set-status SUPPORTED` 阻断；两者齐备后通过
12. `idea review <id>` → **断言 H**：Review artifact 的 `inputs` 含 `dataset-candidates` 与 `dataset-acquisitions`（或在 `scope.unavailable` 里如实声明缺失），且量规含 `dataset quality` 轴——评审员必须看得到"用了什么数据、从哪来的"才能判玩具级证据

### Q3 — 论文链（编译门逐条触发）

1. **断言 E**：无 `baseline-adequacy` verdict 或 verdict≠adequate → `paper compile` 拒绝（exit≠0，点名 adequacy 与 `comparison assess`）。若表里只有 asserted/自写基线，assess 给不出 adequate → 同样被拦——**这就是"基线非 SOTA"的拦截**
2. **断言 F**：smoke 档证据 → 编译阻断；quick 档而手稿缺 `Evidence tier:` 行 → 拒绝；补声明后通过
3. `paper results` 默认不含 ablation 行（`--include-ablations` 才纳入），导出行带 `sourceKind`
4. `paper compile --review` → `reports/paper/manuscript-review.json`：verdict + issues；revise 打印 issue 但构建仍成功（warn 门）
5. 抽查编译日志无 `undefined references/citations`、无"figure 未入环境"

### Q4 — 论文水平终检（对照上一轮的烂论文）

对最终 `main.pdf` 与产物逐条打勾：

- [ ] ≥1 行来自**已发表**基线（`sourceKind` 标注，非全部 own/asserted）
- [ ] 数据集经 `discover→authorize→acquire` 自主获取且有溯源（`sourceUrl`+`sha256`），评审 inputs 含 dataset 两项、量规按 `dataset quality` 轴给出判定（非玩具级，或已如实标注弱点）
- [ ] 无 smoke 档数据行；若为 quick 证据，正文含 `Evidence tier:` 声明
- [ ] ≥2 seeds 且非零方差（或存在豁免 Decision 记录）
- [ ] novelty 报告新鲜、claim 带引证
- [ ] `baseline-adequacy` verdict=adequate 且带引证行
- [ ] `manuscript-review` 判定已记录（revise 则 issue 已列出）
- [ ] 无未解析引用、无文字框假 Figure、坐标轴可读（可用性警告已处理）

### Q5 — 回报

按 `ACCEPTANCE_SERVER.md` 的 STAGE 格式逐段输出（`=== Q-STAGE n ===` 结果/证据行/摘要），并在 `docs/ACCEPTANCE_EVIDENCE.md` 追加质量门验收表 + ≤10 行总结：每道门是"真实链路自然触发拦截"还是"仅测试覆盖"、论文是否达到可投递的最低基线、仍缺什么（如实，不粉饰）。

## 预期边界（如实）

- 门禁强制的是**诚实与最低质量线**，不直接生产好论文：选题新意、基线是否真 SOTA、数据集是否真实仍依赖 agent 判断与你提供的真实材料；判断产物本身的质量靠 `--review` 与人工把关。
- 标准档全量实验仍经 `experiment handoff` 由用户自行执行，平台不跑全量训练。
- 若真实链路仍产出低质内容，保留门禁证据与产物回传——说明下一处要优化的是判断质量而非边界，继续迭代。
