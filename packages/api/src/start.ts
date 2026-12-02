import { buildServer } from "./server.js";

const host = process.env["DWE_HOST"] ?? "0.0.0.0";
const port = Number(process.env["DWE_PORT"] ?? "3000");
const dbPath = process.env["DWE_DB_PATH"] ?? "./workflows.db";
const staticWebDir = process.env["DWE_WEB_DIR"];

const server = await buildServer(
  staticWebDir !== undefined ? { dbPath, staticWebDir, logger: true } : { dbPath, logger: true },
);

await server.listen({ host, port });
