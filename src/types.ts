export interface Env {
  DB: D1Database;
  UPLOADS?: R2Bucket;
  ASSETS: Fetcher;
  FIREBASE_PROJECT_ID: string;
  ADMIN_MASTER_KEY?: string;
  ADMIN_ALLOWED_EMAILS?: string;
  ALLOWED_ORIGINS?: string;
}

export interface AdminUser {
  uid: string;
  email: string;
  name: string;
  role: "admin";
}
