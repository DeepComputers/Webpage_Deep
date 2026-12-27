import base64
import http.client
import json
import os
import unittest
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Optional


def _load_admin_key() -> str:
    env_key = os.environ.get("ADMIN_MASTER_KEY", "").strip()
    if env_key:
        return env_key

    candidates = [
        Path(__file__).resolve().parent.parent / ".dev.vars",
        Path.cwd() / ".dev.vars",
    ]
    for dev_vars in candidates:
        if dev_vars.is_file():
            for raw_line in dev_vars.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() == "ADMIN_MASTER_KEY":
                    val = v.strip()
                    if (val.startswith('"') and val.endswith('"')) or (
                        val.startswith("'") and val.endswith("'")
                    ):
                        val = val[1:-1]
                    if val:
                        return val
    return ""


BASE_URL = os.environ.get("WORKER_BASE_URL", "http://127.0.0.1:8787").strip().rstrip("/")
ADMIN_MASTER_KEY = _load_admin_key()
READ_ONLY_MODE = os.environ.get("WORKER_READ_ONLY", "").strip().lower() in ("1", "true", "yes")


def _make_forged_jwt(payload: dict[str, Any]) -> str:
    hdr = (
        base64.urlsafe_b64encode(json.dumps({"alg": "none", "typ": "JWT"}).encode("utf-8"))
        .decode("ascii")
        .rstrip("=")
    )
    bdy = (
        base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8"))
        .decode("ascii")
        .rstrip("=")
    )
    return f"{hdr}.{bdy}.fakesig"


