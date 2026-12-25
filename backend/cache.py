from typing import Any, Callable, Optional


class MemoryCache:
    """Process-local cache with optional Redis generation sync for multi-worker deployments."""

    def __init__(self) -> None:
        self.brands: Optional[list[dict[str, Any]]] = None
        self.certificates: Optional[list[dict[str, Any]]] = None
        self.products: Optional[list[dict[str, Any]]] = None
        self.onorder_products: Optional[list[dict[str, Any]]] = None
        self.settings: Optional[dict[str, Any]] = None
        self.generation: int = 0

    def invalidate_brands(self) -> None:
        self.brands = None
        self.products = None

    def invalidate_certificates(self) -> None:
        self.certificates = None

    def invalidate_products(self) -> None:
        self.products = None

    def invalidate_onorder(self) -> None:
        self.onorder_products = None

    def invalidate_settings(self) -> None:
        self.settings = None

    def invalidate_all(self) -> None:
        self.brands = None
        self.certificates = None
        self.products = None
        self.onorder_products = None
        self.settings = None

    async def sync_with_redis(self, redis_client: Any) -> None:
        """Clears local cache if another worker bumped the shared Redis cache generation."""
        if not redis_client:
            return
        try:
            gen_raw = await redis_client.get("deep-computers:cache-generation")
            remote_gen = int(gen_raw) if gen_raw is not None else 0
            if remote_gen != self.generation:
                self.invalidate_all()
                self.generation = remote_gen
        except Exception:
            pass

    async def invalidate_and_bump(self, callback: Callable[[], None], redis_client: Any = None) -> None:
        callback()
        if redis_client:
            try:
                new_gen = await redis_client.incr("deep-computers:cache-generation")
                self.generation = int(new_gen)
            except Exception:
                pass


memory_cache = MemoryCache()
