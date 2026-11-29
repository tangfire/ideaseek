-- 0008: 论文材料登记表（M0 文本链路）
-- 设计：docs/web-console/HIGH_LEVEL_DESIGN_PAPER_MATERIAL.md §2
-- 文件表 cloud_file 随文件切片（0009）落地，避免建了会被重塑的空表。
--
-- 受管 DDL 子集（CLOUD_NATIVE_REFACTOR_PLAN.md:221）：无 CHECK/触发器/部分索引。
-- status 等初值由 Function 代码显式生成（fake-db 不套 DDL 默认值，代码不写
-- created_at 就会复现 cloud_task 排序那类"测试绿、真库坏"的 bug）。
--
-- 两条唯一键是幂等的原子件（平台硬规则 1：认领 = 唯一键插入）：
--   (project_id, external_material_id) —— 材料身份；
--   (project_id, content_hash)         —— 同内容重复提交走 insertIfAbsent 抢占，
--                                         落败方读回现值复用；删后重贴同内容
--                                         走"复活"路径（见 materials.ts）。

CREATE TABLE app.cloud_material (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id           uuid NOT NULL REFERENCES app.cloud_project(id),
  external_material_id text NOT NULL,
  kind                 text NOT NULL,              -- paper_text | paper_abstract（白名单在写路径）
  title                text,
  content              text NOT NULL,              -- 用户论文语料：只读视图不返回，不进 Git/事件
  content_bytes        integer NOT NULL,
  content_hash         text NOT NULL,              -- sha256(kind + '\n' + content)
  status               text NOT NULL,              -- pending | consumed | superseded（初值由代码生成）
  consumed_task_id     uuid REFERENCES app.cloud_task(id),
  source_file_id       uuid,                       -- M1：由文件提取时指向 cloud_file
  created_by           uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, external_material_id),
  UNIQUE (project_id, content_hash)
);

CREATE INDEX idx_material_project_status ON app.cloud_material (project_id, status);
