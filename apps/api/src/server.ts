import pg from "pg";
import { buildApp } from "./app.js";

const databaseUrl = process.env.RUNTIME_DATABASE_URL;
const jwtSecret = process.env.JWT_SECRET;
if (!databaseUrl || !jwtSecret || jwtSecret.length < 32) {
  console.error("RUNTIME_DATABASE_URL and JWT_SECRET (>= 32 chars) are required");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 20 });
const app = buildApp({ pool, jwtSecret, logger: true });
await app.listen({ port: Number(process.env.PORT ?? 3000), host: "0.0.0.0" });
