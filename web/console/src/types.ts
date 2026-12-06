/**
 * 视图读接线的返回形状。与 `web/functions/views.ts` 一一对应；
 * 字段名沿用 cloud_* 列名，避免在中间再翻译一套词汇（NFR-12）。
 */
export interface RunSummary {
  external_run_id: string;
  phase_tag: string;
  stage_known: boolean;
  started_at: string | null;
  finished_at: string | null;
  /**
   * 以下都是 L1（REQUIREMENTS.md:109）：`projection_level='l2'` 的响应里
   * **根本没有这些键**，所以它们必须是可选的——把缺失渲染成 `undefined`
   * 就是公开页面上的一处破版。
   */
  status?: string;
  question?: string | null;
  block_reason?: string | null;
  heartbeat_at?: string | null;
  budget_usd_micro?: number;
  spent_usd_micro?: number;
  summary?: string | null;
  /** F2.5: 阻塞原因的详细说明——卡在哪、等什么、下一步建议。L1 字段。 */
  block_detail?: {
    kind: string;
    message: string;
    next?: string;
    /** 只有可写（Owner）才为真：只读读者的阻断卡不挂"去补充"动作。 */
    can_supply?: boolean;
    material_kinds?: string[];
    /** auth_required 时为真：Owner 可就地打开模型服务配置表单。 */
    can_configure?: boolean;
  } | null;
}

export interface StageProgress {
  stage: string;
  state: string;
  stage_known: boolean;
  gate_note: string | null;
  blocker_code: string | null;
}

export type TaskDetailValue = string | number | boolean | TaskDetailValue[] | { [label: string]: TaskDetailValue };

export interface StageTask {
  external_task_id: string;
  kind: string;
  status: string;
  attempt: number;
  max_attempts: number | null;
  started_at: string | null;
  ended_at: string | null;
  simulated: boolean;
  /** 缺口清单：由 task kind 与 payload 推导；正文/摘要任一存在即满足。 */
  input_checklist?: Array<{ need: string; have: boolean; action: string | null }>;
  input: Array<{ label: string; value: TaskDetailValue; truncated: boolean }>;
  output: Array<{ label: string; value: TaskDetailValue; truncated: boolean }>;
}

export interface StageTasksView {
  ok: true;
  external_run_id: string;
  stage: string;
  tasks: StageTask[];
  truncated: boolean;
}

export interface ResourcesView {
  ok: true;
  external_run_id: string;
  tasks: Array<StageTask & { stage: string | null }>;
  artifacts: Array<{
    external_artifact_id: string;
    external_task_id: string | null;
    kind: string;
    content_hash: string;
    size_bytes: number;
    status: string;
    committed_at: string | null;
  }>;
  tasks_truncated: boolean;
  artifacts_truncated: boolean;
}

export interface EventRow {
  seq: number;
  ts: string;
  phase_tag: string | null;
  type: string;
  summary: string;
  truncated: boolean;
  level: string;
  gap_before: number;
}

export interface ProjectIndexEntry {
  external_id: string;
  title: string;
  visibility: 'private' | 'link' | 'listed';
  last_sync_at: string | null;
  /** 已归档（D4 软删）：只有打开"显示已归档"时才会出现。 */
  archived?: boolean;
  /** 是不是我自己的项目——平台演示不是，行上就不该摆改/归档按钮。 */
  owned?: boolean;
  latest_run: RunSummary | null;
}

export interface IndexView {
  ok: true;
  generated_at: string;
  projects: ProjectIndexEntry[];
}

