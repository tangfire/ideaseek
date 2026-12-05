-- 0009: 云端文件表 + db 底座字节行（文件切片）
-- 设计：docs/web-console/HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §2
--
-- 与设计稿的一处裁决（设计内部矛盾，按行为契约取舍）：
--   设计 §2 表定义写了 UNIQUE (project_id, path)，但 §3.4 与测试 12 要求
--   "同 path 覆盖：旧行 superseded、新行 ready、下载得新字节"——两行必须共存，
--   唯一键会挡住第二次插入。取 §3.4/测试 12（它们是验收契约）：
--   **path 上不设唯一键**，覆盖走"先把同 path 的 ready 行 CAS 置 superseded
--   （硬规则 2），再插入新行"；读路径只认 status='ready'。
--   (project_id, external_file_id) 唯一键保留，做上传幂等的原子件。
--
-- spike 0b 实测（2026-11-29）：受管 DDL 拒收 bytea（unsupported_type，
-- 白名单 boolean/integer/bigint/text/uuid/timestamptz/jsonb），text 对照计划
-- validated —— cloud_file_blob.data 用 **base64 text**，不是设计稿先写的 bytea。
-- 1 MiB 文件 ≈ 1.4 MB 文本，仍在请求体 8 MiB 安全线内。
--
-- 受管 DDL 子集（CLOUD_NATIVE_REFACTOR_PLAN.md:221）：无 CHECK/触发器/部分索引。
-- status 初值由 Function 代码显式生成（fake-db 不套 DDL 默认值）。

CREATE TABLE app.cloud_file (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id        uuid NOT NULL REFERENCES app.cloud_project(id),
  external_file_id  text NOT NULL,
  path              text NOT NULL,              -- 项目内相对路径，isSafeRelativePath + 前缀白名单校验
  original_name     text NOT NULL,              -- 浏览器原始文件名，仅展示
  size              bigint NOT NULL,
  content_hash      text NOT NULL,              -- sha256 字节摘要
  mime_type         text,
  storage_backend   text NOT NULL,              -- qoder_storage | db（如实记录实际底座）
  storage_key       text NOT NULL,              -- 服务端生成，用户 path 不参与存储寻址
  status            text NOT NULL,              -- ready | superseded（初值由代码生成）
  referenced_count  integer NOT NULL DEFAULT 0,  -- 无触发器，写路径代码维护 + 删前重查
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, external_file_id)
);

CREATE INDEX idx_file_project_status ON app.cloud_file (project_id, status);
CREATE INDEX idx_file_project_path ON app.cloud_file (project_id, path);

-- db 底座的字节行：与元数据分行，避免撑爆请求体与行宽。
-- file_id = FileStore 生成的 storage_key（db 底座下即 blob 行 uuid）。
CREATE TABLE app.cloud_file_blob (
  file_id uuid PRIMARY KEY,
  data    text NOT NULL                          -- base64（bytea 被受管 DDL 拒收，见上）
);
