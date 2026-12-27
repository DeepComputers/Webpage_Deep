import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig(({ mode }) => ({
  worker: {
    name: "deepcomputers",
    entrypoint,
    compatibilityDate: "2026-12-25",
    compatibilityFlags: ["nodejs_compat"],
    observability: {
      enabled: true,
      traces: {
        enabled: true,
      },
    },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: [
        "/api/*",
        "/product/*",
        "/assets/uploads/*",
        "/sw.js",
        "/",
        "/index",
        "/index.html",
        "/home",
        "/admin",
        "/admin/",
        "/admin.html",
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
      ],
    },
    env: {
      DB: bindings.d1({
        name: "deepcomputers-db",
        ...(mode === "development"
          ? { id: "00000000-0000-4000-8000-000000000001" }
          : { id: "1b6fa20d-b2cd-49c8-bbc5-515319e78c51" }),
      }),
      ASSETS: bindings.assets(),
      FIREBASE_PROJECT_ID: bindings.text("deep-computers-4528c"),
      ADMIN_MASTER_KEY: bindings.secret(),
    },
  },
}));
