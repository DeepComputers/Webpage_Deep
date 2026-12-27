-- Deep Computers & Telecom - D1 Schema Migration

CREATE TABLE IF NOT EXISTS "catalog_firebaseadminaccessrequest" ("id" integer NOT NULL PRIMARY KEY AUTOINCREMENT, "firebase_uid" varchar(128) NOT NULL UNIQUE, "email" varchar(254) NOT NULL, "display_name" varchar(160) NOT NULL, "status" varchar(10) NOT NULL, "created_at" datetime NOT NULL, "reviewed_at" datetime NULL, "approved_user_id" integer NULL REFERENCES "auth_user" ("id") DEFERRABLE INITIALLY DEFERRED, "reviewed_by_id" integer NULL REFERENCES "auth_user" ("id") DEFERRABLE INITIALLY DEFERRED);

CREATE TABLE IF NOT EXISTS "catalog_brand" ("id" integer NOT NULL PRIMARY KEY AUTOINCREMENT, "name" varchar(120) NOT NULL UNIQUE, "summary" varchar(240) NOT NULL, "website_url" varchar(200) NOT NULL, "logo_url" varchar(200) NOT NULL, "display_order" integer unsigned NOT NULL CHECK ("display_order" >= 0), "is_published" bool NOT NULL);

CREATE TABLE IF NOT EXISTS "catalog_certificate" ("id" integer NOT NULL PRIMARY KEY AUTOINCREMENT, "title" varchar(160) NOT NULL, "issuer" varchar(120) NOT NULL, "description" text NOT NULL, "credential_id" varchar(120) NOT NULL, "issued_on" date NULL, "expires_on" date NULL, "document_url" varchar(200) NOT NULL, "display_order" integer unsigned NOT NULL CHECK ("display_order" >= 0), "is_published" bool NOT NULL);

CREATE TABLE IF NOT EXISTS "catalog_product" ("id" integer NOT NULL PRIMARY KEY AUTOINCREMENT, "name" varchar(160) NOT NULL, "category" varchar(20) NOT NULL, "description" text NOT NULL, "image_url" varchar(200) NOT NULL, "price" decimal NULL, "product_url" varchar(200) NOT NULL, "display_order" integer unsigned NOT NULL CHECK ("display_order" >= 0), "brand_id" bigint NULL REFERENCES "catalog_brand" ("id") DEFERRABLE INITIALLY DEFERRED, "is_published" bool NOT NULL, subtype VARCHAR(100) DEFAULT '', original_price DECIMAL(10, 2) NULL, stock_status VARCHAR(30) DEFAULT 'in_stock', badge VARCHAR(40) DEFAULT '', warranty VARCHAR(80) DEFAULT '');

CREATE TABLE IF NOT EXISTS catalog_ondemand_product (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(200) NOT NULL,
                brand VARCHAR(100) NOT NULL,
                category VARCHAR(60) NOT NULL,
                specs TEXT NOT NULL,
                eta VARCHAR(60) DEFAULT '24–48 Hours',
                image_url VARCHAR(400) NOT NULL,
                is_featured BOOLEAN DEFAULT 1,
                display_order INTEGER DEFAULT 0
            );

CREATE TABLE IF NOT EXISTS catalog_ondemand_order (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_name VARCHAR(120) NOT NULL,
                phone VARCHAR(30) NOT NULL,
                product_title VARCHAR(200) NOT NULL,
                brand VARCHAR(60) DEFAULT '',
                category VARCHAR(60) DEFAULT '',
                notes TEXT DEFAULT '',
                status VARCHAR(30) DEFAULT 'pending',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS store_settings (
                key VARCHAR(80) PRIMARY KEY,
                value TEXT NOT NULL DEFAULT '',
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS site_activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type VARCHAR(40) NOT NULL DEFAULT 'page_view',
                page VARCHAR(120) DEFAULT '/',
                detail VARCHAR(240) DEFAULT '',
                client_id VARCHAR(64) DEFAULT '',
                device_info VARCHAR(120) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS repair_ticket (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ticket_code VARCHAR(24) UNIQUE NOT NULL,
                customer_name VARCHAR(120) NOT NULL,
                phone VARCHAR(20) NOT NULL,
                device_type VARCHAR(60) NOT NULL DEFAULT 'Laptop',
                device_model VARCHAR(160) DEFAULT '',
                issue_description TEXT DEFAULT '',
                diagnosis_notes TEXT DEFAULT '',
                estimated_cost DECIMAL(10, 2) NULL,
                status VARCHAR(30) DEFAULT 'Received',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

CREATE TABLE IF NOT EXISTS admin_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor_email VARCHAR(254) NOT NULL,
                action VARCHAR(60) NOT NULL,
                entity_type VARCHAR(40) NOT NULL,
                entity_id VARCHAR(40) DEFAULT '',
                summary VARCHAR(300) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );

CREATE INDEX IF NOT EXISTS "catalog_firebaseadminaccessrequest_approved_user_id_a1f0e503" ON "catalog_firebaseadminaccessrequest" ("approved_user_id");
CREATE INDEX IF NOT EXISTS "catalog_firebaseadminaccessrequest_reviewed_by_id_8fc47434" ON "catalog_firebaseadminaccessrequest" ("reviewed_by_id");
CREATE INDEX IF NOT EXISTS "catalog_brand_display_order_facfbd14" ON "catalog_brand" ("display_order");
CREATE INDEX IF NOT EXISTS "catalog_brand_is_published_923e971d" ON "catalog_brand" ("is_published");
CREATE INDEX IF NOT EXISTS "catalog_certificate_display_order_c6430bc9" ON "catalog_certificate" ("display_order");
CREATE INDEX IF NOT EXISTS "catalog_certificate_is_published_9e91ea1e" ON "catalog_certificate" ("is_published");
CREATE INDEX IF NOT EXISTS "catalog_product_category_5cf29444" ON "catalog_product" ("category");
CREATE INDEX IF NOT EXISTS "catalog_product_display_order_54d4038d" ON "catalog_product" ("display_order");
CREATE INDEX IF NOT EXISTS "catalog_product_brand_id_bb0c7890" ON "catalog_product" ("brand_id");
CREATE INDEX IF NOT EXISTS "catalog_product_is_published_5627a755" ON "catalog_product" ("is_published");
CREATE INDEX IF NOT EXISTS "catalog_pro_is_publ_d6fa75_idx" ON "catalog_product" ("is_published", "category");
CREATE INDEX IF NOT EXISTS idx_prod_pub_cat ON catalog_product(is_published, category);
CREATE INDEX IF NOT EXISTS idx_brand_pub ON catalog_brand(is_published);
CREATE INDEX IF NOT EXISTS idx_cert_pub ON catalog_certificate(is_published);
CREATE INDEX IF NOT EXISTS idx_ondemand_brand ON catalog_ondemand_product(brand);
CREATE INDEX IF NOT EXISTS idx_ondemand_cat ON catalog_ondemand_product(category);
CREATE INDEX IF NOT EXISTS idx_ondemand_disp ON catalog_ondemand_product(display_order);
CREATE INDEX IF NOT EXISTS idx_activity_created ON site_activity(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_client ON site_activity(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_repair_code ON repair_ticket(ticket_code);
CREATE INDEX IF NOT EXISTS idx_repair_phone ON repair_ticket(phone);
CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit_log(created_at DESC);
