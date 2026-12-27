from typing import Any, Optional
from pydantic import BaseModel, Field


class ProductPayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=160)
    category: str = Field(..., max_length=40)
    brand_id: Optional[int] = None
    description: Optional[str] = ""
    image_url: Optional[str] = ""
    price: Optional[float] = None
    original_price: Optional[float] = None
    product_url: Optional[str] = ""
    display_order: Optional[int] = 0
    is_published: Optional[bool] = True
    subtype: Optional[str] = ""
    stock_status: Optional[str] = "in_stock"
    badge: Optional[str] = ""
    warranty: Optional[str] = ""


class CertificatePayload(BaseModel):
    title: str = Field(..., min_length=1, max_length=160)
    issuer: Optional[str] = ""
    description: Optional[str] = ""
    credential_id: Optional[str] = ""
    issued_on: Optional[str] = None
    expires_on: Optional[str] = None
    document_url: Optional[str] = ""
    display_order: Optional[int] = 0
    is_published: Optional[bool] = True


class BrandPayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    summary: Optional[str] = ""
    website_url: Optional[str] = ""
    logo_url: Optional[str] = ""
    display_order: Optional[int] = 0
    is_published: Optional[bool] = True


class OnDemandOrderPayload(BaseModel):
    customer_name: str = Field(..., min_length=2, max_length=120)
    phone: str = Field(..., min_length=10, max_length=20)
    product_title: str = Field(..., min_length=2, max_length=200)
    brand: Optional[str] = ""
    category: Optional[str] = ""
    notes: Optional[str] = ""


class OnDemandStatusPayload(BaseModel):
    status: str


class OnDemandProductPayload(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    brand: str = Field(..., min_length=1, max_length=60)
    category: str = Field(..., min_length=1, max_length=60)
    specs: str = Field(..., min_length=1, max_length=1000)
    eta: Optional[str] = "24-48 Hours"
    image_url: Optional[str] = ""
    is_featured: Optional[bool] = False
    display_order: Optional[int] = 0


class StoreSettingsPayload(BaseModel):
    settings: dict[str, Any]


class TrackEventPayload(BaseModel):
    event_type: str = Field(default="page_view", max_length=40)
    page: str = Field(default="/", max_length=120)
    detail: Optional[str] = Field(default="", max_length=240)
    session_id: Optional[str] = Field(default="", max_length=64)


class RepairTicketPayload(BaseModel):
    customer_name: str = Field(..., min_length=2, max_length=120)
    phone: str = Field(..., min_length=10, max_length=20)
    device_type: str = Field(default="Laptop", max_length=60)
    device_model: Optional[str] = Field(default="", max_length=160)
    issue_description: Optional[str] = Field(default="", max_length=1000)
    diagnosis_notes: Optional[str] = Field(default="", max_length=1000)
    estimated_cost: Optional[float] = None
    status: Optional[str] = Field(default="Received", max_length=30)
    completed_stages: Optional[list[str]] = None


class RepairTicketUpdatePayload(BaseModel):
    status: Optional[str] = Field(default=None, min_length=2, max_length=30)
    completed_stages: Optional[list[str]] = None
    diagnosis_notes: Optional[str] = Field(default=None, max_length=1000)
    estimated_cost: Optional[float] = None


class QuoteCartItem(BaseModel):
    product_id: Optional[int] = None
    name: str = Field(..., min_length=1, max_length=200)
    brand: Optional[str] = ""
    price: Optional[float] = None
    qty: int = Field(default=1, ge=1, le=99)


class QuotePdfPayload(BaseModel):
    customer_name: Optional[str] = Field(default="Valued Customer", max_length=120)
    phone: Optional[str] = Field(default="", max_length=20)
    notes: Optional[str] = Field(default="", max_length=500)
    items: list[QuoteCartItem] = Field(..., min_length=1, max_length=40)
