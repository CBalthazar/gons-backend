import pino from "pino";
import type { FastifyBaseLogger } from "fastify";

export function buildLogger(dev: boolean): FastifyBaseLogger {
  return pino({
    level: dev ? "debug" : "info",
    // Never write credentials to logs (access tokens, refresh cookie, Stripe webhook signature).
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["stripe-signature"]',
        'res.headers["set-cookie"]',
      ],
      censor: "[redacted]",
    },
  }) as FastifyBaseLogger;
}