export interface ProjectView {
  ok: true;
  generated_at: string;
  visibility: 'private' | 'link' | 'listed';
  /** Function 侧的列级降级判定（F5.2）：`l2` 时下面这些 L1 字段不会出现在响应里。 */
  projection_level: 'full' | 'l2';
  /** 写权限只属于 Owner：前端据此隐藏排队按钮，不自己从可见性推断。 */
  writable?: boolean;
  redacted_fields?: string[];
  project: {
    external_id: string;
    title: string;
    question: string | null;
    strategy?: string | null;
    autonomy?: string | null;
    last_sync_at: string | null;
  };
  runs: RunSummary[];
  stages: StageProgress[];
  events: EventRow[];
  /** F8: Idea 看板数据——L1 字段，L2 降级时不返回。 */
  ideas?: IdeaSummary[];
  /** F9: 论文卡片——L1 字段，L2 降级时不返回。 */
  papers?: PaperCard[];
  /** F9: 结论陈述——L1 字段，L2 降级时不返回。 */
  claims?: ClaimRow[];
  /** F10: 实验结果——L1 字段，L2 降级时不返回。 */
  experiments?: ExperimentResult[];
  /** F10: 实验协议——L1 字段，L2 降级时不返回。 */
  protocols?: ProtocolSummary[];
  /** 本地还有多少批没同步上来——投影缺口的可见化，不是装饰。 */
  unsynced: { pending_batches: number; dropped_events: number } | null;
}

export type LiveFrame =
  | { type: 'state'; project_id: string; seq: number; run: RunSummary; stages: StageProgress[] }
  | { type: 'events'; project_id: string; seq: number; events: EventRow[] }
  | { type: 'revoked'; project_id: string; seq: number; reason: string };

/**
 * F8: Idea 看板与版本树相关类型。
 *
 * Idea 是研究假设的载体，每个 idea 有标题、机制摘要、状态、结论。
 * 版本树通过 parent_idea_id 链接，假设变更产生新 idea。
 */
export interface IdeaSummary {
  external_idea_id: string;
  title: string;
  /** L1: hypothesis 默认 withheld，只有 Owner 显式放开才可见。 */
  hypothesis?: string | null;
  hypothesis_disclosure: 'withheld' | 'structure' | 'full';
  mechanism_summary?: string | null;
  status: string;
  verdict?: string | null;
  version: number;
  parent_idea_id?: string | null;
  ideation_round_id?: string | null;
  paper_sources?: Array<{
    reference_id: string;
    paper_id: string | null;
    title: string | null;
    status: 'linked' | 'unverified' | 'missing' | 'ambiguous';
  }> | null;
}

export interface IdeationRound {
  external_round_id: string;
  round_index: number;
  note?: string | null;
  created_at?: string | null;
}

/**
 * F9: 证据链追溯相关类型。
 *
 * Claim 是论文中的结论陈述，通过 evidence_ref 链接到具体页码。
 */
export interface ClaimRow {
  external_claim_id: string;
  idea_id: string;
  text: string;
  support_level: string;
  evidence_ref?: {
    paper_external_id?: string;
    page?: number;
    section?: string;
  } | null;
}

export interface PaperCard {
  external_paper_id: string;
  title: string;
  question?: string | null;
  method_summary?: string | null;
  parse_status: string;
}

/**
 * F10: 实验结果与协议对比相关类型。
 */
export interface ExperimentResult {
  external_spec_id: string;
  title?: string | null;
  idea_id: string | null;
  scale: 'smoke' | 'quick' | 'standard' | 'handoff_manifest' | null;
  status: string;
  metrics?: Record<string, number> | null;
  verdict?: string | null;
  /** 执行记录：来自 run_experiment 任务行，模拟执行也有真实的时间与尝试数。 */
  execution?: {
    external_task_id: string;
    status: string;
    attempt: number;
    max_attempts: number | null;
    started_at: string | null;
    ended_at: string | null;
    error_summary: string | null;
  } | null;
  /** 归属这条实验的运行事件（object_id 匹配，最多最近 10 条）。 */
  events?: Array<{ ts: string; type: string; summary: string; level: string }>;
  metric_rows?: Array<{
    name: string;
    value: number;
    direction: 'higher' | 'lower' | null;
    stdev: number | null;
    n: number | null;
    controls: Array<{ method_id: string; value: number; stdev: number | null; delta: number | null }>;
  }>;
  context?: {
    workflow_run_id: string;
    kind: 'run_result' | 'legacy';
    spec_id: string | null;
    result_spec_id: string | null;
    code_commit: string | null;
    data_snapshot_id: string | null;
    protocol_id: string | null;
    slice_ids: string[] | null;
    seeds: number[] | null;
  } | null;
}

