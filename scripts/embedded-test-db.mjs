#!/usr/bin/env node
// Runs a command against a throw-away, REAL PostgreSQL server (multi-connection,
// so row locks and deadlocks behave like production) with this repo's migrations
// and seed applied. Intended for machines without Docker, where `supabase start`
// is unavailable. CI keeps using the Supabase local stack.
//
//   npm install --no-save embedded-postgres
//   node scripts/embedded-test-db.mjs -- npx vitest run tests/database
//
// Deviations from a Supabase project (test harness only, never deployed):
//   * pg_cron is not bundled, so `create extension pg_cron` is dropped and
//     cron.schedule() is a no-op stub; the expiry job itself is called directly.
//   * Supabase roles (anon/authenticated/service_role), auth.users and the
//     default function privileges are emulated so permission tests are meaningful.
//   * The server version is whatever embedded-postgres ships. The hosted project runs PostgreSQL 17
//     (config.toml: major_version = 17); install `embedded-postgres@17.x` to match it.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(process.env.EMBEDDED_PG_RESOLVE_FROM ?? root, "package.json"));
const load = (name) => import(pathToFileURL(require.resolve(name)).href);
const { default: EmbeddedPostgres } = await load("embedded-postgres");
const { default: postgres } = await load("postgres");

const separator = process.argv.indexOf("--");
const command = separator === -1 ? [] : process.argv.slice(separator + 1);
const port = Number(process.env.EMBEDDED_PG_PORT ?? 54398);
const dataDir = mkdtempSync(path.join(tmpdir(), "tumbao-pg-"));
const url = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;

const shim = `
create role anon nologin; create role authenticated nologin;
create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
create schema extensions; grant usage on schema extensions to anon, authenticated, service_role;
create schema auth; create table auth.users (id uuid primary key default gen_random_uuid(), email text);
create schema cron;
create function cron.schedule(job_name text, schedule text, command text) returns bigint
  language sql as $$ select 1::bigint $$;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
`;

// 100 independent customer connections (reservation load tests) plus the shared pool need more than the default 100.
const pg = new EmbeddedPostgres({ databaseDir: dataDir, user: "postgres", password: "postgres", port, persistent: false, postgresFlags: ["-c", "max_connections=300"], onLog: () => {}, onError: () => {} });
let exitCode = 1;
try {
  await pg.initialise();
  await pg.start();
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  await sql.unsafe(shim);
  const migrationsDir = path.join(root, "supabase", "migrations");
  // Optional, for schema comparison: MIGRATIONS_UPTO=<timestamp> applies only migrations up to it; SKIP_SEED=1 skips the seed.
  const upto = process.env.MIGRATIONS_UPTO;
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql") && (!upto || name.slice(0, upto.length) <= upto)).sort()) {
    const text = readFileSync(path.join(migrationsDir, file), "utf8").replace(/create extension if not exists pg_cron;/g, "");
    try { await sql.unsafe(text); } catch (error) { throw new Error(`migration ${file} failed: ${error.message}`); }
  }
  if (!process.env.SKIP_SEED) await sql.unsafe(readFileSync(path.join(root, "supabase", "seed.sql"), "utf8"));
  await sql.end();
  console.log(`embedded postgres ready at ${url}`);
  if (command.length) {
    exitCode = await new Promise((resolve) => {
      const child = spawn(command[0], command.slice(1), {
        stdio: "inherit", shell: true, cwd: root,
        env: { ...process.env, SUPABASE_LOCAL_DB_URL: url },
      });
      child.on("exit", (code) => resolve(code ?? 1));
    });
  } else {
    console.log("no command given; press Ctrl+C to stop");
    await new Promise(() => {});
  }
} catch (error) {
  console.error(error);
} finally {
  await pg.stop().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(exitCode);
