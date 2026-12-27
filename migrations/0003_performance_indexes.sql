-- Performance indexes for high-frequency D1 queries

CREATE INDEX IF NOT EXISTS idx_prod_pub_id
  ON catalog_product(is_published, id DESC);

CREATE INDEX IF NOT EXISTS idx_ondemand_order_status
  ON catalog_ondemand_order(LOWER(status));

CREATE INDEX IF NOT EXISTS idx_repair_status
  ON repair_ticket(status);

CREATE INDEX IF NOT EXISTS idx_activity_event_created
  ON site_activity(event_type, created_at DESC);
