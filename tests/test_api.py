import base64
import json
import os
import tempfile
import unittest
from pathlib import Path

# Configure isolated test environment BEFORE importing backend modules
_TMP_DIR = tempfile.TemporaryDirectory()
_TEST_DB = Path(_TMP_DIR.name) / "test_db.sqlite3"
os.environ["ADMIN_MASTER_KEY"] = "test-master-secret-key"
os.environ["API_RATE_LIMIT"] = "200"
os.environ["WRITE_RATE_LIMIT"] = "50"

import backend.config as config  # noqa: E402
import backend.database as database  # noqa: E402

config.DB_PATH = _TEST_DB
database.DB_PATH = _TEST_DB
config.UPLOADS_DIR = Path(_TMP_DIR.name) / "uploads"
config.UPLOADS_DIR.mkdir(parents=True, exist_ok=True)

from fastapi.testclient import TestClient  # noqa: E402
from backend.app import app  # noqa: E402
import backend.routers.admin as admin_router  # noqa: E402

admin_router.UPLOADS_DIR = config.UPLOADS_DIR
database.init_db()


def _make_forged_jwt(payload: dict) -> str:
    hdr = base64.urlsafe_b64encode(json.dumps({"alg": "none", "typ": "JWT"}).encode()).decode().rstrip("=")
    bdy = base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip("=")
    return f"{hdr}.{bdy}.fakesig"


