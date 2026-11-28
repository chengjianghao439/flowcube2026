-- FlowCube ERP - Migration 305
-- 小满专业知识库与公司业务规则库（依托现有 product_categories 大/小分类树与 product_items，不另建第二套商品体系）
-- 幂等执行：仅 CREATE TABLE IF NOT EXISTS，预留向量检索列（embedding_*）。

CREATE TABLE IF NOT EXISTS `ai_kb_documents` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `doc_type` VARCHAR(32) NOT NULL DEFAULT 'product_knowledge' COMMENT 'product_knowledge=产品知识 | business_rule=业务规则 | sop=操作规范',
  `scope_type` VARCHAR(20) NOT NULL DEFAULT 'category' COMMENT 'category=按商品大/小分类挂接 | global=全局通用',
  `title` VARCHAR(200) NOT NULL COMMENT '知识标题',
  `summary` VARCHAR(500) DEFAULT NULL COMMENT '摘要',
  `source_filename` VARCHAR(255) DEFAULT NULL COMMENT '原始文件名',
  `file_ext` VARCHAR(16) DEFAULT NULL COMMENT '文件后缀（md/txt/xlsx/xls/csv/docx/pdf）',
  `file_size` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '原始文件字节数',
  `file_sha256` CHAR(64) DEFAULT NULL COMMENT '原始文件 SHA-256',
  `raw_markdown` MEDIUMTEXT NOT NULL COMMENT '解析或编辑后的规范文本正文',
  `parse_status` VARCHAR(16) NOT NULL DEFAULT 'ready' COMMENT 'ready=已就绪 | failed=解析失败',
  `parse_error` VARCHAR(500) DEFAULT NULL COMMENT '解析失败说明',
  `version` INT UNSIGNED NOT NULL DEFAULT 1 COMMENT '版本号',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1 COMMENT '是否启用参与检索',
  `tags_json` JSON DEFAULT NULL COMMENT '标签数组 JSON',
  `created_by` BIGINT UNSIGNED DEFAULT NULL COMMENT '创建人用户ID',
  `created_by_name` VARCHAR(80) DEFAULT NULL COMMENT '创建人姓名',
  `updated_by` BIGINT UNSIGNED DEFAULT NULL COMMENT '最后修改人用户ID',
  `updated_by_name` VARCHAR(80) DEFAULT NULL COMMENT '最后修改人姓名',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_kb_doc_type_active` (`doc_type`, `is_active`, `deleted_at`),
  KEY `idx_kb_doc_scope` (`scope_type`, `deleted_at`),
  KEY `idx_kb_doc_sha` (`file_sha256`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满知识库文档主表';

CREATE TABLE IF NOT EXISTS `ai_kb_document_categories` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `document_id` BIGINT UNSIGNED NOT NULL COMMENT '关联 ai_kb_documents.id',
  `category_id` BIGINT UNSIGNED NOT NULL COMMENT '关联现有 product_categories.id（支持大分类或任意下级小分类）',
  `category_level` TINYINT UNSIGNED NOT NULL DEFAULT 1 COMMENT '分类层级快照（1=大分类，2-4=小分类）',
  `category_name_snapshot` VARCHAR(120) NOT NULL DEFAULT '' COMMENT '分类名称快照',
  `category_path_snapshot` VARCHAR(200) NOT NULL DEFAULT '' COMMENT '祖先分类ID路径快照',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_kb_doc_cat` (`document_id`, `category_id`),
  KEY `idx_kb_cat_doc` (`category_id`, `document_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='知识库文档与现有商品分类多对多关联表';

CREATE TABLE IF NOT EXISTS `ai_kb_chunks` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `document_id` BIGINT UNSIGNED NOT NULL COMMENT '关联 ai_kb_documents.id',
  `chunk_index` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '分块顺序号',
  `heading` VARCHAR(255) NOT NULL DEFAULT '' COMMENT '分块标题或表名',
  `content` MEDIUMTEXT NOT NULL COMMENT '分块正文',
  `structured_meta_json` JSON DEFAULT NULL COMMENT '结构化元数据（表头/通用规格维度等）',
  `token_count` INT UNSIGNED NOT NULL DEFAULT 0 COMMENT '估算字符/词元数',
  `embedding_model` VARCHAR(80) DEFAULT NULL COMMENT '预留：向量模型名',
  `embedding_dim` SMALLINT UNSIGNED DEFAULT NULL COMMENT '预留：向量维度',
  `embedding_json` JSON DEFAULT NULL COMMENT '预留：向量数组',
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_kb_chunk_doc` (`document_id`, `chunk_index`),
  FULLTEXT KEY `ft_kb_chunk_content` (`heading`, `content`) WITH PARSER ngram
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满知识库分块检索表';

CREATE TABLE IF NOT EXISTS `ai_kb_aliases` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `alias_term` VARCHAR(120) NOT NULL COMMENT '口语/行业简称/别称',
  `canonical_term` VARCHAR(150) NOT NULL COMMENT '标准术语或系列名',
  `category_id` BIGINT UNSIGNED DEFAULT NULL COMMENT '可选关联现有 product_categories.id（大/小分类，不写死单品）',
  `document_id` BIGINT UNSIGNED DEFAULT NULL COMMENT '可选关联知识文档ID',
  `notes` VARCHAR(300) DEFAULT NULL COMMENT '说明',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_by` BIGINT UNSIGNED DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_kb_alias_term` (`alias_term`, `deleted_at`),
  KEY `idx_kb_alias_cat` (`category_id`, `deleted_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='小满知识库行业简称与分类术语映射表';
