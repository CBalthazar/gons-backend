import { z } from "zod";

const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    API_PREFIX: z.string().default("/api/v1"),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().optional(),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be >= 32 chars"),
    ACCESS_TOKEN_TTL: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
    REFRESH_COOKIE_NAME: z.string().default("gons.refresh"),
    CORS_ORIGINS: z.string().default("http://localhost:5173"),
    STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
    UPLOAD_DIR: z.string().default("./uploads"),
    PUBLIC_BASE_URL: z.string().default("http://localhost:3000"),
    MAX_MODEL_BYTES: z.coerce.number().int().positive().default(52_428_800),
    S3_ENDPOINT: z.string().optional(),
    S3_REGION: z.string().default("eu-west-1"),
    S3_BUCKET: z.string().default("gons-models"),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    // z.coerce.boolean() turns the string "false" into true, so parse the text explicitly.
    S3_FORCE_PATH_STYLE: z
      .enum(["true", "false", "1", "0"])
      .default("true")
      .transform((v) => v === "true" || v === "1"),
    ASSET_URL_TTL: z.coerce.number().int().positive().default(3600),
    SIGNED_URL_TTL: z.coerce.number().int().positive().default(60),

    // Public URL of the frontend (checkout return URLs, Stripe onboarding return URLs).
    FRONTEND_URL: z.string().default("http://localhost:5173"),

    // Payments. `mock` completes orders instantly without charging anyone (dev/test only).
    PAYMENT_DRIVER: z.enum(["mock", "stripe"]).default("mock"),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    // Platform fee charged to the buyer on top of the artists' prices.
    PLATFORM_FEE_PERCENT: z.coerce.number().min(0).max(100).default(10),
    // Floor of the fee on any paid order (covers the processor's fixed cost per charge).
    PLATFORM_FEE_MIN_CENTS: z.coerce.number().int().min(0).default(30),

    // Download protection.
    DOWNLOAD_LINK_TTL: z.coerce.number().int().positive().default(60),
    MAX_DOWNLOADS_PER_DAY: z.coerce.number().int().positive().default(10),
  })
  .superRefine((env, ctx) => {
    if (env.PAYMENT_DRIVER === "stripe") {
      for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] as const) {
        if (!env[k])
          ctx.addIssue({
            code: "custom",
            path: [k],
            message: `${k} is required when PAYMENT_DRIVER=stripe`,
          });
      }
    }
    // if (env.NODE_ENV === "production" && env.PAYMENT_DRIVER === "mock") {
    //   ctx.addIssue({ code: "custom", path: ["PAYMENT_DRIVER"], message: "The mock payment driver is not allowed in production" });
    // }
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    console.error("Invalid environment:", z.treeifyError(parsed.error));
    throw new Error("Invalid environment configuration");
  }
  return parsed.data;
}

export const corsOrigins = (env: Env): string[] =>
  env.CORS_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
