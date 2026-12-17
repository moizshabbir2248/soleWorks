require("dotenv").config();
const { Pool } = require("pg");

function positiveInt(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

function configFailure(message) {
  const err = new Error(message);
  err.code = "DB_CONFIG";
  err.statusCode = 503;
  return err;
}

const databaseUrl = String(process.env.DATABASE_URL || "").trim();
let configError = null;
let isNeon = false;

if (!databaseUrl) {
  configError =
    "DATABASE_URL is missing. Add the PostgreSQL connection string to .env or the deployment environment.";
} else {
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error("DATABASE_URL must start with postgres:// or postgresql://.");
    }
    isNeon = /(^|\.)neon\.tech$/i.test(parsed.hostname);
  } catch (err) {
    configError = `DATABASE_URL is malformed: ${err.message}`;
  }
}

const connectionTimeoutMillis = positiveInt(process.env.DB_CONNECT_TIMEOUT_MS, 8000, 60000);
const queryTimeoutMillis = positiveInt(process.env.DB_QUERY_TIMEOUT_MS, 10000, 60000);
const statementTimeoutMillis = positiveInt(process.env.DB_STATEMENT_TIMEOUT_MS, 30000, 120000);
const poolMax = positiveInt(process.env.DB_POOL_MAX, 10, 30);
const idleTimeoutMillis = positiveInt(process.env.DB_IDLE_TIMEOUT_MS, 30000, 300000);
const useSsl = isNeon || /[?&]sslmode=(require|verify-ca|verify-full)/i.test(databaseUrl);

let pool;
if (configError) {
  const failure = configFailure(configError);
  console.error(`Database configuration error: ${failure.message}`);
  pool = {
    query: () => Promise.reject(configFailure(configError)),
    connect: () => Promise.reject(configFailure(configError)),
    end: () => Promise.resolve(),
    on: () => {},
  };
} else {
  pool = new Pool({
    connectionString: databaseUrl,
    ssl: useSsl ? { rejectUnauthorized: false } : undefined,
    max: poolMax,
    connectionTimeoutMillis,
    query_timeout: queryTimeoutMillis,
    statement_timeout: statementTimeoutMillis,
    idleTimeoutMillis,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10000,
    application_name: "soleworks-store",
  });

  pool.on("connect", () => {
    console.log(`Connected to ${isNeon ? "Neon " : ""}PostgreSQL`);
  });

  pool.on("error", (err) => {
    console.error("Unexpected error on idle PostgreSQL client:", err.message);
  });
}

function query(text, params, options) {
  const queryConfig =
    options && typeof options === "object" && !Array.isArray(options)
      ? { text, values: params, ...options }
      : text;
  if (queryConfig === text) return pool.query(text, params);
  return pool.query(queryConfig);
}

function connect() {
  return pool.connect();
}

function close() {
  return pool.end();
}

module.exports = {
  query,
  connect,
  close,
  pool,
  isConfigured: !configError,
  getConfigError: () => configError,
  timeouts: {
    connectionTimeoutMillis,
    queryTimeoutMillis,
    statementTimeoutMillis,
    idleTimeoutMillis,
  },
};