export interface ProtocolSummary {
  external_protocol_id: string;
  idea_id?: string | null;
  locked_at?: string | null;
  provenance?: string | null;
}

// ---------------------------------------------------------------------------
// M6: 审批信箱 / 成本 / 外发 / Token 管理
// ---------------------------------------------------------------------------

/**
 * F11: 审批请求——云端只存意向，生效需本地 pull + Owner 二次确认（REQUIREMENTS.md §3.3）。
 * kind 三值：protocol（协议审批）、decision（决策审批）、repair（修复审批）。
 */
export interface ApprovalRequest {
  id: string;
  /** 所属项目 external_id——侧栏待处理队列据此深链回项目页（旧后端可能缺省）。 */
  project_external_id?: string;
  run_external_id: string;
  external_approval_id: string;
  kind: 'protocol' | 'decision' | 'repair';
  summary: string;
  options: string[] | null;
  payload_hash: string | null;
  status: 'pending' | 'resolved' | 'expired';
  created_at: string;
  resolved_at: string | null;
  /** F11.4: 已提交的意向列表——多个审批人可能选不同选项，并列展示不自动合并。 */
  intents?: ApprovalIntent[];
}

/**
 * F11.3-F11.5: 审批意向——Owner 在界面上提交的选择，待本地引擎拉取后生效。
 * 生命周期：submitted → delivered → consumed。
 */
export interface ApprovalIntent {
  id: string;
  choice: string;
  note: string | null;
  submitted_at: string;
  delivered_at: string | null;
  consumed_at: string | null;
}

/** F12: 成本条目——整数微美元，避免浮点累加误差。 */
export interface CostEntry {
  id: string;
  run_external_id: string;
  external_cost_id: string;
  kind: 'token' | 'compute' | 'storage' | 'other';
  model_route: string | null;
  agent_role: string | null;
  usd_micro: number;
  tokens_in: number | null;
  tokens_out: number | null;
  ts: string;
}

/** F12: 成本汇总——按 run 聚合。 */
export interface CostSummary {
  run_external_id: string;
  total_usd_micro: number;
  total_tokens_in: number;
  total_tokens_out: number;
  budget_usd_micro: number;
  spent_usd_micro: number;
  /** F12.3: 重复成本标记——同一 run 内相同 model_route + kind 出现多次。 */
  duplicate_candidates: number;
  by_route: Record<string, number>;
}

/** F13: 外发条目——只有类别与计数，没有 prompt 字段（缺口⑫）。 */
export interface EgressEntry {
  id: string;
  run_external_id: string;
  external_egress_id: string;
  destination_class: string;
  data_class: string | null;
  event_count: number;
  bytes_approx: number | null;
  ts: string;
}

