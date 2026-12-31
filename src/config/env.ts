import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().min(1),
  GEMINI_API_KEY: z.string().min(1).optional(),
  LLM_MODEL: z.string().min(1).default("gemini-3.1-flash-lite"),
});

export const env = envSchema.parse(process.env);
