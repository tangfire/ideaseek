-- 0010: 每 Owner 一份的 LLM 服务凭据配置（控制台可视化配置，替代写死 Key）
-- 设计：仓库不再保存任何 API Key；凭据只存这一张表，读路径永不返回 api_key。
--
-- 受管 DDL 子集（CLOUD_NATIVE_REFACTOR_PLAN.md:221）：无 CHECK/触发器/部分索引。
-- provider 取值 openai | anthropic（白名单在写路径 llm-config.ts）。
-- validated_at 由保存路径显式写入（校验通过才落库），不依赖默认值语义。
--
-- UNIQUE (owner_id) 是幂等原子件：一个 Owner 只有一份配置，更新走
-- select → update/insert（与 tokenCreate 同一风格）。

CREATE TABLE app.cloud_llm_config (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      uuid NOT NULL REFERENCES app.cloud_owner(id),
  provider      text NOT NULL,              -- openai | anthropic
  base_url      text NOT NULL,              -- OpenAI 兼容根地址或 Anthropic 根地址
  model         text NOT NULL,
  api_key       text NOT NULL,              -- 只进这张表：不进 Git/事件/日志/读接口
  validated_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (owner_id)
);