/** F16: 同步 Token——只存哈希，明文永不入库（NFR-02）。 */
export interface SyncToken {
  id: string;
  label: string | null;
  scopes: string[];
  project_scope: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** F16.2: 同步健康自检——最近批次状态与拒绝原因分布。 */
export interface SyncHealth {
  latest_batch: {
    external_batch_id: string;
    status: string;
    requested_at: string;
    rejected_reasons: string[] | null;
  } | null;
  pending_batches: number;
  rejected_reason_distribution: Record<string, number>;
}

// ---------------------------------------------------------------------------
// Web-First 反向通道：命令队列 / 本地 Agent 在线 / 仓库与文件上报
// 对应 `web/functions/commands.ts`，字段名沿用 cloud_command 列名（NFR-12）。
// ---------------------------------------------------------------------------

/** 命令状态机：queued→claimed→running→终态；expired 不会自动重排。 */
export type CommandStatus = 'queued' | 'claimed' | 'running' | 'succeeded' | 'failed' | 'expired' | 'canceled';

export interface CommandCard {
  command_id: string;
  type: string;
  status: CommandStatus;
  created_at: string;
  claimed_at: string | null;
  finished_at: string | null;
  projection_level: 'full' | 'l2';
  /** full 级才有这三个：载荷含研究问题，错误首行含本地路径线索。 */
  payload?: Record<string, unknown>;
  result?: Record<string, unknown> | null;
  error?: string | null;
}

/** 排了队但还没落到投影的创建请求：project_create 成功后项目行才由本地引擎写回来。 */
export interface ProvisioningEntry {
  command_id: string;
  status: CommandStatus;
  created_at: string;
  name: string | null;
}

/**
 * 操作台账的一行（Phase 9.4）。它就是 cloud_command 那一行本身，不是另造的审计表：
 * `error` 只有首行且截到 200 字符，本地路径与输出正文不进云。
 */
export interface AuditEntry {
  command_id: string;
  type: string;
  status: CommandStatus;
  created_at: string;
  finished_at: string | null;
  /** 命令还没落到某个项目上时为 null（例如待创建的 project_create）。 */
  project: string | null;
  error: string | null;
}

export interface CommandsView {
  ok: true;
  generated_at: string;
  projection_level: 'full' | 'l2';
  writable: boolean;
  commands: CommandCard[];
  provisioning: ProvisioningEntry[];
  /** 只有 `external_id` 为空的全局读数才有；项目视图用 commands 自身当台账。 */
  audit?: AuditEntry[];
}

export interface LocalProjectEntry {
  path: string | null;
  name: string | null;
  external_id: string | null;
}

export interface AgentPresenceView {
  ok: true;
  generated_at: string;
  writable: boolean;
  online: boolean;
  last_seen_at: string | null;
  agent_version: string | null;
  active_commands: number;
  local_projects: LocalProjectEntry[];
  reported_for_project: boolean;
}

export interface GitState {
  branch: string | null;
  ahead: number | null;
  behind: number | null;
  staged: number | null;
  unstaged: number | null;
  untracked: number | null;
  last_commit_hash: string | null;
  last_commit_at: string | null;
  last_commit_text: string | null;
  dirty: boolean | null;
  /**
   * Phase 7：都由 Agent 上一轮心跳盖上，`null` = Agent 还没上报过这一项，
   * 与"上报了但是空集合"是两回事，前端不能把 null 画成"没有分支"。
   */
  branches?: GitBranchEntry[] | null;
  /** 只有路径：冲突正文不进云，解决动作在用户自己的终端里做。 */
  conflicts?: string[] | null;
  /** 只有名字。URL 可能内嵌凭据，云端不落库。 */
  remotes?: string[] | null;
  reported_at: string;
}

export interface GitBranchEntry {
  name: string;
  current: boolean;
  ahead: number | null;
  behind: number | null;
}

export interface FileNode {
  path: string;
  kind: string;
  size: number | null;
  mime_type: string | null;
  updated_at: string | null;
  reported_at: string;
}

export interface RepoView {
  ok: true;
  generated_at: string;
  projection_level: 'full';
  writable: boolean;
  git: GitState | null;
  files: FileNode[];
  file_count: number;
}

// ---------------------------------------------------------------------------
// Phase 9 协作与分享：对应 `web/functions/access.ts`
// ---------------------------------------------------------------------------

/** `joined` 按邮箱有没有 cloud_owner 行算，不是按 owner_id 回填——邀请先于首次登录是常态。 */
export interface GrantEntry {
  id: string;
  email: string | null;
  /** reviewer 读到 full（含 L1），viewer 只到 L2；平台没有 editor 这一档。 */
  role: 'reviewer' | 'viewer';
  joined: boolean;
  created_at: string;
  revoked_at: string | null;
}

/** 链接行只有 id 与时间：明文 token 在创建响应里出现一次，云端只留哈希。 */
export interface ShareEntry {
  id: string;
  created_at: string;
  revoked_at: string | null;
}

export interface AccessView {
  ok: true;
  generated_at: string;
  writable: true;
  grants: GrantEntry[];
  shares: ShareEntry[];
}