class DeepComputersAPITests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.client = TestClient(app)
        cls.admin_headers = {"Authorization": "Bearer test-master-secret-key"}

    def test_01_forged_jwt_rejected(self):
        forged = _make_forged_jwt({
            "aud": config.FIREBASE_PROJECT_ID,
            "sub": "admin-test-attacker",
            "exp": 9999999999,
            "email": "attacker@example.com",
        })
        res = self.client.get("/api/admin/me", headers={"Authorization": f"Bearer {forged}"})
        self.assertEqual(res.status_code, 401)

    def test_02_missing_auth_rejected(self):
        res = self.client.get("/api/admin/me")
        self.assertEqual(res.status_code, 401)

    def test_03_master_key_auth_succeeds(self):
        res = self.client.get("/api/admin/me", headers=self.admin_headers)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["user"]["role"], "admin")

    def test_04_upload_validation(self):
        # Reject SVG (stored XSS risk)
        svg_res = self.client.post(
            "/api/upload",
            headers=self.admin_headers,
            files={"file": ("evil.svg", b"<svg onload=alert(1)></svg>", "image/svg+xml")},
        )
        self.assertEqual(svg_res.status_code, 400)

        # Reject spoofed PNG (wrong magic bytes)
        spoof_res = self.client.post(
            "/api/upload",
            headers=self.admin_headers,
            files={"file": ("fake.png", b"NOT_A_PNG_FILE", "image/png")},
        )
        self.assertEqual(spoof_res.status_code, 400)

        # Accept real PNG header
        real_png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
        ok_res = self.client.post(
            "/api/upload",
            headers=self.admin_headers,
            files={"file": ("valid.png", real_png, "image/png")},
        )
        self.assertEqual(ok_res.status_code, 200)
        self.assertTrue(ok_res.json()["success"])

    def test_05_product_crud_and_og_share_page(self):
        create_res = self.client.post(
            "/api/products",
            headers=self.admin_headers,
            json={
                "name": "Dell Latitude 5420",
                "category": "laptops",
                "price": 42000,
                "original_price": 50000,
                "description": "Core i5 11th Gen, 16GB RAM, 512GB NVMe SSD",
                "warranty": "1 Year Store Warranty",
            },
        )
        self.assertEqual(create_res.status_code, 200)
        pid = create_res.json()["id"]

        list_res = self.client.get("/api/products")
        self.assertEqual(list_res.status_code, 200)
        self.assertTrue(any(p["id"] == pid for p in list_res.json()["products"]))

        og_res = self.client.get(f"/product/{pid}")
        self.assertEqual(og_res.status_code, 200)
        self.assertIn("og:title", og_res.text)
        self.assertIn("Dell Latitude 5420", og_res.text)

    def test_06_emi_and_quote_pdf(self):
        emi_res = self.client.get("/api/emi/calculate?price=36000&months=6")
        self.assertEqual(emi_res.status_code, 200)
        self.assertEqual(emi_res.json()["monthly_emi"], 6000.0)

        pdf_res = self.client.post(
            "/api/quote/pdf",
            json={
                "customer_name": "Test Buyer",
                "items": [{"name": "Dell Latitude 5420", "brand": "Dell", "price": 42000, "qty": 1}],
            },
        )
        self.assertEqual(pdf_res.status_code, 200)
        self.assertEqual(pdf_res.headers["content-type"], "application/pdf")
        self.assertTrue(pdf_res.content.startswith(b"%PDF-"))

    def test_07_repair_ticket_lifecycle_and_lookup(self):
        create_res = self.client.post(
            "/api/admin/repairs",
            headers=self.admin_headers,
            json={
                "customer_name": "Amit Verma",
                "phone": "9876543210",
                "device_type": "Laptop",
                "device_model": "HP Pavilion",
                "issue_description": "SSD upgrade & thermal paste",
                "estimated_cost": 2800,
            },
        )
        self.assertEqual(create_res.status_code, 200)
        code = create_res.json()["ticket_code"]
        tid = create_res.json()["id"]

        patch_res = self.client.patch(
            f"/api/admin/repairs/{tid}",
            headers=self.admin_headers,
            json={"status": "Ready for Pickup", "diagnosis_notes": "NVMe installed & tested"},
        )
        self.assertEqual(patch_res.status_code, 200)
        self.assertIn("wa.me/919876543210", patch_res.json()["ticket"]["whatsapp_url"])

        # Wrong phone should be 403
        bad_lookup = self.client.get(f"/api/repairs/lookup?ticket_code={code}&phone=0000")
        self.assertEqual(bad_lookup.status_code, 403)

        # Matching last 4 digits succeeds
        ok_lookup = self.client.get(f"/api/repairs/lookup?ticket_code={code}&phone=3210")
        self.assertEqual(ok_lookup.status_code, 200)
        self.assertEqual(ok_lookup.json()["ticket"]["status"], "Ready for Pickup")
        self.assertEqual(
            ok_lookup.json()["ticket"]["completed_stages"],
            ["Received", "Ready for Pickup"],
        )

        # Updating with explicit completed_stages keeps only selected stages
        boxes_res = self.client.patch(
            f"/api/admin/repairs/{tid}",
            headers=self.admin_headers,
            json={"completed_stages": ["Received", "In Repair", "Delivered"]},
        )
        self.assertEqual(boxes_res.status_code, 200)
        self.assertEqual(boxes_res.json()["ticket"]["status"], "Delivered")
        self.assertEqual(
            boxes_res.json()["ticket"]["completed_stages"],
            ["Received", "In Repair", "Delivered"],
        )

    def test_08_csv_export_import_and_audit_log(self):
        csv_body = "name,category,brand,price,stock_status\nKingston 16GB DDR4,ram,Kingston,2400,in_stock\n"
        imp_res = self.client.post(
            "/api/admin/products/import-csv",
            headers=self.admin_headers,
            files={"file": ("items.csv", csv_body.encode("utf-8"), "text/csv")},
        )
        self.assertEqual(imp_res.status_code, 200)
        self.assertEqual(imp_res.json()["created"], 1)

        exp_res = self.client.get("/api/admin/products/export-csv", headers=self.admin_headers)
        self.assertEqual(exp_res.status_code, 200)
        self.assertIn("Kingston 16GB DDR4", exp_res.text)

        audit_res = self.client.get("/api/admin/audit-log", headers=self.admin_headers)
        self.assertEqual(audit_res.status_code, 200)
        self.assertGreater(len(audit_res.json()["logs"]), 0)

    def test_09_pwa_and_pages(self):
        for path in ["/", "/catalog", "/services", "/sw.js", "/manifest.json"]:
            res = self.client.get(path)
            self.assertEqual(res.status_code, 200, msg=f"Failed route {path}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