def _encode_multipart_file(
    field_name: str, filename: str, content: bytes, content_type: str
) -> tuple[bytes, str]:
    boundary = f"----DeepComputersBoundary{uuid.uuid4().hex}"
    parts = [
        f"--{boundary}\r\n".encode("utf-8"),
        (
            f'Content-Disposition: form-data; name="{field_name}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8"),
        content,
        f"\r\n--{boundary}--\r\n".encode("utf-8"),
    ]
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class HttpResult:
    def __init__(self, status: int, headers: dict[str, str], body: bytes) -> None:
        self.status = status
        self.headers = headers
        self.body = body

    def header(self, name: str, default: Optional[str] = None) -> Optional[str]:
        return self.headers.get(name.lower(), default)

    @property
    def text(self) -> str:
        return self.body.decode("utf-8", errors="replace")

    def json(self) -> Any:
        return json.loads(self.body.decode("utf-8"))


class WorkerParityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        parsed = urllib.parse.urlsplit(BASE_URL)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError(f"Invalid WORKER_BASE_URL: {BASE_URL!r}")
        cls.parsed_base = parsed
        cls.base_origin = f"{parsed.scheme}://{parsed.netloc}"
        cls.base_path = parsed.path.rstrip("/")
        cls.admin_headers = (
            {"Authorization": f"Bearer {ADMIN_MASTER_KEY}"} if ADMIN_MASTER_KEY else {}
        )

    def request(
        self,
        method: str,
        path: str,
        headers: Optional[dict[str, str]] = None,
        json_body: Any = None,
        raw_body: Optional[bytes] = None,
        timeout: int = 20,
    ) -> HttpResult:
        req_headers = dict(headers or {})
        body_bytes = raw_body
        if json_body is not None:
            body_bytes = json.dumps(json_body).encode("utf-8")
            req_headers.setdefault("Content-Type", "application/json")

        target_path = f"{self.base_path}{path}" if path.startswith("/") else f"{self.base_path}/{path}"
        if self.parsed_base.scheme == "https":
            conn: http.client.HTTPConnection = http.client.HTTPSConnection(
                self.parsed_base.hostname,
                self.parsed_base.port or 443,
                timeout=timeout,
            )
        else:
            conn = http.client.HTTPConnection(
                self.parsed_base.hostname,
                self.parsed_base.port or 80,
                timeout=timeout,
            )
        try:
            conn.request(method, target_path, body=body_bytes, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return HttpResult(resp.status, hdrs, data)
        finally:
            conn.close()

    def assertSecurityHeaders(self, res: HttpResult, context: str = "") -> None:
        self.assertEqual(
            res.header("x-content-type-options"),
            "nosniff",
            msg=f"Missing/wrong X-Content-Type-Options {context}",
        )
        self.assertEqual(
            res.header("x-frame-options"),
            "SAMEORIGIN",
            msg=f"Missing/wrong X-Frame-Options {context}",
        )

    # 1. HTML Page Routes & Aliases (GET & HEAD)
    def test_01_html_pages_and_aliases(self) -> None:
        routes = [
            "/",
            "/index",
            "/home",
            "/index.html",
            "/catalog",
            "/catalog/",
            "/catalog.html",
            "/products",
            "/onorder",
            "/onorder/",
            "/onorder.html",
            "/on-demand",
            "/ondemand",
            "/services",
            "/services/",
            "/services.html",
            "/repairs",
            "/admin",
            "/admin/",
            "/admin.html",
        ]
        for path in routes:
            with self.subTest(method="GET", path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 200, msg=f"GET {path} returned {res.status}")
                ct = (res.header("content-type") or "").lower()
                self.assertIn("text/html", ct, msg=f"GET {path} content-type={ct!r}")
                self.assertSecurityHeaders(res, f"GET {path}")
                self.assertIn("<html", res.text.lower(), msg=f"GET {path} missing HTML body")

            with self.subTest(method="HEAD", path=path):
                res = self.request("HEAD", path)
                self.assertEqual(res.status, 200, msg=f"HEAD {path} returned {res.status}")
                ct = (res.header("content-type") or "").lower()
                self.assertIn("text/html", ct, msg=f"HEAD {path} content-type={ct!r}")
                self.assertSecurityHeaders(res, f"HEAD {path}")
                self.assertEqual(res.body, b"", msg=f"HEAD {path} must return empty body")

    # 2. Root PWA & Static Assets
    def test_02_pwa_and_static_assets(self) -> None:
        cases = [
            ("/manifest.json", "json", None),
            ("/sw.js", "javascript", "no-cache"),
            ("/logo.ico", None, None),
            ("/assets/styles.css", "text/css", None),
            ("/assets/site.js", "javascript", None),
        ]
        for path, expected_ct, expected_cc in cases:
            with self.subTest(method="GET", path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 200, msg=f"GET {path} returned {res.status}")
                self.assertSecurityHeaders(res, f"GET {path}")
                self.assertGreater(len(res.body), 0, msg=f"GET {path} returned empty body")
                if expected_ct:
                    ct = (res.header("content-type") or "").lower()
                    self.assertIn(expected_ct, ct, msg=f"GET {path} content-type={ct!r}")
                if expected_cc:
                    cc = (res.header("cache-control") or "").lower()
                    self.assertIn(expected_cc, cc, msg=f"GET {path} cache-control={cc!r}")
                if path == "/manifest.json":
                    data = res.json()
                    self.assertIsInstance(data, dict)

            with self.subTest(method="HEAD", path=path):
                res = self.request("HEAD", path)
                self.assertEqual(res.status, 200, msg=f"HEAD {path} returned {res.status}")
                self.assertEqual(res.body, b"", msg=f"HEAD {path} must return empty body")

    # 3. Upload Serving (Static Assets / R2) Across All 3 Directory Tiers + Traversal Rejection
    def test_03_r2_uploads_three_tiers_and_traversal(self) -> None:
        """Verify GET & HEAD on all 3 upload tiers (Static Assets / R2) and traversal rejection."""
        upload_paths = [
            ("/assets/uploads/1792648221_97ae3874.webp", "image/"),
            ("/assets/uploads/onorder/acer_aspire.jpg", "image/"),
            ("/assets/uploads/products/hp_15_silver.png", "image/"),
        ]
        for path, ct_prefix in upload_paths:
            with self.subTest(method="GET", path=path):
                res = self.request("GET", path)
                self.assertEqual(res.status, 200, msg=f"GET {path} returned {res.status}")
                ct = (res.header("content-type") or "").lower()
                self.assertTrue(
                    ct.startswith(ct_prefix),
                    msg=f"GET {path} expected {ct_prefix}* content-type, got {ct!r}",
                )
                self.assertGreater(len(res.body), 100, msg=f"GET {path} body too small")

            with self.subTest(method="HEAD", path=path):
                res = self.request("HEAD", path)
                self.assertEqual(res.status, 200, msg=f"HEAD {path} returned {res.status}")
                ct = (res.header("content-type") or "").lower()
                self.assertTrue(
                    ct.startswith(ct_prefix),
                    msg=f"HEAD {path} expected {ct_prefix}* content-type, got {ct!r}",
                )
                self.assertEqual(res.body, b"", msg=f"HEAD {path} must return empty body")

        traversal_cases: list[tuple[str, tuple[int, ...]]] = [
            ("/assets/uploads/../package.json", (400, 404)),
            ("/assets/uploads/..%2fpackage.json", (400, 404)),
            ("/assets/uploads/..%2f..%2fsrc%2findex.ts", (400, 404)),
        ]
        for path, allowed_statuses in traversal_cases:
            with self.subTest(traversal=path):
                res = self.request("GET", path)
                self.assertIn(
                    res.status,
                    allowed_statuses,
                    msg=f"Path traversal {path} expected {allowed_statuses}, got {res.status}",
                )

    # 4. Public Read APIs & Seed Data Parity
    def test_04_public_read_apis_and_seed_parity(self) -> None:
        health = self.request("GET", "/api/health")
        self.assertEqual(health.status, 200)
        self.assertEqual(health.json().get("status"), "ok")

        brands_res = self.request("GET", "/api/brands")
        self.assertEqual(brands_res.status, 200)
        brands = brands_res.json().get("brands", [])
        self.assertGreaterEqual(len(brands), 39)

        certs_res = self.request("GET", "/api/certificates")
        self.assertEqual(certs_res.status, 200)
        certs = certs_res.json().get("certificates", [])
        self.assertGreaterEqual(len(certs), 2)

        prods_res = self.request("GET", "/api/products")
        self.assertEqual(prods_res.status, 200)
        prods_json = prods_res.json()
        products = prods_json.get("products", [])
        self.assertGreaterEqual(len(products), 140)
        self.assertIn("categories", prods_json)

        # Category filter
        sample_cat = next((p["category"] for p in products if p.get("category")), "laptops")
        cat_res = self.request(
            "GET", f"/api/products?category={urllib.parse.quote(str(sample_cat))}"
        )
        self.assertEqual(cat_res.status, 200)
        cat_items = cat_res.json().get("products", [])
        self.assertGreater(len(cat_items), 0)
        self.assertLessEqual(len(cat_items), len(products))

        # Subtype filter (pick an existing non-empty subtype if seeded)
        sample_sub = next((p.get("subtype") for p in products if p.get("subtype")), "")
        if sample_sub:
            sub_res = self.request(
                "GET", f"/api/products?subtype={urllib.parse.quote(str(sample_sub))}"
            )
            self.assertEqual(sub_res.status, 200)
            sub_items = sub_res.json().get("products", [])
            self.assertGreater(len(sub_items), 0)
            for item in sub_items:
                self.assertIn(sample_sub.lower(), (item.get("subtype") or "").lower())

        # Search filter
        search_res = self.request("GET", "/api/products?search=dell")
        self.assertEqual(search_res.status, 200)
        search_items = search_res.json().get("products", [])
        self.assertGreater(len(search_items), 0)
        for item in search_items:
            haystack = " ".join(
                [
                    str(item.get("name", "")),
                    str(item.get("description", "")),
                    str(item.get("brand", "")),
                    str(item.get("category", "")),
                    str(item.get("subtype", "")),
                ]
            ).lower()
            self.assertIn("dell", haystack)

        # On-order products & filters
        onorder_res = self.request("GET", "/api/onorder/products")
        self.assertEqual(onorder_res.status, 200)
        onorder_json = onorder_res.json()
        onorder_items = onorder_json.get("products", [])
        self.assertGreaterEqual(len(onorder_items), 47)

        sample_oo_brand = onorder_json.get("brands", ["Acer"])[0]
        oo_brand_res = self.request(
            "GET", f"/api/onorder/products?brand={urllib.parse.quote(sample_oo_brand)}"
        )
        self.assertEqual(oo_brand_res.status, 200)
        oo_brand_items = oo_brand_res.json().get("products", [])
        self.assertGreater(len(oo_brand_items), 0)
        for item in oo_brand_items:
            self.assertEqual(item.get("brand", "").lower(), sample_oo_brand.lower())

        sample_oo_cat = onorder_json.get("categories", ["Laptops"])[0]
        oo_cat_res = self.request(
            "GET", f"/api/onorder/products?category={urllib.parse.quote(sample_oo_cat)}"
        )
        self.assertEqual(oo_cat_res.status, 200)
        self.assertGreater(len(oo_cat_res.json().get("products", [])), 0)

        oo_search_res = self.request("GET", "/api/onorder/products?search=acer")
        self.assertEqual(oo_search_res.status, 200)
        self.assertGreater(len(oo_search_res.json().get("products", [])), 0)

        # Stats & Settings
        stats_res = self.request("GET", "/api/stats")
        self.assertEqual(stats_res.status, 200)
        stats = stats_res.json()
        for key in (
            "total_products",
            "in_stock",
            "bestsellers",
            "deals",
            "inquiries",
            "onorder_products",
        ):
            self.assertIn(key, stats)
        self.assertGreaterEqual(stats["total_products"], 140)
        self.assertGreaterEqual(stats["onorder_products"], 47)

        settings_res = self.request("GET", "/api/settings")
        self.assertEqual(settings_res.status, 200)
        settings = settings_res.json().get("settings", {})
        self.assertGreaterEqual(len(settings), 12)

        # EMI calculation
        emi_res = self.request("GET", "/api/emi/calculate?price=36000&months=6")
        self.assertEqual(emi_res.status, 200)
        emi_data = emi_res.json()
        self.assertEqual(emi_data.get("monthly_emi"), 6000.0)
        self.assertEqual(emi_data.get("interest_rate"), 0)

        bad_emi = self.request("GET", "/api/emi/calculate?price=1000&down_payment=1000&months=6")
        self.assertIn(bad_emi.status, (400, 422))

    # 5. Quote PDF (including Rupee/Unicode sanitization & validation)
    def test_05_quote_pdf_unicode_and_validation(self) -> None:
        pdf_res = self.request(
            "POST",
            "/api/quote/pdf",
            json_body={
                "customer_name": "Test Buyer ₹",
                "phone": "9876543210",
                "notes": "Includes ₹500 carry bag • 100% genuine",
                "items": [
                    {
                        "name": "Dell Latitude ₹42,000 — Pro™",
                        "brand": "Dell",
                        "price": 42000,
                        "qty": 1,
                    }
                ],
            },
        )
        self.assertEqual(pdf_res.status, 200, msg=f"PDF failed: {pdf_res.text}")
        self.assertIn("application/pdf", (pdf_res.header("content-type") or "").lower())
        self.assertTrue(pdf_res.body.startswith(b"%PDF-"))

        bad_empty = self.request("POST", "/api/quote/pdf", json_body={"items": []})
        self.assertEqual(bad_empty.status, 422)

        bad_qty = self.request(
            "POST",
            "/api/quote/pdf",
            json_body={"items": [{"name": "Mouse", "price": 500, "qty": 0}]},
        )
        self.assertEqual(bad_qty.status, 422)

    # 6. Public On-Demand Order & Analytics Tracking
    @unittest.skipIf(READ_ONLY_MODE, "Skipped write test in WORKER_READ_ONLY mode")
    def test_06_public_onorder_and_track(self) -> None:
        stats_before = self.request("GET", "/api/stats")
        self.assertEqual(stats_before.status, 200)
        inquiries_before = stats_before.json()["inquiries"]

        order_id: Optional[int] = None
        try:
            create_res = self.request(
                "POST",
                "/api/onorder",
                json_body={
                    "customer_name": "[TEST] Parity Customer",
                    "phone": "9876543210",
                    "product_title": "[TEST] Custom Workstation",
                    "brand": "Dell",
                    "category": "Laptops",
                    "notes": "Parity test inquiry",
                },
            )
            self.assertEqual(create_res.status, 200, msg=create_res.text)
            data = create_res.json()
            self.assertTrue(data.get("success"))
            order_id = data.get("order_id")
            self.assertIsNotNone(order_id)
            for wa_key in ("whatsapp_url", "whatsapp_url_alt", "whatsapp_url_3"):
                self.assertIn("wa.me/", data.get(wa_key, ""))

            stats_after = self.request("GET", "/api/stats")
            self.assertEqual(stats_after.status, 200)
            self.assertGreaterEqual(stats_after.json()["inquiries"], inquiries_before + 1)
        finally:
            if order_id is not None and ADMIN_MASTER_KEY:
                self.request(
                    "DELETE",
                    f"/api/admin/onorder/{order_id}",
                    headers=self.admin_headers,
                )

        track_res = self.request(
            "POST",
            "/api/track",
            json_body={
                "event_type": "page_view",
                "page": "/catalog",
                "detail": "[TEST] parity-check",
                "session_id": "test-parity-session",
            },
        )
        self.assertEqual(track_res.status, 200)
        self.assertEqual(track_res.json().get("ok"), True)

    # 7. CORS & /api/* 404 Parity
    def test_07_cors_and_api_404_parity(self) -> None:
        not_found = self.request("GET", "/api/nonexistent")
        self.assertEqual(not_found.status, 404, msg=f"Expected 404, got {not_found.status}: {not_found.text}")
        self.assertEqual(not_found.json().get("detail"), "API endpoint not found")

        allowed_res = self.request(
            "GET",
            "/api/health",
            headers={"Origin": self.base_origin},
        )
        self.assertEqual(allowed_res.status, 200)
        self.assertEqual(allowed_res.header("access-control-allow-origin"), self.base_origin)

        evil_origin = "https://evil.example.com"
        disallowed_res = self.request(
            "GET",
            "/api/health",
            headers={"Origin": evil_origin},
        )
        self.assertEqual(disallowed_res.status, 200)
        acao = disallowed_res.header("access-control-allow-origin")
        self.assertNotEqual(acao, evil_origin)
        self.assertTrue(
            acao is None or acao == "",
            msg=f"Disallowed origin should not receive ACAO header, got {acao!r}",
        )

    # 8. Auth & Upload Validation (Requires ADMIN_MASTER_KEY)
    @unittest.skipUnless(ADMIN_MASTER_KEY, "ADMIN_MASTER_KEY not configured")
    def test_08_auth_and_upload_validation(self) -> None:
        missing_auth = self.request("GET", "/api/admin/me")
        self.assertEqual(missing_auth.status, 401)

        forged = _make_forged_jwt(
            {
                "aud": "deep-computers-2429a",
                "sub": "admin-test-attacker",
                "exp": 9999999999,
                "email": "attacker@example.com",
            }
        )
        forged_res = self.request(
            "GET", "/api/admin/me", headers={"Authorization": f"Bearer {forged}"}
        )
        self.assertEqual(forged_res.status, 401)

        me_res = self.request("GET", "/api/admin/me", headers=self.admin_headers)
        self.assertEqual(me_res.status, 200)
        self.assertEqual(me_res.json().get("user", {}).get("role"), "admin")

        if READ_ONLY_MODE:
            return

        # Test minimal valid PNG upload: 503 when R2 is disabled, or 200 + R2 round-trip when enabled
        minimal_png = (
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
            b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xcf"
            b"\xc0\x00\x00\x03\x01\x01\x00\xc9\xfe\x92\xef\x00\x00\x00\x00IEND\xaeB`\x82"
        )
        ok_body, ok_ct = _encode_multipart_file("file", "valid.png", minimal_png, "image/png")
        ok_res = self.request(
            "POST",
            "/api/upload",
            headers={**self.admin_headers, "Content-Type": ok_ct},
            raw_body=ok_body,
        )
        if ok_res.status == 503:
            detail = str(ok_res.json().get("detail", ""))
            self.assertTrue(detail, msg="503 /api/upload response missing 'detail'")
            self.assertTrue(
                any(tok in detail.lower() for tok in ("r2", "upload", "not configured", "disabled")),
                msg=f"Unexpected 503 /api/upload detail: {detail!r}",
            )
            return

        self.assertEqual(ok_res.status, 200, msg=ok_res.text)
        ok_json = ok_res.json()
        self.assertTrue(ok_json.get("success"))
        upload_url = ok_json.get("url", "")
        self.assertTrue(upload_url.startswith("/assets/uploads/"))

        fetched = self.request("GET", upload_url)
        self.assertEqual(fetched.status, 200)
        self.assertEqual(fetched.body, minimal_png)

        # Reject SVG
        svg_body, svg_ct = _encode_multipart_file(
            "file", "evil.svg", b"<svg onload=alert(1)></svg>", "image/svg+xml"
        )
        svg_res = self.request(
            "POST",
            "/api/upload",
            headers={**self.admin_headers, "Content-Type": svg_ct},
            raw_body=svg_body,
        )
        self.assertEqual(svg_res.status, 400)

        # Reject spoofed PNG
        spoof_body, spoof_ct = _encode_multipart_file(
            "file", "fake.png", b"NOT_A_PNG_FILE", "image/png"
        )
        spoof_res = self.request(
            "POST",
            "/api/upload",
            headers={**self.admin_headers, "Content-Type": spoof_ct},
            raw_body=spoof_body,
        )
        self.assertEqual(spoof_res.status, 400)

        # Reject non-multipart
        non_mp_res = self.request(
            "POST",
            "/api/upload",
            headers=self.admin_headers,
            json_body={"file": "not-multipart"},
        )
        self.assertEqual(non_mp_res.status, 400)

    # 9. Admin Product/Brand CRUD, D1 FK Parity & Share Page (Requires ADMIN_MASTER_KEY)
    @unittest.skipIf(READ_ONLY_MODE, "Skipped write test in WORKER_READ_ONLY mode")
    @unittest.skipUnless(ADMIN_MASTER_KEY, "ADMIN_MASTER_KEY not configured")
    def test_09_product_brand_fk_crud_and_og_share(self) -> None:
        suffix = uuid.uuid4().hex[:6]
        brand_id: Optional[int] = None
        product_id: Optional[int] = None
        brand_deleted = False

        try:
            brand_res = self.request(
                "POST",
                "/api/brands",
                headers=self.admin_headers,
                json_body={"name": f"[TEST] Brand {suffix}", "summary": "Parity test brand"},
            )
            self.assertEqual(brand_res.status, 200, msg=brand_res.text)
            brand_id = brand_res.json()["id"]

            prod_name = f"[TEST] Dell Latitude 5420 {suffix}"
            prod_res = self.request(
                "POST",
                "/api/products",
                headers=self.admin_headers,
                json_body={
                    "name": prod_name,
                    "category": "laptops",
                    "brand_id": brand_id,
                    "price": 42000,
                    "original_price": 50000,
                    "description": "Core i5 11th Gen, 16GB RAM, 512GB NVMe SSD",
                    "warranty": "1 Year Store Warranty",
                },
            )
            self.assertEqual(prod_res.status, 200, msg=prod_res.text)
            product_id = prod_res.json()["id"]

            list_res = self.request("GET", "/api/products")
            self.assertEqual(list_res.status, 200)
            self.assertTrue(
                any(p["id"] == product_id for p in list_res.json().get("products", []))
            )

            og_get = self.request("GET", f"/product/{product_id}")
            self.assertEqual(og_get.status, 200)
            self.assertIn("text/html", (og_get.header("content-type") or "").lower())
            self.assertIn("og:title", og_get.text)
            self.assertIn(prod_name, og_get.text)

            og_head = self.request("HEAD", f"/product/{product_id}")
            self.assertEqual(og_head.status, 200)
            self.assertEqual(og_head.body, b"")

            # Deleting referenced brand must nullify product.brand_id without D1 FK 500
            del_brand = self.request(
                "DELETE", f"/api/brands/{brand_id}", headers=self.admin_headers
            )
            self.assertEqual(del_brand.status, 200, msg=del_brand.text)
            brand_deleted = True

            after_del = self.request("GET", "/api/products")
            matched = [p for p in after_del.json().get("products", []) if p["id"] == product_id]
            self.assertEqual(len(matched), 1)
            self.assertIsNone(matched[0].get("brand_id"))

            # Invalid brand_id on POST /api/products should return 400/422, never 500
            bad_fk = self.request(
                "POST",
                "/api/products",
                headers=self.admin_headers,
                json_body={
                    "name": f"[TEST] Bad FK {suffix}",
                    "category": "laptops",
                    "brand_id": 999999999,
                    "price": 10000,
                },
            )
            self.assertIn(bad_fk.status, (400, 422), msg=bad_fk.text)
        finally:
            if product_id is not None:
                self.request("DELETE", f"/api/products/{product_id}", headers=self.admin_headers)
            if brand_id is not None and not brand_deleted:
                self.request("DELETE", f"/api/brands/{brand_id}", headers=self.admin_headers)

    # 10. Repair Ticket Lifecycle & Lookup (Requires ADMIN_MASTER_KEY)
    @unittest.skipIf(READ_ONLY_MODE, "Skipped write test in WORKER_READ_ONLY mode")
    @unittest.skipUnless(ADMIN_MASTER_KEY, "ADMIN_MASTER_KEY not configured")
    def test_10_repair_ticket_lifecycle_and_lookup(self) -> None:
        tid: Optional[int] = None
        try:
            create_res = self.request(
                "POST",
                "/api/admin/repairs",
                headers=self.admin_headers,
                json_body={
                    "customer_name": "[TEST] Amit Verma",
                    "phone": "9876543210",
                    "device_type": "Laptop",
                    "device_model": "HP Pavilion",
                    "issue_description": "SSD upgrade & thermal paste",
                    "estimated_cost": 2800,
                },
            )
            self.assertEqual(create_res.status, 200, msg=create_res.text)
            tid = create_res.json()["id"]
            code = create_res.json()["ticket_code"]

            patch_res = self.request(
                "PATCH",
                f"/api/admin/repairs/{tid}",
                headers=self.admin_headers,
                json_body={
                    "status": "Ready for Pickup",
                    "diagnosis_notes": "NVMe installed & tested",
                },
            )
            self.assertEqual(patch_res.status, 200, msg=patch_res.text)
            self.assertIn(
                "wa.me/919876543210",
                patch_res.json().get("ticket", {}).get("whatsapp_url", ""),
            )

            bad_lookup = self.request(
                "GET", f"/api/repairs/lookup?ticket_code={urllib.parse.quote(code)}&phone=0000"
            )
            self.assertEqual(bad_lookup.status, 403)

            ok_lookup = self.request(
                "GET", f"/api/repairs/lookup?ticket_code={urllib.parse.quote(code)}&phone=3210"
            )
            self.assertEqual(ok_lookup.status, 200, msg=ok_lookup.text)
            self.assertEqual(ok_lookup.json()["ticket"]["status"], "Ready for Pickup")
        finally:
            if tid is not None:
                self.request("DELETE", f"/api/admin/repairs/{tid}", headers=self.admin_headers)

    # 11. CSV Import/Export & Audit Log (Requires ADMIN_MASTER_KEY)
    @unittest.skipIf(READ_ONLY_MODE, "Skipped write test in WORKER_READ_ONLY mode")
    @unittest.skipUnless(ADMIN_MASTER_KEY, "ADMIN_MASTER_KEY not configured")
    def test_11_csv_import_export_and_audit_log(self) -> None:
        suffix = uuid.uuid4().hex[:6]
        prod_name = f"[TEST] Kingston 16GB DDR4 {suffix}"
        brand_name = f"[TEST] CSVBrand {suffix}"
        created_prod_ids: list[int] = []
        created_brand_ids: list[int] = []

        try:
            csv_body = (
                "name,category,brand,price,stock_status\n"
                f"{prod_name},ram,{brand_name},2400,in_stock\n"
            ).encode("utf-8")
            mp_body, mp_ct = _encode_multipart_file("file", "items.csv", csv_body, "text/csv")
            imp_res = self.request(
                "POST",
                "/api/admin/products/import-csv",
                headers={**self.admin_headers, "Content-Type": mp_ct},
                raw_body=mp_body,
            )
            self.assertEqual(imp_res.status, 200, msg=imp_res.text)
            self.assertEqual(imp_res.json().get("created"), 1)

            exp_res = self.request(
                "GET", "/api/admin/products/export-csv", headers=self.admin_headers
            )
            self.assertEqual(exp_res.status, 200)
            self.assertIn("id,name,category,brand,", exp_res.text)
            self.assertIn(prod_name, exp_res.text)

            prods = self.request("GET", "/api/admin/products", headers=self.admin_headers)
            if prods.status == 200:
                created_prod_ids = [
                    p["id"] for p in prods.json().get("products", []) if p.get("name") == prod_name
                ]
            brands = self.request("GET", "/api/admin/brands", headers=self.admin_headers)
            if brands.status == 200:
                created_brand_ids = [
                    b["id"] for b in brands.json().get("brands", []) if b.get("name") == brand_name
                ]

            audit_res = self.request("GET", "/api/admin/audit-log", headers=self.admin_headers)
            self.assertEqual(audit_res.status, 200)
            logs = audit_res.json().get("logs", [])
            self.assertGreater(len(logs), 0)
            actions = {entry.get("action") for entry in logs}
            self.assertIn("import_csv", actions)
        finally:
            for pid in created_prod_ids:
                self.request("DELETE", f"/api/products/{pid}", headers=self.admin_headers)
            for bid in created_brand_ids:
                self.request("DELETE", f"/api/brands/{bid}", headers=self.admin_headers)


if __name__ == "__main__":
    unittest.main(verbosity=2)
