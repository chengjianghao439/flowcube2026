-- 341: 商品与货架/库位绑定表（按仓库隔离，支持多货架/库位绑定 + 唯一主位生成列守卫）
-- 业务规则：
--   1) 必填绑定到 warehouse_racks（货架），可选细化到该货架下的 warehouse_locations（具体库位，NULL=绑到整架）
--   2) 软删活跃唯一性通过生成列 active_unique_guard 保证，解绑后再重绑不会冲突
--   3) 同一仓库同一商品最多只有 1 条 is_primary = 1 的主位，通过 primary_unique_guard 唯一索引兜底

CREATE TABLE IF NOT EXISTS product_rack_bindings (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  warehouse_id         BIGINT UNSIGNED NOT NULL               COMMENT '所属仓库 ID',
  product_id           BIGINT UNSIGNED NOT NULL               COMMENT '商品 ID（product_items.id）',
  rack_id              BIGINT UNSIGNED NOT NULL               COMMENT '货架 ID（warehouse_racks.id）',
  location_id          BIGINT UNSIGNED NULL DEFAULT NULL      COMMENT '可选细化库位 ID（warehouse_locations.id，NULL 表示绑定到整组货架）',
  is_primary           TINYINT(1)      NOT NULL DEFAULT 0     COMMENT '1=主货架/主库位，0=备选',
  created_by           BIGINT UNSIGNED NULL DEFAULT NULL      COMMENT '创建人 ID',
  created_by_name      VARCHAR(100)    NULL DEFAULT NULL      COMMENT '创建人姓名',
  updated_by           BIGINT UNSIGNED NULL DEFAULT NULL      COMMENT '最后更新人 ID',
  updated_by_name      VARCHAR(100)    NULL DEFAULT NULL      COMMENT '最后更新人姓名',
  deleted_at           DATETIME        NULL DEFAULT NULL      COMMENT '软删时间（解绑）',
  created_at           DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at           DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  active_unique_guard  VARCHAR(120)    GENERATED ALWAYS AS (
    IF(deleted_at IS NULL, CONCAT(warehouse_id, ':', product_id, ':', rack_id, ':', COALESCE(location_id, 0)), NULL)
  ) STORED,
  primary_unique_guard VARCHAR(64)     GENERATED ALWAYS AS (
    IF(deleted_at IS NULL AND is_primary = 1, CONCAT(warehouse_id, ':', product_id), NULL)
  ) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uk_prb_active_guard (active_unique_guard),
  UNIQUE KEY uk_prb_primary_guard (primary_unique_guard),
  INDEX idx_prb_wh_product (warehouse_id, product_id, deleted_at),
  INDEX idx_prb_wh_rack (warehouse_id, rack_id, deleted_at),
  INDEX idx_prb_wh_location (warehouse_id, location_id, deleted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='商品与货架/库位绑定关系';
