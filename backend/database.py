import sqlite3
import logging
from contextlib import contextmanager
from backend.config import DB_PATH

logger = logging.getLogger("deep_computers.database")


@contextmanager
def get_db():
    """Provides a thread-safe SQLite connection in WAL mode with Row factory."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), timeout=15.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    """Initializes tables, indexes, and performance PRAGMAs."""
    with get_db() as conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA cache_size=-64000;")  # 64MB cache

        # Brand Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_brand (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(120) UNIQUE NOT NULL,
                summary VARCHAR(240) DEFAULT '',
                website_url VARCHAR(200) DEFAULT '',
                logo_url VARCHAR(200) DEFAULT '',
                display_order INTEGER DEFAULT 0,
                is_published BOOLEAN DEFAULT 1
            );
        """)

        # Product Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_product (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(160) NOT NULL,
                category VARCHAR(20) NOT NULL,
                brand_id INTEGER NULL,
                description TEXT DEFAULT '',
                image_url VARCHAR(200) DEFAULT '',
                price DECIMAL(10, 2) NULL,
                product_url VARCHAR(200) DEFAULT '',
                display_order INTEGER DEFAULT 0,
                is_published BOOLEAN DEFAULT 1,
                subtype VARCHAR(100) DEFAULT '',
                FOREIGN KEY (brand_id) REFERENCES catalog_brand(id) ON DELETE SET NULL
            );
        """)

        # Certificate Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_certificate (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title VARCHAR(160) NOT NULL,
                issuer VARCHAR(120) DEFAULT '',
                description TEXT DEFAULT '',
                credential_id VARCHAR(120) DEFAULT '',
                issued_on DATE NULL,
                expires_on DATE NULL,
                document_url VARCHAR(200) DEFAULT '',
                display_order INTEGER DEFAULT 0,
                is_published BOOLEAN DEFAULT 1
            );
        """)

        # On-Demand / On-Order Product Catalog Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_ondemand_product (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name VARCHAR(200) NOT NULL,
                brand VARCHAR(60) NOT NULL,
                category VARCHAR(60) NOT NULL,
                specs TEXT NOT NULL,
                eta VARCHAR(60) NOT NULL DEFAULT '24-48 Hours',
                image_url VARCHAR(500) NOT NULL,
                is_featured BOOLEAN NOT NULL DEFAULT 0,
                display_order INTEGER NOT NULL DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)

        # Customer On-Demand Orders Inquiry Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_ondemand_order (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                customer_name VARCHAR(120) NOT NULL,
                phone VARCHAR(20) NOT NULL,
                product_title VARCHAR(200) NOT NULL,
                brand VARCHAR(60) DEFAULT '',
                category VARCHAR(60) DEFAULT '',
                notes TEXT DEFAULT '',
                status VARCHAR(30) DEFAULT 'Pending',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)

        # Admin Access Request Audit Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS catalog_firebaseadminaccessrequest (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email VARCHAR(254) NOT NULL,
                requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                status VARCHAR(20) DEFAULT 'pending'
            );
        """)

        # Indexes for Sub-Millisecond Filtering
        conn.execute("CREATE INDEX IF NOT EXISTS idx_prod_pub_cat ON catalog_product(is_published, category);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_brand_pub ON catalog_brand(is_published);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_cert_pub ON catalog_certificate(is_published);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_ondemand_disp ON catalog_ondemand_product(display_order);")

        # Column Migration Guard for new selling features
        columns = [row[1] for row in conn.execute("PRAGMA table_info(catalog_product);").fetchall()]
        if "subtype" not in columns:
            conn.execute("ALTER TABLE catalog_product ADD COLUMN subtype VARCHAR(100) DEFAULT '';")
        if "original_price" not in columns:
            conn.execute("ALTER TABLE catalog_product ADD COLUMN original_price DECIMAL(10, 2) NULL;")
        if "stock_status" not in columns:
            conn.execute("ALTER TABLE catalog_product ADD COLUMN stock_status VARCHAR(30) DEFAULT 'in_stock';")
        if "badge" not in columns:
            conn.execute("ALTER TABLE catalog_product ADD COLUMN badge VARCHAR(40) DEFAULT '';")
        if "warranty" not in columns:
            conn.execute("ALTER TABLE catalog_product ADD COLUMN warranty VARCHAR(80) DEFAULT '';")

        # Starter Brands Seed if Empty
        count = conn.execute("SELECT COUNT(*) FROM catalog_brand;").fetchone()[0]
        if count == 0:
            starter_brands = [
                ("Dell", "Laptops and business computing", "https://www.dell.com/", 1),
                ("HP", "Laptops, desktops and printing solutions", "https://www.hp.com/", 2),
                ("Lenovo", "Business laptops and PC hardware", "https://www.lenovo.com/", 3),
                ("ASUS", "Laptops, motherboards and accessories", "https://www.asus.com/", 4),
                ("Acer", "Desktops, laptops and monitors", "https://www.acer.com/", 5),
                ("CP Plus", "CCTV and security cameras", "https://www.cpplusworld.com/", 6),
                ("Hikvision", "Security and surveillance technology", "https://www.hikvision.com/", 7),
                ("Dahua", "Smart surveillance solutions", "https://www.dahuasecurity.com/", 8),
                ("D-Link", "Networking routers and enterprise switches", "https://www.dlink.com/", 9),
                ("TP-Link", "Wi-Fi networking devices", "https://www.tp-link.com/", 10),
                ("Logitech", "Peripherals and accessories", "https://www.logitech.com/", 11),
                ("Lapcare", "Laptop batteries, adapters and parts", "https://www.lapcare.com/", 12),
            ]
            conn.executemany(
                "INSERT OR IGNORE INTO catalog_brand (name, summary, website_url, display_order, is_published) VALUES (?, ?, ?, ?, 1);",
                starter_brands,
            )

        # Storefront Settings Table (Admin <-> Live Page Facility Integration)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS store_settings (
                key VARCHAR(80) PRIMARY KEY,
                value TEXT NOT NULL DEFAULT '',
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)

        default_settings = [
            ("store_status", "open"),
            ("store_hours", "Mon–Sun: 10 AM–8 PM (Fri: Closes 12 PM)"),
            ("announcement_text", "100% Genuine Warranty · 0% Bajaj Finserv EMI · 30-Min Express Upgrade Lab"),
            ("hero_badge", "AUTHORIZED PARTNER · SINCE 1999 · RAMNAGAR"),
            ("hero_title", "Technology, Simplified."),
            ("hero_subtitle", "Laptops, smart CCTV, audio & chip-level repairs backed by 25+ years of trusted local service."),
            ("bajaj_emi_enabled", "1"),
            ("onorder_enabled", "1"),
            ("services_enabled", "1"),
            ("whatsapp_primary", "9927079209"),
            ("whatsapp_secondary", "8218762210"),
            ("whatsapp_tertiary", "9837022521"),
        ]
        conn.executemany(
            "INSERT OR IGNORE INTO store_settings (key, value) VALUES (?, ?);",
            default_settings,
        )

        # Visitor & Activity Log Table (Admin Users & Activity Monitoring)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS site_activity (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                event_type VARCHAR(40) NOT NULL DEFAULT 'page_view',
                page VARCHAR(120) DEFAULT '/',
                detail VARCHAR(240) DEFAULT '',
                client_id VARCHAR(64) DEFAULT '',
                device_info VARCHAR(120) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_activity_created ON site_activity(created_at DESC);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_activity_client ON site_activity(client_id, created_at DESC);")

        # Repair & Service Ticket Tracker Table
        conn.execute("""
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
                completed_stages TEXT DEFAULT '[]',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)
        repair_cols = [row[1] for row in conn.execute("PRAGMA table_info(repair_ticket);").fetchall()]
        if "completed_stages" not in repair_cols:
            conn.execute("ALTER TABLE repair_ticket ADD COLUMN completed_stages TEXT DEFAULT '[]';")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_repair_code ON repair_ticket(ticket_code);")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_repair_phone ON repair_ticket(phone);")

        # Admin Audit Log Table
        conn.execute("""
            CREATE TABLE IF NOT EXISTS admin_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                actor_email VARCHAR(254) NOT NULL,
                action VARCHAR(60) NOT NULL,
                entity_type VARCHAR(40) NOT NULL,
                entity_id VARCHAR(40) DEFAULT '',
                summary VARCHAR(300) DEFAULT '',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        """)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_audit_created ON admin_audit_log(created_at DESC);")


def cleanup_old_activity(retention_days: int = 60) -> int:
    """Purges site_activity rows older than retention_days to prevent unbounded DB growth."""
    if retention_days <= 0:
        return 0
    with get_db() as conn:
        cur = conn.execute(
            "DELETE FROM site_activity WHERE created_at < datetime('now', ?)",
            (f"-{int(retention_days)} days",),
        )
        return cur.rowcount


def record_audit_log(
    actor_email: str,
    action: str,
    entity_type: str,
    entity_id: str = "",
    summary: str = "",
) -> None:
    """Records an admin mutation in admin_audit_log."""
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO admin_audit_log (actor_email, action, entity_type, entity_id, summary)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                (actor_email or "admin")[:254],
                action[:60],
                entity_type[:40],
                str(entity_id)[:40],
                (summary or "")[:300],
            ),
        )
