import sql from 'mssql';
import { config, getSavedConfig, saveAppConfig } from './config.js';
import { applyPagination, normalizeQueryParams, prepareSqlRequest, type PaginationOptions, type QueryParam, type QueryParams, type RequestLike } from './dbQuery.js';
import { hashPassword, uid } from './utils.js';

/** The active database engine (Pure Microsoft SQL Server). */
export const dbEngine: 'mssql' = 'mssql';
/** Pure SQL Server mode is strictly enforced. */
export const usingSqlite = false;

/**
 * Builds a valid MSSQL configuration for a target server/instance.
 * When connecting to a named instance (e.g. localhost\SQLEXPRESS):
 * - server becomes 'localhost'
 * - options.instanceName becomes 'SQLEXPRESS'
 * - port is omitted (undefined) so SQL Server Browser dynamically resolves the port.
 */
function buildCandidateConfig(
  serverTarget: string,
  user: string,
  password: string,
  database = 'AlMuttahida_New',
  explicitPort?: number
): any {
  let server = serverTarget;
  let instanceName: string | undefined = undefined;
  let port: number | undefined = explicitPort && explicitPort !== 4000 ? explicitPort : undefined;

  if (serverTarget.includes('\\')) {
    const parts = serverTarget.split('\\');
    server = parts[0] === '.' ? 'localhost' : parts[0];
    instanceName = parts[1];
    // For named instances without explicitPort, leave port undefined so SQL Browser can resolve dynamic port
  } else if (!port && (serverTarget === '127.0.0.1' || serverTarget.toLowerCase() === 'localhost')) {
    port = 1433;
  }

  const baseOptions: Record<string, any> = {
    encrypt: false,
    trustServerCertificate: true,
  };

  if (instanceName && !port) {
    baseOptions.instanceName = instanceName;
  }

  return {
    ...config.sql,
    server,
    port,
    user,
    password,
    database,
    options: baseOptions,
    pool: {
      max: 50,
      min: 10,
      idleTimeoutMillis: 30000,
      acquireTimeoutMillis: 15000,
    },
    connectionTimeout: 4000,
    requestTimeout: 30000,
  };
}

function getCandidateConfigs(): any[] {
  const saved = getSavedConfig();
  const list: any[] = [];
  const seenTargets = new Set<string>();
  const savedDbPort =
    saved?.dbPort && Number(saved.dbPort) !== 4000
      ? Number(saved.dbPort)
      : saved?.db?.port && Number(saved.db.port) !== 4000
      ? Number(saved.db.port)
      : undefined;
  const targetDb = saved?.database || config.sql.database || 'AlMuttahida_New';

  const configuredUser = saved?.dbUser || process.env.DB_USER || config.sql.user || 'alm_app';
  const configuredPass = saved?.dbPassword || process.env.DB_PASSWORD || config.sql.password;
  if (!configuredPass) {
    throw new Error('Missing database password: set DB_PASSWORD in .env or configure dbPassword in config.json.');
  }

  const addTarget = (
    target: string,
    user = configuredUser,
    password = configuredPass,
    explicitPort?: number
  ) => {
    if (!target || !password) return;
    const key = `${target}:${explicitPort ?? 'dyn'}:${user}`;
    if (!seenTargets.has(key)) {
      seenTargets.add(key);
      list.push(buildCandidateConfig(target, user, password, targetDb, explicitPort));
    }
  };

  // 1. Saved successful server / custom config first
  if (saved?.lastSuccessfulServer) {
    addTarget(
      saved.lastSuccessfulServer,
      saved.dbUser || configuredUser,
      saved.dbPassword || configuredPass,
      savedDbPort
    );
  }
  if (saved?.instanceName && (saved?.host || saved?.server)) {
    const host = saved.host || saved.server || 'localhost';
    addTarget(
      `${host}\\${saved.instanceName}`,
      saved.dbUser || configuredUser,
      saved.dbPassword || configuredPass,
      savedDbPort
    );
  } else if (saved?.host) {
    addTarget(
      saved.host,
      saved.dbUser || configuredUser,
      saved.dbPassword || configuredPass,
      savedDbPort || 1433
    );
  }

  // 2. Standard TCP & SQL Browser candidates using configured credentials only (never hardcoded)
  addTarget('127.0.0.1', configuredUser, configuredPass, 1433);
  addTarget('localhost', configuredUser, configuredPass, 1433);
  addTarget('localhost\\SQLEXPRESS', configuredUser, configuredPass);
  addTarget('localhost\\SQLEXPRESS', configuredUser, configuredPass, 1433);
  addTarget('.\\SQLEXPRESS', configuredUser, configuredPass);

  return list;
}

/**
 * Attempt to auto-provision the target database via the `master` database.
 * If the SQL user lacks CREATE DATABASE permission (Error 262), log a
 * friendly message and let the caller try connecting to the target DB
 * directly (it may already exist).
 *
 * IMPORTANT: This function never throws – failures are non-fatal.
 */
async function ensureDatabaseExists(activeConfig: any): Promise<void> {
  const rawDb = String(activeConfig.database || 'AlMuttahida_New').trim();
  if (!/^[A-Za-z0-9_]{1,64}$/.test(rawDb)) {
    throw new Error(`Invalid database name: ${rawDb}`);
  }
  const targetDb = rawDb;
  let masterPool: any = null;
  try {
    const masterConfig = { 
      ...activeConfig, 
      database: 'master',
      connectionTimeout: 2500,
      requestTimeout: 5000 
    };
    masterPool = await sql.connect(masterConfig);

    // Check if the database already exists before attempting CREATE
    const checkResult = await masterPool.request().query(
      `SELECT DB_ID(N'${targetDb}') AS dbId`
    );
    const dbExists = checkResult.recordset[0]?.dbId != null;

    if (!dbExists) {
      console.log(`Database '${targetDb}' does not exist. Attempting to create it...`);
      await masterPool.request().query(`CREATE DATABASE [${targetDb}]`);
      console.log(`✅ Database '${targetDb}' created successfully.`);
    }
  } catch (err: any) {
    const errorNumber = err?.number || err?.originalError?.info?.number;
    if (errorNumber === 262 || err.message?.includes('permission')) {
      console.warn(
        `⚠️ Cannot auto-create database '${targetDb}': Permission denied (Error 262).\n` +
        `   → The app will now try to connect directly to '${targetDb}'.`
      );
    } else {
      console.warn('Could not auto-provision database via master:', err.message || String(err));
    }
  } finally {
    try { await sql.close(); } catch { /* ignore close errors */ }
  }
}

/**
 * Try to connect to MSSQL. Returns the connection pool on success, or null
 * if all attempts fail.
 */
async function tryConnectMssql(): Promise<any> {
  const candidateConfigs = getCandidateConfigs();

  for (const candidate of candidateConfigs) {
    const targetIdentifier = candidate.options?.instanceName
      ? `${candidate.server}\\${candidate.options.instanceName}`
      : `${candidate.server}${candidate.port ? `:${candidate.port}` : ''}`;

    try {
      await ensureDatabaseExists(candidate);
      await sql.close();

      const pool = await sql.connect(candidate);

      pool.on('error', (poolErr: any) => {
        console.warn('[MSSQL Pool Error] Connection interrupted (will reconnect on next query):', poolErr?.message || poolErr);
        if (mssqlPool === pool) {
          mssqlPool = null;
        }
      });

      const dbNameResult = await pool.request().query('SELECT DB_NAME() AS currentDb');
      const currentDb = dbNameResult.recordset[0]?.currentDb;
      if (currentDb && currentDb.toLowerCase() === 'master' && candidate.database.toLowerCase() !== 'master') {
        await pool.close();
        continue;
      }

      console.log(`✅ Connected to MSSQL database: ${currentDb} via ${targetIdentifier} (${candidate.user})`);

      // Update global config with working connection
      Object.assign(config.sql, candidate);

      // Save working connection immediately to config.json in PROGRAMDATA for fast start next time
      try {
        saveAppConfig({
          lastSuccessfulServer: candidate.options?.instanceName ? `${candidate.server}\\${candidate.options.instanceName}` : candidate.server,
          host: candidate.server,
          instanceName: candidate.options?.instanceName || null,
          dbPort: candidate.port || null,
          dbUser: candidate.user,
          database: candidate.database,
        });
      } catch (saveErr) {
        console.warn('Could not save successful DB server to config.json:', saveErr);
      }

      return pool;
    } catch (err: any) {
      // Try next candidate config
      try { await sql.close(); } catch {}
    }
  }

  console.error(`Failed to connect to MSSQL on any candidate configuration.`);
  return null;
}

// ---------------------------------------------------------------------------
// Exported pool/db promises – Microsoft SQL Server exclusive
// ---------------------------------------------------------------------------

/** The MSSQL connection pool. */
export let mssqlPool: any = null;
let poolInFlight: Promise<any> | null = null;

/**
 * Ensures an active MSSQL ConnectionPool exists, retrying cleanly if an earlier
 * boot attempt failed before SQL Server finished provisioning/restarting.
 */
export async function ensurePool(): Promise<any> {
  if (mssqlPool && mssqlPool.connected) {
    return mssqlPool;
  }
  if (poolInFlight) {
    return poolInFlight;
  }

  poolInFlight = (async () => {
    const pool = await tryConnectMssql();
    if (!pool) {
      throw new Error(
        `[FATAL] Unable to connect to Microsoft SQL Server at ${config.sql.server}:${config.sql.port}.\n` +
          `Please ensure SQL Server is running and reachable.`
      );
    }
    mssqlPool = pool;
    return pool;
  })().finally(() => {
    poolInFlight = null;
  });

  return poolInFlight;
}

/** Retrying promise-like wrapper compatible with `await poolPromise` callers. */
export const poolPromise: Promise<any> = {
  then: (onFulfilled, onRejected) => ensurePool().then(onFulfilled, onRejected),
  catch: (onRejected) => ensurePool().catch(onRejected),
  finally: (onFinally) => ensurePool().finally(onFinally),
  [Symbol.toStringTag]: 'Promise',
} as Promise<any>;

export const dbPromise = (async () => {
  async function getHealthyPool(): Promise<any> {
    if (mssqlPool && mssqlPool.connected) {
      return mssqlPool;
    }
    return await ensurePool();
  }

  // Simulated critical alert hook for database latency/timeouts
  async function triggerCriticalAlert(errorMsg: string, query: string, params: QueryParams) {
    // eslint-disable-next-line no-console
    console.error('\x1b[41m\x1b[37m 🚨 CRITICAL DB TIMEOUT ALERT 🚨 \x1b[0m');
    // eslint-disable-next-line no-console
    console.error(`Error: ${errorMsg}`);
    // eslint-disable-next-line no-console
    console.error(`Statement: ${query}`);
    // eslint-disable-next-line no-console
    console.error(`Parameters: ${JSON.stringify(params)}`);
  }

  async function executeQueryWithMonitoring<T>(
    queryFn: (pool: any) => Promise<T>,
    sqlText: string,
    params: QueryParams = []
  ): Promise<T> {
    const startTime = Date.now();
    const pool = await getHealthyPool();
    try {
      return await queryFn(pool);
    } catch (error: any) {
      const errMsg = String(error?.message || '').toLowerCase();
      const isConnectionDead =
        !mssqlPool?.connected ||
        errMsg.includes('closed') ||
        errMsg.includes('connection') ||
        errMsg.includes('socket') ||
        error?.code === 'ECONNRESET';

      if (isConnectionDead) {
        console.warn('[DB] Broken DB connection detected (e.g. sleep/wake). Reconnecting and retrying...');
        mssqlPool = null;
        const freshPool = await ensurePool();
        return await queryFn(freshPool);
      }

      const elapsed = Date.now() - startTime;
      const isTimeout = errMsg.includes('timeout') || elapsed >= config.sql.requestTimeout;
      if (isTimeout) {
        await triggerCriticalAlert(
          `Database query timed out after ${elapsed}ms (Limit: ${config.sql.requestTimeout}ms)`,
          sqlText,
          params
        );
      }
      throw error;
    }
  }

  function prepareRequest(query: string, params: QueryParams, request?: RequestLike, pool?: any) {
    const currentPool = pool || mssqlPool;
    return prepareSqlRequest(query, params, request || currentPool.request());
  }

  function isPaginationOptions(value: QueryParam): value is PaginationOptions {
    return !!value && typeof value === 'object' && ('page' in value || 'limit' in value);
  }

  function normalizeReadArgs(args: QueryParam[]): { params: QueryParam[]; pagination?: PaginationOptions } {
    if (args.length >= 2 && Array.isArray(args[0]) && isPaginationOptions(args[1])) {
      return { params: [...args[0]], pagination: args[1] };
    }

    if (args.length >= 2 && Array.isArray(args[0]) && args[1] === undefined) {
      return { params: [...args[0]] };
    }

    if (args.length === 1) {
      return { params: normalizeQueryParams(args[0]) };
    }

    return { params: args };
  }

  function extractPaginationAndPrepare(
    query: string,
    params: QueryParams,
    pagination?: PaginationOptions,
    request?: RequestLike,
    pool?: any
  ) {
    const cleanParams = [...params];
    let finalQuery = query.trim();

    if (pagination) {
      finalQuery = applyPagination(finalQuery, pagination);
    }

    const { request: req, preparedQuery } = prepareRequest(finalQuery, cleanParams, request, pool);
    return { request: req, preparedQuery, cleanParams, finalQuery };
  }
  return {
    /** Execute a query that returns multiple rows. */
    async all<T = any>(query: string, ...args: QueryParam[]): Promise<T[]> {
      const { params: actualParams, pagination } = normalizeReadArgs(args);
      return await executeQueryWithMonitoring(
        async (pool) => {
          const { request, preparedQuery } = extractPaginationAndPrepare(query, actualParams, pagination, undefined, pool);
          const result = await request.query(preparedQuery);
          return result.recordset as T[];
        },
        query,
        actualParams
      );
    },
    /** Execute a query that returns a single row. */
    async get<T = any>(query: string, ...args: QueryParam[]): Promise<T | undefined> {
      const { params: actualParams, pagination } = normalizeReadArgs(args);
      return await executeQueryWithMonitoring(
        async (pool) => {
          const { request, preparedQuery } = extractPaginationAndPrepare(query, actualParams, pagination, undefined, pool);
          const result = await request.query(preparedQuery);
          return result.recordset[0] as T | undefined;
        },
        query,
        actualParams
      );
    },
    /** Execute a non-select statement (INSERT/UPDATE/DELETE). */
    async run(query: string, ...params: QueryParam[]) {
      return await executeQueryWithMonitoring(
        async (pool) => {
          const { request, preparedQuery } = prepareRequest(query, params, undefined, pool);
          return await request.query(preparedQuery);
        },
        query,
        params
      );
    },
    /** Execute operations within a transaction with transient deadlock retries. */
    async withTransaction<T>(work: (db: any) => Promise<T>, maxRetries = 3, delayMs = 100): Promise<T> {
      let attempt = 0;
      while (true) {
        const healthyPool = await getHealthyPool();
        const transaction = new sql.Transaction(healthyPool);
        try {
          await transaction.begin();
          const txDb = {
            all: async (q: string, ...args: QueryParam[]) => {
              const { params: actualParams, pagination } = normalizeReadArgs(args);
              const { request, preparedQuery } = extractPaginationAndPrepare(q, actualParams, pagination, new sql.Request(transaction), healthyPool);
              const result = await request.query(preparedQuery);
              return result.recordset;
            },
            get: async (q: string, ...args: QueryParam[]) => {
              const { params: actualParams, pagination } = normalizeReadArgs(args);
              const { request, preparedQuery } = extractPaginationAndPrepare(q, actualParams, pagination, new sql.Request(transaction), healthyPool);
              const result = await request.query(preparedQuery);
              return result.recordset[0];
            },
            run: async (q: string, ...p: QueryParam[]) => {
              const { params: actualParams } = normalizeReadArgs(p);
              const { request, preparedQuery } = prepareRequest(q, actualParams, new sql.Request(transaction), healthyPool);
              return await request.query(preparedQuery);
            }
          };
          const result = await work(txDb);
          await transaction.commit();
          return result;
        } catch (err: any) {
          try {
            await transaction.rollback();
          } catch (rollbackErr) {
            // Ignore rollback failure if transaction is already closed/aborted
          }
          attempt++;
          const isDeadlock = err.number === 1205 || err.message?.includes('deadlock');
          if (isDeadlock && attempt < maxRetries) {
            // eslint-disable-next-line no-console
            console.warn(`Deadlock detected (Attempt ${attempt}/${maxRetries}). Retrying transaction in ${delayMs * attempt}ms...`);
            await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
            continue;
          }
          throw err;
        }
      }
    }
  };
})();

/**
 * Initialise the DB connection and run migrations.
 */
export async function initDb(): Promise<void> {
  await ensurePool(); // ensure active connection (retries if earlier boot failed)
  const db = await dbPromise;

  // ── MSSQL path: run MSSQL migrations ──────────────────────────────────
  await db.run(`
  -- 1. Users
  IF OBJECT_ID('users', 'U') IS NULL
  CREATE TABLE users (
    id NVARCHAR(64) PRIMARY KEY,
    name NVARCHAR(200) NOT NULL,
    username NVARCHAR(100) NOT NULL UNIQUE,
    password_hash NVARCHAR(255) NOT NULL,
    role NVARCHAR(50) NOT NULL,
    is_active BIT NOT NULL DEFAULT 1,
    phone NVARCHAR(50),
    permissions NVARCHAR(MAX),
    created_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('users', 'phone') IS NULL ALTER TABLE users ADD phone NVARCHAR(50);
  IF COL_LENGTH('users', 'username') IS NULL ALTER TABLE users ADD username NVARCHAR(100) NOT NULL UNIQUE;
  IF COL_LENGTH('users', 'email') IS NOT NULL ALTER TABLE users DROP COLUMN email;
  IF COL_LENGTH('users', 'permissions') IS NULL ALTER TABLE users ADD permissions NVARCHAR(MAX);
  
  -- Restore Primary Key if it was dropped during schema migration
  IF NOT EXISTS (SELECT * FROM sys.key_constraints WHERE type = 'PK' AND parent_object_id = OBJECT_ID('users'))
  BEGIN
      ALTER TABLE users ADD CONSTRAINT PK_users_id PRIMARY KEY (id);
  END


  -- 2. Customers
  IF OBJECT_ID('customers', 'U') IS NULL
  CREATE TABLE customers (
    id NVARCHAR(64) PRIMARY KEY,
    customer_number NVARCHAR(100) NOT NULL UNIQUE,
    name NVARCHAR(200) NOT NULL,
    phone NVARCHAR(50) NOT NULL,
    email NVARCHAR(255),
    address NVARCHAR(500) NOT NULL,
    gender NVARCHAR(10) NOT NULL,
    city NVARCHAR(100) NOT NULL,
    governorate NVARCHAR(100) NOT NULL,
    region NVARCHAR(100) NOT NULL,
    date_of_birth NVARCHAR(20) NOT NULL,
    national_id NVARCHAR(50) NOT NULL,
    age INT NOT NULL,
    pension_date NVARCHAR(20) NOT NULL,
    balance DECIMAL(18,2) NOT NULL DEFAULT 0,
    balance_type NVARCHAR(10) NOT NULL DEFAULT 'debtor',
    notes NVARCHAR(1000),
    image NVARCHAR(MAX),
    guarantors NVARCHAR(MAX),
    is_sued BIT NOT NULL DEFAULT 0,
    sued_date NVARCHAR(40) DEFAULT SYSDATETIME(),
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  -- Migration fix for legal referral date (sued_date): set DEFAULT GETDATE() constraint & update NULLs
  IF OBJECT_ID('customers', 'U') IS NOT NULL
  BEGIN
    -- Ensure DEFAULT GETDATE() constraint on sued_date in SQL Server
    IF NOT EXISTS (
      SELECT * FROM sys.default_constraints 
      WHERE parent_object_id = OBJECT_ID('customers') 
        AND col_name(parent_object_id, parent_column_id) = 'sued_date'
    )
    BEGIN
      ALTER TABLE customers ADD CONSTRAINT DF_customers_sued_date DEFAULT GETDATE() FOR sued_date;
    END

    -- If any legacy legal customer has missing or bad epoch sued_date, fall back to created_at
    UPDATE customers 
    SET sued_date = created_at
    WHERE is_sued = 1 AND (
      sued_date IS NULL 
      OR sued_date = '' 
      OR sued_date = '0'
      OR sued_date LIKE '%1970%'
      OR sued_date LIKE '0001%'
    );

    -- Ensure id_card_front, id_card_back, and legal case columns exist
    IF COL_LENGTH('customers', 'id_card_front') IS NULL
      ALTER TABLE customers ADD id_card_front NVARCHAR(MAX) NULL;
    IF COL_LENGTH('customers', 'id_card_back') IS NULL
      ALTER TABLE customers ADD id_card_back NVARCHAR(MAX) NULL;
    IF COL_LENGTH('customers', 'case_number') IS NULL
      ALTER TABLE customers ADD case_number NVARCHAR(100) NULL;
    IF COL_LENGTH('customers', 'case_year') IS NULL
      ALTER TABLE customers ADD case_year NVARCHAR(20) NULL;
    IF COL_LENGTH('customers', 'case_court') IS NULL
      ALTER TABLE customers ADD case_court NVARCHAR(255) NULL;
    IF COL_LENGTH('customers', 'case_notes') IS NULL
      ALTER TABLE customers ADD case_notes NVARCHAR(1000) NULL;
  END

  IF OBJECT_ID('legal_cases', 'U') IS NULL
  CREATE TABLE legal_cases (
    id NVARCHAR(64) PRIMARY KEY,
    customer_id NVARCHAR(64) NULL,
    customer_name NVARCHAR(255) NULL,
    party_type NVARCHAR(20) NOT NULL DEFAULT 'customer',
    defendant_name NVARCHAR(255) NOT NULL,
    defendant_phone NVARCHAR(64) NULL,
    case_number NVARCHAR(100) NOT NULL,
    case_year NVARCHAR(20) NOT NULL,
    case_court NVARCHAR(255) NOT NULL,
    status NVARCHAR(30) NOT NULL DEFAULT 'open',
    filing_date NVARCHAR(40) NULL,
    notes NVARCHAR(1000) NULL,
    created_by NVARCHAR(120) NULL,
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_legal_cases_customer_id' AND object_id = OBJECT_ID('legal_cases'))
    CREATE NONCLUSTERED INDEX IX_legal_cases_customer_id ON legal_cases (customer_id);
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_legal_cases_case_number' AND object_id = OBJECT_ID('legal_cases'))
    CREATE NONCLUSTERED INDEX IX_legal_cases_case_number ON legal_cases (case_number, case_year);

  -- Full JSON archive for any deleted sale (guarantees complete recovery even years later)
  IF OBJECT_ID('deleted_sales_archive', 'U') IS NULL
  CREATE TABLE deleted_sales_archive (
    id NVARCHAR(64) PRIMARY KEY,
    sale_id NVARCHAR(64) NOT NULL,
    invoice_number NVARCHAR(100) NULL,
    customer_id NVARCHAR(64) NULL,
    customer_name NVARCHAR(255) NULL,
    total DECIMAL(18,2) NOT NULL DEFAULT 0,
    paid DECIMAL(18,2) NOT NULL DEFAULT 0,
    remaining DECIMAL(18,2) NOT NULL DEFAULT 0,
    snapshot_json NVARCHAR(MAX) NOT NULL,
    deleted_by NVARCHAR(150) NOT NULL,
    deleted_at NVARCHAR(40) NOT NULL
  );

  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_deleted_sales_archive_invoice' AND object_id = OBJECT_ID('deleted_sales_archive'))
    CREATE NONCLUSTERED INDEX IX_deleted_sales_archive_invoice ON deleted_sales_archive (invoice_number);
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_deleted_sales_archive_deleted_at' AND object_id = OBJECT_ID('deleted_sales_archive'))
    CREATE NONCLUSTERED INDEX IX_deleted_sales_archive_deleted_at ON deleted_sales_archive (deleted_at DESC);

  -- 3. Suppliers
  IF OBJECT_ID('suppliers', 'U') IS NULL
  CREATE TABLE suppliers (
    id NVARCHAR(64) PRIMARY KEY,
    name NVARCHAR(200) NOT NULL,
    phone NVARCHAR(50) NOT NULL,
    email NVARCHAR(255),
    address NVARCHAR(500) NOT NULL,
    balance DECIMAL(18,2) NOT NULL DEFAULT 0,
    notes NVARCHAR(1000),
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  -- 4. Products
  IF OBJECT_ID('products', 'U') IS NULL
  CREATE TABLE products (
      id NVARCHAR(64) PRIMARY KEY,
      name NVARCHAR(200) NOT NULL,
      barcode NVARCHAR(100) NULL,
      category NVARCHAR(100) NULL,
      fulfillment_type NVARCHAR(20) NOT NULL DEFAULT 'on_demand',
      unit NVARCHAR(50) NULL,
      purchase_price DECIMAL(18,2) NOT NULL DEFAULT 0,
      sale_price DECIMAL(18,2) NOT NULL DEFAULT 0,
      discount DECIMAL(18,2) NOT NULL DEFAULT 0,
      tax DECIMAL(18,2) NOT NULL DEFAULT 0,
      quantity DECIMAL(18,2) NOT NULL DEFAULT 0,
      min_quantity DECIMAL(18,2) NOT NULL DEFAULT 0,
      image NVARCHAR(MAX),
      description NVARCHAR(1000),
      created_at NVARCHAR(40) NOT NULL,
      updated_at NVARCHAR(40) NOT NULL
    );
  
  -- Remove standard UNIQUE constraint on products.barcode if it exists first, to allow altering column
  DECLARE @ConstraintName NVARCHAR(256);
  SELECT TOP 1 @ConstraintName = name
  FROM sys.objects
  WHERE type = 'UQ' AND parent_object_id = OBJECT_ID('products');
  IF @ConstraintName IS NOT NULL
  BEGIN
      EXEC('ALTER TABLE products DROP CONSTRAINT ' + @ConstraintName);
  END

  -- Remove index if it already exists first, to allow altering column
  IF EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_products_barcode' AND object_id = OBJECT_ID('products'))
  BEGIN
      DROP INDEX UX_products_barcode ON products;
  END

  -- Alter columns safely
  ALTER TABLE products ALTER COLUMN category NVARCHAR(100) NULL;
  ALTER TABLE products ALTER COLUMN unit NVARCHAR(50) NULL;
  ALTER TABLE products ALTER COLUMN barcode NVARCHAR(100) NULL;
  IF COL_LENGTH('products', 'is_vehicle') IS NULL ALTER TABLE products ADD is_vehicle BIT NOT NULL DEFAULT 0;
  IF COL_LENGTH('products', 'chassis_number') IS NULL ALTER TABLE products ADD chassis_number NVARCHAR(100) NULL;
  IF COL_LENGTH('products', 'motor_number') IS NULL ALTER TABLE products ADD motor_number NVARCHAR(100) NULL;
  IF COL_LENGTH('products', 'model_year') IS NULL ALTER TABLE products ADD model_year NVARCHAR(20) NULL;
  IF COL_LENGTH('products', 'plate_number') IS NULL ALTER TABLE products ADD plate_number NVARCHAR(50) NULL;
  IF COL_LENGTH('products', 'vehicle_notes') IS NULL ALTER TABLE products ADD vehicle_notes NVARCHAR(500) NULL;

  -- Create filtered unique index (only if it doesn't already exist)
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'UX_products_barcode' AND object_id = OBJECT_ID('products'))
  BEGIN
      CREATE UNIQUE NONCLUSTERED INDEX UX_products_barcode ON products(barcode) WHERE barcode IS NOT NULL;
  END

  -- 5. Sales
  IF OBJECT_ID('sales', 'U') IS NULL
  CREATE TABLE sales (
    id NVARCHAR(64) PRIMARY KEY,
    invoice_number NVARCHAR(100) NOT NULL UNIQUE,
    customer_id NVARCHAR(64) NOT NULL,
    customer_name NVARCHAR(200) NOT NULL,
    total DECIMAL(18,2) NOT NULL,
    paid DECIMAL(18,2) NOT NULL DEFAULT 0,
    remaining DECIMAL(18,2) NOT NULL,
    status NVARCHAR(30) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    version INT NOT NULL DEFAULT 1,
    locked BIT NOT NULL DEFAULT 0,
    last_edited_by NVARCHAR(200),
    last_edited_at NVARCHAR(40),
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('sales', 'subtotal') IS NULL ALTER TABLE sales ADD subtotal DECIMAL(18,2);
  IF COL_LENGTH('sales', 'discount') IS NULL ALTER TABLE sales ADD discount DECIMAL(18,2);
  IF COL_LENGTH('sales', 'tax') IS NULL ALTER TABLE sales ADD tax DECIMAL(18,2);
  IF COL_LENGTH('sales', 'notes') IS NULL ALTER TABLE sales ADD notes NVARCHAR(MAX);
  IF COL_LENGTH('sales', 'collection_note') IS NULL ALTER TABLE sales ADD collection_note NVARCHAR(500) NULL;
  IF COL_LENGTH('sales', 'payment_method') IS NULL ALTER TABLE sales ADD payment_method NVARCHAR(30);
  IF COL_LENGTH('sales', 'manual_invoice_ref') IS NULL ALTER TABLE sales ADD manual_invoice_ref NVARCHAR(100);
  IF COL_LENGTH('sales', 'sales_rep_id') IS NULL ALTER TABLE sales ADD sales_rep_id NVARCHAR(64);
  IF COL_LENGTH('sales', 'sales_rep_name') IS NULL ALTER TABLE sales ADD sales_rep_name NVARCHAR(200);
  IF COL_LENGTH('sales', 'commission_rate') IS NULL ALTER TABLE sales ADD commission_rate DECIMAL(18,2);
  IF COL_LENGTH('sales', 'commission_amount') IS NULL ALTER TABLE sales ADD commission_amount DECIMAL(18,2);
  IF COL_LENGTH('sales', 'installment_months') IS NULL ALTER TABLE sales ADD installment_months INT;
  IF COL_LENGTH('sales', 'installment_start_date') IS NULL ALTER TABLE sales ADD installment_start_date NVARCHAR(50);
  IF COL_LENGTH('sales', 'upfront_amount') IS NULL ALTER TABLE sales ADD upfront_amount DECIMAL(18,2);
  IF COL_LENGTH('sales', 'monthly_installment_amount') IS NULL ALTER TABLE sales ADD monthly_installment_amount DECIMAL(18,2);

  BEGIN TRY
    IF COL_LENGTH('sales', 'notes') IS NOT NULL ALTER TABLE sales ALTER COLUMN notes NVARCHAR(MAX);
    IF COL_LENGTH('sales', 'customer_name') IS NOT NULL ALTER TABLE sales ALTER COLUMN customer_name NVARCHAR(MAX);
    IF COL_LENGTH('sales', 'date') IS NOT NULL ALTER TABLE sales ALTER COLUMN date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('sales', 'installment_start_date') IS NOT NULL ALTER TABLE sales ALTER COLUMN installment_start_date NVARCHAR(50) NULL;
  END TRY
  BEGIN CATCH
    PRINT 'Skipping sales column alter during startup migration';
  END CATCH;

  -- 6. Sale Items
  IF OBJECT_ID('sale_items', 'U') IS NULL
  CREATE TABLE sale_items (
    id NVARCHAR(64) PRIMARY KEY,
    sale_id NVARCHAR(64) NOT NULL,
    product_id NVARCHAR(64) NOT NULL,
    product_name NVARCHAR(200) NOT NULL,
    barcode NVARCHAR(100) NULL,
    quantity DECIMAL(18,2) NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL,
    discount DECIMAL(18,2) NOT NULL,
    tax DECIMAL(18,2) NOT NULL,
    total DECIMAL(18,2) NOT NULL
  );

  -- 6b. Sale Guarantors (Contract-level guarantors + immutable replacement history)
  IF OBJECT_ID('sale_guarantors', 'U') IS NULL
  CREATE TABLE sale_guarantors (
    id NVARCHAR(64) PRIMARY KEY,
    sale_id NVARCHAR(64) NOT NULL,
    slot INT NOT NULL DEFAULT 1,
    name NVARCHAR(200) NOT NULL,
    phone NVARCHAR(50),
    national_id NVARCHAR(50),
    address NVARCHAR(500),
    relationship NVARCHAR(100),
    status NVARCHAR(20) NOT NULL DEFAULT 'active',
    replaced_at NVARCHAR(40) NULL,
    replaced_by NVARCHAR(200) NULL,
    replace_reason NVARCHAR(500) NULL,
    remaining_at_replace DECIMAL(18,2) NULL,
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'idx_sale_guarantors_sale_id' AND object_id = OBJECT_ID('sale_guarantors'))
    CREATE INDEX idx_sale_guarantors_sale_id ON sale_guarantors (sale_id, status, slot);
  IF COL_LENGTH('sale_items', 'unit_cost') IS NULL ALTER TABLE sale_items ADD unit_cost DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('sale_items', 'fulfillment_type') IS NULL ALTER TABLE sale_items ADD fulfillment_type NVARCHAR(20) NULL DEFAULT 'on_demand';
  IF COL_LENGTH('sale_items', 'is_vehicle') IS NULL ALTER TABLE sale_items ADD is_vehicle BIT NOT NULL DEFAULT 0;
  IF COL_LENGTH('sale_items', 'chassis_number') IS NULL ALTER TABLE sale_items ADD chassis_number NVARCHAR(100) NULL;
  IF COL_LENGTH('sale_items', 'motor_number') IS NULL ALTER TABLE sale_items ADD motor_number NVARCHAR(100) NULL;
  IF COL_LENGTH('sale_items', 'model_year') IS NULL ALTER TABLE sale_items ADD model_year NVARCHAR(20) NULL;
  IF COL_LENGTH('sale_items', 'plate_number') IS NULL ALTER TABLE sale_items ADD plate_number NVARCHAR(50) NULL;
  IF COL_LENGTH('sale_items', 'vehicle_notes') IS NULL ALTER TABLE sale_items ADD vehicle_notes NVARCHAR(500) NULL;
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sale_items_chassis' AND object_id = OBJECT_ID('sale_items'))
    EXEC(N'SET QUOTED_IDENTIFIER ON; CREATE NONCLUSTERED INDEX IX_sale_items_chassis ON sale_items (chassis_number) WHERE chassis_number IS NOT NULL');
  IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sale_items_motor' AND object_id = OBJECT_ID('sale_items'))
    EXEC(N'SET QUOTED_IDENTIFIER ON; CREATE NONCLUSTERED INDEX IX_sale_items_motor ON sale_items (motor_number) WHERE motor_number IS NOT NULL');
  IF COL_LENGTH('sale_items', 'product_name') IS NOT NULL ALTER TABLE sale_items ALTER COLUMN product_name NVARCHAR(MAX);

  IF COL_LENGTH('sale_items', 'barcode') IS NOT NULL ALTER TABLE sale_items ALTER COLUMN barcode NVARCHAR(100) NULL;

  -- 7. Purchases
  IF OBJECT_ID('purchases', 'U') IS NULL
  CREATE TABLE purchases (
    id NVARCHAR(64) PRIMARY KEY,
    invoice_number NVARCHAR(100) NOT NULL UNIQUE,
    supplier_id NVARCHAR(64) NOT NULL,
    supplier_name NVARCHAR(200) NOT NULL,
    subtotal DECIMAL(18,2) NOT NULL,
    discount DECIMAL(18,2) NOT NULL DEFAULT 0,
    tax DECIMAL(18,2) NOT NULL DEFAULT 0,
    total DECIMAL(18,2) NOT NULL,
    paid DECIMAL(18,2) NOT NULL DEFAULT 0,
    remaining DECIMAL(18,2) NOT NULL,
    status NVARCHAR(30) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    notes NVARCHAR(1000),
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  -- 8. Purchase Items
  IF OBJECT_ID('purchase_items', 'U') IS NULL
  CREATE TABLE purchase_items (
    id NVARCHAR(64) PRIMARY KEY,
    purchase_id NVARCHAR(64) NOT NULL,
    product_id NVARCHAR(64) NOT NULL,
    product_name NVARCHAR(200) NOT NULL,
    barcode NVARCHAR(100) NULL,
    quantity DECIMAL(18,2) NOT NULL,
    unit_price DECIMAL(18,2) NOT NULL,
    discount DECIMAL(18,2) NOT NULL,
    tax DECIMAL(18,2) NOT NULL,
    total DECIMAL(18,2) NOT NULL
  );

  IF COL_LENGTH('purchase_items', 'barcode') IS NOT NULL ALTER TABLE purchase_items ALTER COLUMN barcode NVARCHAR(100) NULL;

  -- 9. Installment Schedules
  IF OBJECT_ID('installment_schedules', 'U') IS NULL
  CREATE TABLE installment_schedules (
    id NVARCHAR(64) PRIMARY KEY,
    sale_id NVARCHAR(64) NOT NULL,
    month_index INT NOT NULL,
    due_date NVARCHAR(50) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    paid_amount DECIMAL(18,2) NOT NULL DEFAULT 0,
    status NVARCHAR(30) NOT NULL,
    paid_at NVARCHAR(50) NULL,
    deferred BIT NOT NULL DEFAULT 0,
    deferred_at NVARCHAR(50) NULL,
    notes NVARCHAR(255) NULL
  );

  -- Upgrade older installment_schedules tables (must run AFTER the CREATE above)
  IF COL_LENGTH('installment_schedules', 'paid_at') IS NULL ALTER TABLE installment_schedules ADD paid_at NVARCHAR(50) NULL;
  IF COL_LENGTH('installment_schedules', 'deferred') IS NULL ALTER TABLE installment_schedules ADD deferred BIT NOT NULL DEFAULT 0;
  IF COL_LENGTH('installment_schedules', 'deferred_at') IS NULL ALTER TABLE installment_schedules ADD deferred_at NVARCHAR(50) NULL;
  IF COL_LENGTH('installment_schedules', 'notes') IS NULL ALTER TABLE installment_schedules ADD notes NVARCHAR(255) NULL;

  -- 10. Payments
  IF OBJECT_ID('payments', 'U') IS NULL
  CREATE TABLE payments (
    id NVARCHAR(64) PRIMARY KEY,
    type NVARCHAR(10) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    sale_id NVARCHAR(64) NULL,
    installment_id NVARCHAR(64) NULL,
    description NVARCHAR(600) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    receipt_number NVARCHAR(100) NOT NULL UNIQUE,
    status NVARCHAR(20) NOT NULL DEFAULT 'posted',
    void_ref NVARCHAR(64) NULL,
    approved_by NVARCHAR(200) NULL,
    channel NVARCHAR(30) NULL,
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('payments', 'reference_id') IS NULL ALTER TABLE payments ADD reference_id NVARCHAR(64);
  IF COL_LENGTH('payments', 'reference_type') IS NULL ALTER TABLE payments ADD reference_type NVARCHAR(30);
  IF COL_LENGTH('payments', 'customer_id') IS NULL ALTER TABLE payments ADD customer_id NVARCHAR(64);
  IF COL_LENGTH('payments', 'supplier_id') IS NULL ALTER TABLE payments ADD supplier_id NVARCHAR(64);
  IF COL_LENGTH('payments', 'invoice_number') IS NULL ALTER TABLE payments ADD invoice_number NVARCHAR(100);
  IF COL_LENGTH('payments', 'affects_customer_balance') IS NULL ALTER TABLE payments ADD affects_customer_balance BIT;

  -- 11. Expenses
  IF OBJECT_ID('expenses', 'U') IS NULL
  CREATE TABLE expenses (
    id NVARCHAR(64) PRIMARY KEY,
    category NVARCHAR(100) NOT NULL,
    description NVARCHAR(600) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    receipt NVARCHAR(MAX),
    cost_center NVARCHAR(20) NOT NULL DEFAULT 'financing',
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('expenses', 'cost_center') IS NULL
    ALTER TABLE expenses ADD cost_center NVARCHAR(20) NOT NULL CONSTRAINT DF_expenses_cost_center DEFAULT 'financing';

  -- 12. Settings (singleton table enforced by PK + CHECK id = 1)
  IF OBJECT_ID('settings', 'U') IS NULL
  CREATE TABLE settings (
    id INT NOT NULL DEFAULT 1 PRIMARY KEY CHECK (id = 1),
    company_name NVARCHAR(200) NOT NULL,
    company_address NVARCHAR(500) NOT NULL,
    company_phone NVARCHAR(50) NOT NULL,
    company_email NVARCHAR(255) NOT NULL,
    tax_rate DECIMAL(18,2) NOT NULL DEFAULT 0,
    currency NVARCHAR(50) NOT NULL DEFAULT N'جنيه',
    baseline_capital DECIMAL(18,2) NOT NULL DEFAULT 0,
    invoice_prefix NVARCHAR(50) NOT NULL DEFAULT 'INV',
    invoice_footer NVARCHAR(1000),
    starting_cash_balance DECIMAL(18,2) NOT NULL DEFAULT 0,
    starting_receivables DECIMAL(18,2) NOT NULL DEFAULT 0,
    starting_payables DECIMAL(18,2) NOT NULL DEFAULT 0,
    starting_inventory_value DECIMAL(18,2) NOT NULL DEFAULT 0,
    whatsapp_config_json NVARCHAR(MAX) NULL,
    role_permissions_json NVARCHAR(MAX) NULL,
    payment_channels_json NVARCHAR(MAX) NULL,
    telegram_config_json NVARCHAR(MAX) NULL,
    ai_config_json NVARCHAR(MAX) NULL
  );

  IF COL_LENGTH('settings', 'id') IS NULL
  BEGIN
    ;WITH settings_dedup AS (
      SELECT *, ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS rn FROM settings
    )
    DELETE FROM settings_dedup WHERE rn > 1;
    ALTER TABLE settings ADD id INT NOT NULL CONSTRAINT DF_settings_id DEFAULT 1;
  END;
  IF NOT EXISTS (
    SELECT 1 FROM sys.key_constraints WHERE parent_object_id = OBJECT_ID('settings') AND type = 'PK'
  )
    EXEC(N'ALTER TABLE settings ADD CONSTRAINT PK_settings_singleton PRIMARY KEY (id)');
  IF NOT EXISTS (
    SELECT 1 FROM sys.check_constraints
    WHERE parent_object_id = OBJECT_ID('settings')
      AND (name = 'CK_settings_singleton' OR definition LIKE '%[[]id]=(1)%')
  )
    EXEC(N'ALTER TABLE settings ADD CONSTRAINT CK_settings_singleton CHECK (id = 1)');

  -- Repair legacy mojibake default constraint on settings.currency if present
  DECLARE @currencyDefName SYSNAME;
  SELECT @currencyDefName = dc.name
  FROM sys.default_constraints dc
  INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
  WHERE dc.parent_object_id = OBJECT_ID('settings')
    AND c.name = 'currency'
    AND dc.definition NOT LIKE N'%جنيه%';
  IF @currencyDefName IS NOT NULL
  BEGIN
    DECLARE @dropCurrencyDefSql NVARCHAR(MAX) = N'ALTER TABLE settings DROP CONSTRAINT ' + QUOTENAME(@currencyDefName);
    EXEC sp_executesql @dropCurrencyDefSql;
    IF NOT EXISTS (
      SELECT 1 FROM sys.default_constraints dc
      INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
      WHERE dc.parent_object_id = OBJECT_ID('settings') AND c.name = 'currency'
    )
      EXEC(N'ALTER TABLE settings ADD CONSTRAINT DF_settings_currency DEFAULT N''جنيه'' FOR currency');
  END;
  UPDATE settings SET currency = N'جنيه' WHERE currency LIKE N'%ط·%' OR currency LIKE N'%ط§%';

  -- Replace legacy 8,500,000 default constraint on settings.baseline_capital with 0
  DECLARE @baselineDefName SYSNAME;
  SELECT @baselineDefName = dc.name
  FROM sys.default_constraints dc
  INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
  WHERE dc.parent_object_id = OBJECT_ID('settings')
    AND c.name = 'baseline_capital'
    AND dc.definition LIKE '%8500000%';
  IF @baselineDefName IS NOT NULL
  BEGIN
    DECLARE @dropBaselineDefSql NVARCHAR(MAX) = N'ALTER TABLE settings DROP CONSTRAINT ' + QUOTENAME(@baselineDefName);
    EXEC sp_executesql @dropBaselineDefSql;
    IF NOT EXISTS (
      SELECT 1 FROM sys.default_constraints dc
      INNER JOIN sys.columns c ON c.object_id = dc.parent_object_id AND c.column_id = dc.parent_column_id
      WHERE dc.parent_object_id = OBJECT_ID('settings') AND c.name = 'baseline_capital'
    )
      EXEC(N'ALTER TABLE settings ADD CONSTRAINT DF_settings_baseline_capital DEFAULT 0 FOR baseline_capital');
  END;

  IF COL_LENGTH('settings', 'starting_cash_balance') IS NULL
    ALTER TABLE settings ADD starting_cash_balance DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('settings', 'starting_receivables') IS NULL
    ALTER TABLE settings ADD starting_receivables DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('settings', 'starting_payables') IS NULL
    ALTER TABLE settings ADD starting_payables DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('settings', 'starting_inventory_value') IS NULL
    ALTER TABLE settings ADD starting_inventory_value DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('settings', 'whatsapp_config_json') IS NULL
    ALTER TABLE settings ADD whatsapp_config_json NVARCHAR(MAX) NULL;
  IF COL_LENGTH('settings', 'role_permissions_json') IS NULL
    ALTER TABLE settings ADD role_permissions_json NVARCHAR(MAX) NULL;
  IF COL_LENGTH('settings', 'payment_channels_json') IS NULL
    ALTER TABLE settings ADD payment_channels_json NVARCHAR(MAX) NULL;
  IF COL_LENGTH('settings', 'telegram_config_json') IS NULL
    ALTER TABLE settings ADD telegram_config_json NVARCHAR(MAX) NULL;
  IF COL_LENGTH('settings', 'ai_config_json') IS NULL
    ALTER TABLE settings ADD ai_config_json NVARCHAR(MAX) NULL;

  -- 13. Notifications
  IF OBJECT_ID('notifications', 'U') IS NULL
  CREATE TABLE notifications (
    id NVARCHAR(64) PRIMARY KEY,
    type NVARCHAR(20) NOT NULL,
    title NVARCHAR(200) NOT NULL,
    message NVARCHAR(1000) NOT NULL,
    is_read BIT NOT NULL DEFAULT 0,
    created_at NVARCHAR(40) NOT NULL
  );

  -- 14. Sales Reps
  IF OBJECT_ID('sales_reps', 'U') IS NULL
  CREATE TABLE sales_reps (
      id NVARCHAR(64) PRIMARY KEY,
      name NVARCHAR(200) NOT NULL,
      phone NVARCHAR(50) NOT NULL,
      email NVARCHAR(255),
      address NVARCHAR(500) NULL,
      area NVARCHAR(100) NULL,
      target DECIMAL(18,2) NOT NULL DEFAULT 0,
      achieved DECIMAL(18,2) NOT NULL DEFAULT 0,
      commission DECIMAL(18,2) NOT NULL DEFAULT 0,
      is_active BIT NOT NULL DEFAULT 1,
      created_at NVARCHAR(40) NOT NULL
    );

  IF COL_LENGTH('sales_reps', 'address') IS NOT NULL ALTER TABLE sales_reps ALTER COLUMN address NVARCHAR(500) NULL;
  IF COL_LENGTH('sales_reps', 'area') IS NOT NULL ALTER TABLE sales_reps ALTER COLUMN area NVARCHAR(100) NULL;

  -- 15. Shareholders
  IF OBJECT_ID('shareholders', 'U') IS NULL
  CREATE TABLE shareholders (
    id NVARCHAR(64) PRIMARY KEY,
    name NVARCHAR(200) NOT NULL,
    phone NVARCHAR(50) NOT NULL,
    share_percentage DECIMAL(18,2) NOT NULL,
    management_fee_percentage DECIMAL(18,2) DEFAULT 0,
    capital DECIMAL(18,2) NOT NULL DEFAULT 0,
    current_balance DECIMAL(18,2) NOT NULL DEFAULT 0,
    joined_date NVARCHAR(40) NULL,
    is_founder BIT NOT NULL DEFAULT 0,
    include_warehouse_profit BIT NOT NULL DEFAULT 0,
    payout_preference NVARCHAR(20) NOT NULL DEFAULT 'capitalize',
    payout_cycle_months INT NOT NULL DEFAULT 1,
    payout_notice_days INT NOT NULL DEFAULT 15,
    next_payout_date NVARCHAR(40) NULL,
    requested_payout_amount DECIMAL(18,2) NULL,
    notes NVARCHAR(1000),
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('shareholders', 'joined_date') IS NULL ALTER TABLE shareholders ADD joined_date NVARCHAR(40) NULL;
  IF COL_LENGTH('shareholders', 'is_founder') IS NULL ALTER TABLE shareholders ADD is_founder BIT NOT NULL DEFAULT 0;
  IF COL_LENGTH('shareholders', 'include_warehouse_profit') IS NULL ALTER TABLE shareholders ADD include_warehouse_profit BIT NOT NULL DEFAULT 0;
  IF COL_LENGTH('shareholders', 'payout_preference') IS NULL ALTER TABLE shareholders ADD payout_preference NVARCHAR(20) NOT NULL DEFAULT 'capitalize';
  IF COL_LENGTH('shareholders', 'payout_cycle_months') IS NULL ALTER TABLE shareholders ADD payout_cycle_months INT NOT NULL DEFAULT 1;
  IF COL_LENGTH('shareholders', 'payout_notice_days') IS NULL ALTER TABLE shareholders ADD payout_notice_days INT NOT NULL DEFAULT 15;
  IF COL_LENGTH('shareholders', 'next_payout_date') IS NULL ALTER TABLE shareholders ADD next_payout_date NVARCHAR(40) NULL;
  IF COL_LENGTH('shareholders', 'requested_payout_amount') IS NULL ALTER TABLE shareholders ADD requested_payout_amount DECIMAL(18,2) NULL;

  -- Idempotency keys table to prevent duplicate financial POST executions on retries/double-clicks
  IF OBJECT_ID('idempotency_keys', 'U') IS NULL
  CREATE TABLE idempotency_keys (
    idempotency_key NVARCHAR(128) NOT NULL,
    method NVARCHAR(10) NOT NULL,
    path NVARCHAR(255) NOT NULL,
    user_id NVARCHAR(64) NOT NULL,
    status_code INT NULL,
    response_body NVARCHAR(MAX) NULL,
    created_at DATETIME2 NOT NULL DEFAULT GETUTCDATE(),
    CONSTRAINT PK_idempotency_keys PRIMARY KEY (idempotency_key, method, path, user_id)
  );

  -- 16. Shareholder Transactions
  IF OBJECT_ID('shareholder_transactions', 'U') IS NULL
  CREATE TABLE shareholder_transactions (
    id NVARCHAR(64) PRIMARY KEY,
    shareholder_id NVARCHAR(64) NOT NULL,
    shareholder_name NVARCHAR(200) NOT NULL,
    type NVARCHAR(50) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    description NVARCHAR(600) NOT NULL,
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  -- 17. Collection Tasks
  IF OBJECT_ID('collection_tasks', 'U') IS NULL
  CREATE TABLE collection_tasks (
    id NVARCHAR(64) PRIMARY KEY,
    customer_id NVARCHAR(64) NOT NULL,
    customer_name NVARCHAR(200) NOT NULL,
    sale_id NVARCHAR(64) NOT NULL,
    installment_id NVARCHAR(64) NOT NULL,
    due_date NVARCHAR(50) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    status NVARCHAR(30) NOT NULL,
    assigned_to_user_id NVARCHAR(64),
    assigned_to_name NVARCHAR(200),
    visit_notes NVARCHAR(1000),
    visit_result NVARCHAR(1000),
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  -- 18. Audit Log
  IF OBJECT_ID('audit_log', 'U') IS NULL
  CREATE TABLE audit_log (
    id NVARCHAR(64) PRIMARY KEY,
    action NVARCHAR(100) NOT NULL,
    entity_type NVARCHAR(50) NOT NULL,
    entity_id NVARCHAR(64) NOT NULL,
    payload NVARCHAR(MAX) NULL,
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL
  );

  -- 19. Closing Periods
  IF OBJECT_ID('closing_periods', 'U') IS NULL
  CREATE TABLE closing_periods (
    id NVARCHAR(64) PRIMARY KEY,
    period_type NVARCHAR(20) NOT NULL,
    period_date NVARCHAR(50) NOT NULL,
    status NVARCHAR(20) NOT NULL,
    closed_by NVARCHAR(200) NULL,
    closed_at NVARCHAR(40) NULL,
    notes NVARCHAR(1000) NULL
  );

  -- 20. Reschedule Requests
  IF OBJECT_ID('reschedule_requests', 'U') IS NULL
  CREATE TABLE reschedule_requests (
    id NVARCHAR(64) PRIMARY KEY,
    sale_id NVARCHAR(64) NOT NULL,
    customer_id NVARCHAR(64) NOT NULL,
    reason NVARCHAR(1000) NOT NULL,
    status NVARCHAR(20) NOT NULL,
    old_installment_months INT NOT NULL,
    new_installment_months INT NOT NULL,
    paid_before_reschedule DECIMAL(18,2) NOT NULL DEFAULT 0,
    extra_interest_amount DECIMAL(18,2) NOT NULL DEFAULT 0,
    requested_by NVARCHAR(200) NOT NULL,
    requested_at NVARCHAR(40) NOT NULL,
    reviewed_by NVARCHAR(200) NULL,
    reviewed_at NVARCHAR(40) NULL
  );

  IF COL_LENGTH('reschedule_requests', 'paid_before_reschedule') IS NULL ALTER TABLE reschedule_requests ADD paid_before_reschedule DECIMAL(18,2) NOT NULL DEFAULT 0;
  IF COL_LENGTH('reschedule_requests', 'extra_interest_amount') IS NULL ALTER TABLE reschedule_requests ADD extra_interest_amount DECIMAL(18,2) NOT NULL DEFAULT 0;

  -- 21. Historical Archives (Day 5 Database Integrity)
  IF OBJECT_ID('collection_tasks_archive', 'U') IS NULL
  CREATE TABLE collection_tasks_archive (
    id NVARCHAR(64) PRIMARY KEY,
    customer_id NVARCHAR(64) NOT NULL,
    customer_name NVARCHAR(200) NOT NULL,
    sale_id NVARCHAR(64) NOT NULL,
    installment_id NVARCHAR(64) NOT NULL,
    due_date NVARCHAR(50) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    status NVARCHAR(30) NOT NULL,
    assigned_to_user_id NVARCHAR(64),
    assigned_to_name NVARCHAR(200),
    visit_notes NVARCHAR(1000),
    visit_result NVARCHAR(1000),
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  IF OBJECT_ID('payments_archive', 'U') IS NULL
  CREATE TABLE payments_archive (
    id NVARCHAR(64) PRIMARY KEY,
    type NVARCHAR(10) NOT NULL,
    amount DECIMAL(18,2) NOT NULL,
    sale_id NVARCHAR(64) NULL,
    installment_id NVARCHAR(64) NULL,
    description NVARCHAR(600) NOT NULL,
    date NVARCHAR(50) NOT NULL,
    receipt_number NVARCHAR(100) NOT NULL,
    status NVARCHAR(20) NOT NULL,
    void_ref NVARCHAR(64) NULL,
    approved_by NVARCHAR(200) NULL,
    channel NVARCHAR(30) NULL,
    created_by NVARCHAR(200) NOT NULL,
    created_at NVARCHAR(40) NOT NULL,
    reference_id NVARCHAR(64),
    reference_type NVARCHAR(30),
    customer_id NVARCHAR(64),
    supplier_id NVARCHAR(64),
    invoice_number NVARCHAR(100),
    affects_customer_balance BIT
  );

  -- 22. Document Templates (Legal & Invoice Print Templates)
  IF OBJECT_ID('document_templates', 'U') IS NULL
  CREATE TABLE document_templates (
    id NVARCHAR(64) PRIMARY KEY,
    template_key NVARCHAR(64) NULL,
    name NVARCHAR(200) NOT NULL,
    description NVARCHAR(500) NULL,
    html_content NVARCHAR(MAX) NOT NULL DEFAULT N'',
    page_size NVARCHAR(20) NOT NULL DEFAULT 'A4',
    is_builtin BIT NOT NULL DEFAULT 0,
    is_active BIT NOT NULL DEFAULT 1,
    default_checked BIT NOT NULL DEFAULT 1,
    repeat_for_signatories BIT NOT NULL DEFAULT 0,
    customer_copies INT NOT NULL DEFAULT 1,
    guarantor_copies INT NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 100,
    created_at NVARCHAR(40) NOT NULL,
    updated_at NVARCHAR(40) NOT NULL
  );

  IF COL_LENGTH('document_templates', 'customer_copies') IS NULL
    ALTER TABLE document_templates ADD customer_copies INT NOT NULL CONSTRAINT DF_doc_tpl_cust_copies DEFAULT 1;
  IF COL_LENGTH('document_templates', 'guarantor_copies') IS NULL
    ALTER TABLE document_templates ADD guarantor_copies INT NOT NULL CONSTRAINT DF_doc_tpl_guar_copies DEFAULT 1;

  -- Widen any legacy NVARCHAR(20) date columns on existing databases
  BEGIN TRY
    IF COL_LENGTH('purchases', 'date') IS NOT NULL ALTER TABLE purchases ALTER COLUMN date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('installment_schedules', 'due_date') IS NOT NULL ALTER TABLE installment_schedules ALTER COLUMN due_date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('payments', 'date') IS NOT NULL ALTER TABLE payments ALTER COLUMN date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('expenses', 'date') IS NOT NULL ALTER TABLE expenses ALTER COLUMN date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('shareholder_transactions', 'date') IS NOT NULL ALTER TABLE shareholder_transactions ALTER COLUMN date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('collection_tasks', 'due_date') IS NOT NULL ALTER TABLE collection_tasks ALTER COLUMN due_date NVARCHAR(50) NOT NULL;
    IF COL_LENGTH('closing_periods', 'period_date') IS NOT NULL ALTER TABLE closing_periods ALTER COLUMN period_date NVARCHAR(50) NOT NULL;
  END TRY
  BEGIN CATCH
    PRINT 'Skipping date column alters during startup migration';
  END CATCH;
  `);


  // Performance indexes for collection statement and common lookups.
  try {
    await db.run(`
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_installment_schedules_due_status_sale' AND object_id = OBJECT_ID('installment_schedules'))
        CREATE NONCLUSTERED INDEX IX_installment_schedules_due_status_sale
        ON installment_schedules (due_date, status, sale_id)
        INCLUDE (month_index, amount, paid_amount, paid_at);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_installment_schedules_sale_status_paid' AND object_id = OBJECT_ID('installment_schedules'))
        CREATE NONCLUSTERED INDEX IX_installment_schedules_sale_status_paid
        ON installment_schedules (sale_id, status)
        INCLUDE (paid_at, due_date, amount, paid_amount);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sales_collection_filters' AND object_id = OBJECT_ID('sales'))
        CREATE NONCLUSTERED INDEX IX_sales_collection_filters
        ON sales (status, sales_rep_id, customer_id, created_at)
        INCLUDE (invoice_number, customer_name, total, paid, remaining, date, payment_method, sales_rep_name);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sales_invoice_customer_name' AND object_id = OBJECT_ID('sales'))
        CREATE NONCLUSTERED INDEX IX_sales_invoice_customer_name
        ON sales (invoice_number, customer_id, sales_rep_id)
        INCLUDE (customer_name, status, created_at);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sales_created_at_lookup' AND object_id = OBJECT_ID('sales'))
        CREATE NONCLUSTERED INDEX IX_sales_created_at_lookup
        ON sales (created_at DESC)
        INCLUDE (invoice_number, customer_id, customer_name, total, paid, remaining, status, date, payment_method, sales_rep_id, sales_rep_name);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_sale_status_date' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_sale_status_date
        ON payments (sale_id, status, date DESC);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_receipt_number' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_receipt_number
        ON payments (receipt_number);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_installment_status_type' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_installment_status_type
        ON payments (installment_id, status, type)
        INCLUDE (amount, date, affects_customer_balance);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_customer_status_type' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_customer_status_type
        ON payments (customer_id, status, type)
        INCLUDE (amount, date);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_status_type_date' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_status_type_date
        ON payments (status, type, date DESC)
        INCLUDE (amount, sale_id, reference_type, reference_id, created_by, affects_customer_balance);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_expenses_date' AND object_id = OBJECT_ID('expenses'))
        CREATE NONCLUSTERED INDEX IX_expenses_date
        ON expenses (date DESC)
        INCLUDE (amount, category, created_by);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_ref_type_id' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_ref_type_id
        ON payments (reference_type, reference_id)
        INCLUDE (channel, status, created_at, amount, type);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_payments_created_at' AND object_id = OBJECT_ID('payments'))
        CREATE NONCLUSTERED INDEX IX_payments_created_at
        ON payments (created_at DESC);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_notifications_created_at' AND object_id = OBJECT_ID('notifications'))
        CREATE NONCLUSTERED INDEX IX_notifications_created_at
        ON notifications (created_at DESC);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_customers_phone' AND object_id = OBJECT_ID('customers'))
        CREATE NONCLUSTERED INDEX IX_customers_phone
        ON customers (phone);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_customers_national_id' AND object_id = OBJECT_ID('customers'))
        CREATE NONCLUSTERED INDEX IX_customers_national_id
        ON customers (national_id);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_purchases_created_at' AND object_id = OBJECT_ID('purchases'))
        CREATE NONCLUSTERED INDEX IX_purchases_created_at
        ON purchases (created_at DESC);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_shareholder_tx_sh_type' AND object_id = OBJECT_ID('shareholder_transactions'))
        CREATE NONCLUSTERED INDEX IX_shareholder_tx_sh_type
        ON shareholder_transactions (shareholder_id, type)
        INCLUDE (amount, date);

      -- Covering index for sale_items queries
      IF EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sale_items_sale_id' AND object_id = OBJECT_ID('sale_items'))
        DROP INDEX IX_sale_items_sale_id ON sale_items;
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sale_items_sale_id_covering' AND object_id = OBJECT_ID('sale_items'))
        CREATE NONCLUSTERED INDEX IX_sale_items_sale_id_covering
        ON sale_items (sale_id)
        INCLUDE (product_id, product_name, barcode, quantity, unit_price, unit_cost, discount, tax, total);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_installment_schedules_sale_month' AND object_id = OBJECT_ID('installment_schedules'))
        CREATE NONCLUSTERED INDEX IX_installment_schedules_sale_month
        ON installment_schedules (sale_id, month_index)
        INCLUDE (due_date, amount, paid_amount, status, paid_at);

      -- Covering index for purchase_items queries
      IF EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_purchase_items_purchase_id' AND object_id = OBJECT_ID('purchase_items'))
        DROP INDEX IX_purchase_items_purchase_id ON purchase_items;
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_purchase_items_purchase_id_covering' AND object_id = OBJECT_ID('purchase_items'))
        CREATE NONCLUSTERED INDEX IX_purchase_items_purchase_id_covering
        ON purchase_items (purchase_id)
        INCLUDE (product_id, product_name, barcode, quantity, unit_price, discount, tax, total);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_purchases_supplier_id' AND object_id = OBJECT_ID('purchases'))
        CREATE NONCLUSTERED INDEX IX_purchases_supplier_id
        ON purchases (supplier_id);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_customers_sued_id' AND object_id = OBJECT_ID('customers'))
        CREATE NONCLUSTERED INDEX IX_customers_sued_id
        ON customers (is_sued, id)
        INCLUDE (phone, address);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_customers_created_at_lookup' AND object_id = OBJECT_ID('customers'))
        CREATE NONCLUSTERED INDEX IX_customers_created_at_lookup
        ON customers (created_at DESC)
        INCLUDE (customer_number, name, phone, balance, is_sued, updated_at);

      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_products_created_at_lookup' AND object_id = OBJECT_ID('products'))
        CREATE NONCLUSTERED INDEX IX_products_created_at_lookup
        ON products (created_at DESC)
        INCLUDE (name, barcode, category, unit, purchase_price, sale_price, discount, tax, quantity, min_quantity, updated_at);

      -- Index for installment schedules due_date range searches
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_installment_schedules_due_date' AND object_id = OBJECT_ID('installment_schedules'))
        CREATE NONCLUSTERED INDEX IX_installment_schedules_due_date
        ON installment_schedules (due_date);

      -- Index for sales created_at range searches
      IF NOT EXISTS (SELECT * FROM sys.indexes WHERE name = 'IX_sales_created_at' AND object_id = OBJECT_ID('sales'))
        CREATE NONCLUSTERED INDEX IX_sales_created_at
        ON sales (created_at);
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error creating performance indexes:', err);
  }

  // Initial admin provisioning: never auto-seed hardcoded 'admin123'.
  // Keep any existing users untouched; on a fresh DB, only provision when ADMIN_INITIAL_PASSWORD is explicitly configured.
  try {
    const userCountRow = await db.get<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users');
    const totalUsers = Number(userCountRow?.cnt || 0);
    if (totalUsers === 0) {
      const envInitialPass = String(process.env.ADMIN_INITIAL_PASSWORD || '').trim();
      const weakPasswords = new Set(['admin123', 'password', 'password123', '123456', '12345678']);
      if (envInitialPass.length >= 8 && !weakPasswords.has(envInitialPass.toLowerCase())) {
        const passwordHash = await hashPassword(envInitialPass);
        await db.run(
          `INSERT INTO users (id, name, username, password_hash, role, is_active, phone, permissions, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, NULL, ?)`,
          uid(),
          'المدير العام',
          'admin',
          passwordHash,
          'admin',
          '01000000000',
          new Date().toISOString()
        );
        // eslint-disable-next-line no-console
        console.log('✅ Initial admin user provisioned from ADMIN_INITIAL_PASSWORD.');
      } else {
        // eslint-disable-next-line no-console
        console.warn('⚠️ Fresh database has 0 users. Configure ADMIN_INITIAL_PASSWORD (>= 8 chars) or complete initial admin setup via OnboardingWizard / POST /auth/seed-admin.');
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error checking initial admin user:', err);
  }

  // Note: Legacy migration that zeroed stocked products has been removed to preserve warehouse inventory.

  // Zero-data-loss migration: copy existing customer guarantors into sale_guarantors for existing sales
  try {
    const salesNeedingGuarantors = await db.all<{ id: string; created_at: string; guarantors: string }>(
      `SELECT s.id, s.created_at, c.guarantors
       FROM sales s
       INNER JOIN customers c ON c.id = s.customer_id
       WHERE c.guarantors IS NOT NULL
         AND LEN(c.guarantors) > 4
         AND NOT EXISTS (SELECT 1 FROM sale_guarantors sg WHERE sg.sale_id = s.id)`
    );
    let migratedGuarantorsCount = 0;
    const nowIso = new Date().toISOString();
    for (const row of salesNeedingGuarantors) {
      let parsed: any[] = [];
      try {
        const raw = JSON.parse(row.guarantors);
        if (Array.isArray(raw)) parsed = raw;
      } catch {
        continue;
      }
      for (let i = 0; i < Math.min(parsed.length, 3); i++) {
        const g = parsed[i];
        if (!g || typeof g !== 'object') continue;
        const name = String(g.name || '').trim();
        const phone = String(g.phone || '').trim();
        const nationalId = String(g.nationalId || '').trim();
        if (!name && !phone && !nationalId) continue;
        const sgId = `sg_${row.id}_${i + 1}_${Math.random().toString(36).slice(2, 8)}`;
        const createdAt = row.created_at || nowIso;
        await db.run(
          `INSERT INTO sale_guarantors (
            id, sale_id, slot, name, phone, national_id, address, relationship, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
          sgId,
          row.id,
          i + 1,
          name || 'ضامن',
          phone,
          nationalId,
          String(g.address || '').trim(),
          String(g.relationship || '').trim(),
          createdAt,
          nowIso,
        );
        migratedGuarantorsCount++;
      }
    }
    if (migratedGuarantorsCount > 0) {
      // eslint-disable-next-line no-console
      console.log(`Boot migration: migrated ${migratedGuarantorsCount} guarantors to sale_guarantors.`);
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error migrating customer guarantors to sale_guarantors:', err);
  }

  // â”€â”€ Dashboard Metrics Cache (pre-aggregation for fast boot) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  try {
    await db.run(`
      IF OBJECT_ID('dashboard_metrics_cache', 'U') IS NULL
      CREATE TABLE dashboard_metrics_cache (
        id INT NOT NULL DEFAULT 1 PRIMARY KEY CHECK (id = 1),
        cash_in_total        DECIMAL(18,2) NOT NULL DEFAULT 0,
        cash_out_total       DECIMAL(18,2) NOT NULL DEFAULT 0,
        inventory_value      DECIMAL(18,2) NOT NULL DEFAULT 0,
        customer_receivables DECIMAL(18,2) NOT NULL DEFAULT 0,
        supplier_payables    DECIMAL(18,2) NOT NULL DEFAULT 0,
        subscribed_capital   DECIMAL(18,2) NOT NULL DEFAULT 0,
        capital_deposits     DECIMAL(18,2) NOT NULL DEFAULT 0,
        capital_withdrawals  DECIMAL(18,2) NOT NULL DEFAULT 0,
        all_time_sales       DECIMAL(18,2) NOT NULL DEFAULT 0,
        all_time_cogs        DECIMAL(18,2) NOT NULL DEFAULT 0,
        all_time_expenses    DECIMAL(18,2) NOT NULL DEFAULT 0,
        realized_cash_total  DECIMAL(18,2) NOT NULL DEFAULT 0,
        warehouse_profit     DECIMAL(18,2) NOT NULL DEFAULT 0,
        total_customers      INT NOT NULL DEFAULT 0,
        total_products       INT NOT NULL DEFAULT 0,
        total_suppliers      INT NOT NULL DEFAULT 0,
        pending_installments INT NOT NULL DEFAULT 0,
        overdue_installments INT NOT NULL DEFAULT 0,
        last_refreshed_at    DATETIME2 NOT NULL DEFAULT GETUTCDATE()
      );
      IF COL_LENGTH('dashboard_metrics_cache', 'warehouse_profit') IS NULL
        ALTER TABLE dashboard_metrics_cache ADD warehouse_profit DECIMAL(18,2) NOT NULL DEFAULT 0;
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error creating dashboard_metrics_cache table:', err);
  }

  // Create or replace the stored procedure that refreshes the cache
  try {
    await db.run(`
      IF OBJECT_ID('sp_refresh_dashboard_metrics', 'P') IS NOT NULL
        DROP PROCEDURE sp_refresh_dashboard_metrics;
    `);
    await db.run(`
      CREATE PROCEDURE sp_refresh_dashboard_metrics
      AS
      BEGIN
        SET NOCOUNT ON;

        DECLARE
          @cash_in       DECIMAL(18,2),
          @cash_out      DECIMAL(18,2),
          @inventory     DECIMAL(18,2),
          @receivables   DECIMAL(18,2),
          @payables      DECIMAL(18,2),
          @sub_capital   DECIMAL(18,2),
          @cap_deposits  DECIMAL(18,2),
          @cap_withdraw  DECIMAL(18,2),
          @all_sales     DECIMAL(18,2),
          @all_cogs      DECIMAL(18,2),
          @all_expenses  DECIMAL(18,2),
          @realized      DECIMAL(18,2),
          @tot_cust      INT,
          @tot_prod      INT,
          @tot_supp      INT,
          @pending_inst  INT,
          @overdue_inst  INT;

        SELECT @cash_in = COALESCE(SUM(amount), 0)
          FROM payments WHERE type = 'in' AND status = 'posted' AND COALESCE(reference_type, '') <> 'internal_transfer';

        SELECT @cash_out = COALESCE(SUM(amount), 0)
          FROM payments WHERE type = 'out' AND status = 'posted' AND COALESCE(reference_type, '') <> 'internal_transfer';

        SELECT @inventory = COALESCE(SUM(quantity * purchase_price), 0)
          FROM products;

        SELECT @receivables = COALESCE(SUM(balance), 0)
          FROM customers;

        SELECT @payables = COALESCE(SUM(balance), 0)
          FROM suppliers;

        SELECT @sub_capital = COALESCE(SUM(capital), 0) FROM shareholders;

        SELECT @cap_deposits = COALESCE(SUM(amount), 0)
          FROM shareholder_transactions WHERE type = 'capital_deposit';

        SELECT @cap_withdraw = COALESCE(SUM(amount), 0)
          FROM shareholder_transactions WHERE type = 'capital_withdrawal';

        SELECT
          @all_sales = COALESCE(SUM(eff_total), 0),
          @all_cogs = COALESCE(SUM(sale_cost), 0)
        FROM (
          SELECT
            s.id,
            CASE WHEN s.status = 'settled_early' THEN s.paid ELSE s.total END AS eff_total,
            CASE
              WHEN COUNT(si.id) > 0
                THEN SUM(si.quantity * COALESCE(NULLIF(si.unit_cost, 0), pr.purchase_price, 0))
              ELSE COALESCE(s.subtotal, 0)
            END AS sale_cost
          FROM sales s
          LEFT JOIN sale_items si ON si.sale_id = s.id
          LEFT JOIN products pr ON pr.id = si.product_id
          WHERE s.status <> 'cancelled'
          GROUP BY s.id, s.status, s.paid, s.total, s.subtotal
        ) AS sc_all;

        SELECT @all_expenses = COALESCE(SUM(amount), 0) FROM expenses;

        SELECT @realized = COALESCE(SUM(p.amount), 0)
          FROM payments p
          WHERE p.type = 'in' AND p.status = 'posted'
            AND (p.sale_id IS NOT NULL OR p.reference_type = 'sale' OR p.invoice_number IS NOT NULL);

        SELECT @tot_cust = COUNT(*) FROM customers;
        SELECT @tot_prod = COUNT(*) FROM products;
        SELECT @tot_supp = COUNT(*) FROM suppliers;

        SELECT @pending_inst = COUNT(*)
          FROM installment_schedules WHERE status NOT IN ('paid', 'settled_early');

        SELECT @overdue_inst = COUNT(*)
          FROM installment_schedules
          WHERE status NOT IN ('paid', 'settled_early')
            AND TRY_CONVERT(DATE, due_date) < CAST(GETDATE() AS DATE);

        MERGE dashboard_metrics_cache AS target
        USING (SELECT 1 AS id) AS source ON target.id = source.id
        WHEN MATCHED THEN UPDATE SET
          cash_in_total       = @cash_in,
          cash_out_total      = @cash_out,
          inventory_value     = @inventory,
          customer_receivables = @receivables,
          supplier_payables   = @payables,
          subscribed_capital  = @sub_capital,
          capital_deposits    = @cap_deposits,
          capital_withdrawals = @cap_withdraw,
          all_time_sales      = @all_sales,
          all_time_cogs       = @all_cogs,
          all_time_expenses   = @all_expenses,
          realized_cash_total = @realized,
          total_customers     = @tot_cust,
          total_products      = @tot_prod,
          total_suppliers     = @tot_supp,
          pending_installments = @pending_inst,
          overdue_installments = @overdue_inst,
          last_refreshed_at   = GETUTCDATE()
        WHEN NOT MATCHED THEN INSERT (
          id, cash_in_total, cash_out_total, inventory_value,
          customer_receivables, supplier_payables, subscribed_capital,
          capital_deposits, capital_withdrawals, all_time_sales,
          all_time_cogs, all_time_expenses, realized_cash_total,
          total_customers, total_products, total_suppliers,
          pending_installments, overdue_installments, last_refreshed_at
        ) VALUES (
          1, @cash_in, @cash_out, @inventory,
          @receivables, @payables, @sub_capital,
          @cap_deposits, @cap_withdraw, @all_sales,
          @all_cogs, @all_expenses, @realized,
          @tot_cust, @tot_prod, @tot_supp,
          @pending_inst, @overdue_inst, GETUTCDATE()
        );
      END;
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error creating sp_refresh_dashboard_metrics:', err);
  }

  // Refresh dashboard cache on startup
  try {
    await db.run('EXEC sp_refresh_dashboard_metrics');
    // eslint-disable-next-line no-console
    console.log('Dashboard metrics cache refreshed.');
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error refreshing dashboard cache:', err);
  }

  // Enforce foreign key constraints, non-negative CHECK constraints, and UNIQUE indexes safely & idempotently
  const schemaGuards: Array<{ name: string; sql: string }> = [
    {
      name: 'FK_sales_customers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_sales_customers')
            ALTER TABLE sales ADD CONSTRAINT FK_sales_customers FOREIGN KEY (customer_id) REFERENCES customers(id);`,
    },
    {
      name: 'FK_sale_items_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_sale_items_sales')
            ALTER TABLE sale_items ADD CONSTRAINT FK_sale_items_sales FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_sale_items_products',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_sale_items_products')
            AND NOT EXISTS (SELECT 1 FROM sale_items si WHERE si.product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = si.product_id))
            ALTER TABLE sale_items ADD CONSTRAINT FK_sale_items_products FOREIGN KEY (product_id) REFERENCES products(id);`,
    },
    {
      name: 'FK_sale_guarantors_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_sale_guarantors_sales')
            AND NOT EXISTS (SELECT 1 FROM sale_guarantors sg WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = sg.sale_id))
            ALTER TABLE sale_guarantors ADD CONSTRAINT FK_sale_guarantors_sales FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_installment_schedules_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_installment_schedules_sales')
            ALTER TABLE installment_schedules ADD CONSTRAINT FK_installment_schedules_sales FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_payments_customers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_payments_customers')
            ALTER TABLE payments ADD CONSTRAINT FK_payments_customers FOREIGN KEY (customer_id) REFERENCES customers(id);`,
    },
    {
      name: 'FK_payments_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_payments_sales')
            ALTER TABLE payments ADD CONSTRAINT FK_payments_sales FOREIGN KEY (sale_id) REFERENCES sales(id);`,
    },
    {
      name: 'FK_payments_suppliers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_payments_suppliers')
            AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.supplier_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM suppliers s WHERE s.id = p.supplier_id))
            ALTER TABLE payments ADD CONSTRAINT FK_payments_suppliers FOREIGN KEY (supplier_id) REFERENCES suppliers(id);`,
    },
    {
      name: 'FK_purchase_items_purchases',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_purchase_items_purchases')
            ALTER TABLE purchase_items ADD CONSTRAINT FK_purchase_items_purchases FOREIGN KEY (purchase_id) REFERENCES purchases(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_purchase_items_products',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_purchase_items_products')
            AND NOT EXISTS (SELECT 1 FROM purchase_items pi WHERE pi.product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = pi.product_id))
            ALTER TABLE purchase_items ADD CONSTRAINT FK_purchase_items_products FOREIGN KEY (product_id) REFERENCES products(id);`,
    },
    {
      name: 'FK_purchases_suppliers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_purchases_suppliers')
            ALTER TABLE purchases ADD CONSTRAINT FK_purchases_suppliers FOREIGN KEY (supplier_id) REFERENCES suppliers(id);`,
    },
    {
      name: 'FK_shareholder_tx_shareholders',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_shareholder_tx_shareholders')
            AND NOT EXISTS (SELECT 1 FROM shareholder_transactions st WHERE NOT EXISTS (SELECT 1 FROM shareholders sh WHERE sh.id = st.shareholder_id))
            ALTER TABLE shareholder_transactions ADD CONSTRAINT FK_shareholder_tx_shareholders FOREIGN KEY (shareholder_id) REFERENCES shareholders(id);`,
    },
    {
      name: 'FK_collection_tasks_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_collection_tasks_sales')
            AND NOT EXISTS (SELECT 1 FROM collection_tasks ct WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = ct.sale_id))
            ALTER TABLE collection_tasks ADD CONSTRAINT FK_collection_tasks_sales FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_collection_tasks_customers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_collection_tasks_customers')
            AND NOT EXISTS (SELECT 1 FROM collection_tasks ct WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = ct.customer_id))
            ALTER TABLE collection_tasks ADD CONSTRAINT FK_collection_tasks_customers FOREIGN KEY (customer_id) REFERENCES customers(id);`,
    },
    {
      name: 'FK_reschedule_requests_sales',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_reschedule_requests_sales')
            AND NOT EXISTS (SELECT 1 FROM reschedule_requests rr WHERE NOT EXISTS (SELECT 1 FROM sales s WHERE s.id = rr.sale_id))
            ALTER TABLE reschedule_requests ADD CONSTRAINT FK_reschedule_requests_sales FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE;`,
    },
    {
      name: 'FK_reschedule_requests_customers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_reschedule_requests_customers')
            AND NOT EXISTS (SELECT 1 FROM reschedule_requests rr WHERE NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = rr.customer_id))
            ALTER TABLE reschedule_requests ADD CONSTRAINT FK_reschedule_requests_customers FOREIGN KEY (customer_id) REFERENCES customers(id);`,
    },
    {
      name: 'FK_legal_cases_customers',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_legal_cases_customers')
            AND NOT EXISTS (SELECT 1 FROM legal_cases lc WHERE lc.customer_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM customers c WHERE c.id = lc.customer_id))
            ALTER TABLE legal_cases ADD CONSTRAINT FK_legal_cases_customers FOREIGN KEY (customer_id) REFERENCES customers(id);`,
    },
    // Non-negative CHECK constraints (clean tiny negative rounding artifacts before enforcing)
    {
      name: 'CK_products_nonneg',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_products_nonneg' AND parent_object_id = OBJECT_ID('products'))
            AND NOT EXISTS (SELECT 1 FROM products WHERE purchase_price < 0 OR sale_price < 0 OR quantity < 0)
            ALTER TABLE products ADD CONSTRAINT CK_products_nonneg CHECK (purchase_price >= 0 AND sale_price >= 0 AND quantity >= 0);`,
    },
    {
      name: 'CK_sales_nonneg',
      sql: `UPDATE sales SET remaining = 0 WHERE remaining < 0 AND remaining > -1;
            IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_sales_nonneg' AND parent_object_id = OBJECT_ID('sales'))
            AND NOT EXISTS (SELECT 1 FROM sales WHERE total < 0 OR paid < 0 OR remaining < 0)
            ALTER TABLE sales ADD CONSTRAINT CK_sales_nonneg CHECK (total >= 0 AND paid >= 0 AND remaining >= 0);`,
    },
    {
      name: 'CK_purchases_nonneg',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_purchases_nonneg' AND parent_object_id = OBJECT_ID('purchases'))
            AND NOT EXISTS (SELECT 1 FROM purchases WHERE total < 0 OR paid < 0 OR remaining < 0)
            ALTER TABLE purchases ADD CONSTRAINT CK_purchases_nonneg CHECK (total >= 0 AND paid >= 0 AND remaining >= 0);`,
    },
    {
      name: 'CK_payments_amount_nonneg',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_payments_amount_nonneg' AND parent_object_id = OBJECT_ID('payments'))
            AND NOT EXISTS (SELECT 1 FROM payments WHERE amount < 0)
            ALTER TABLE payments ADD CONSTRAINT CK_payments_amount_nonneg CHECK (amount >= 0);`,
    },
    {
      name: 'CK_expenses_amount_pos',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_expenses_amount_pos' AND parent_object_id = OBJECT_ID('expenses'))
            AND NOT EXISTS (SELECT 1 FROM expenses WHERE amount <= 0)
            ALTER TABLE expenses ADD CONSTRAINT CK_expenses_amount_pos CHECK (amount > 0);`,
    },
    {
      name: 'CK_installment_schedules_nonneg',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_installment_schedules_nonneg' AND parent_object_id = OBJECT_ID('installment_schedules'))
            AND NOT EXISTS (SELECT 1 FROM installment_schedules WHERE amount < 0 OR paid_amount < 0)
            ALTER TABLE installment_schedules ADD CONSTRAINT CK_installment_schedules_nonneg CHECK (amount >= 0 AND paid_amount >= 0);`,
    },
    {
      name: 'CK_shareholders_capital_nonneg',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_shareholders_capital_nonneg' AND parent_object_id = OBJECT_ID('shareholders'))
            AND NOT EXISTS (SELECT 1 FROM shareholders WHERE capital < 0)
            ALTER TABLE shareholders ADD CONSTRAINT CK_shareholders_capital_nonneg CHECK (capital >= 0);`,
    },
    // UNIQUE indexes (deduplicate/guard cleanly so legacy rows never crash startup)
    {
      name: 'UX_closing_periods_type_date',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_closing_periods_type_date' AND object_id = OBJECT_ID('closing_periods'))
            AND NOT EXISTS (SELECT 1 FROM closing_periods GROUP BY period_type, period_date HAVING COUNT(*) > 1)
            CREATE UNIQUE NONCLUSTERED INDEX UX_closing_periods_type_date ON closing_periods (period_type, period_date);`,
    },
    {
      name: 'UX_installment_schedules_sale_month',
      sql: `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_installment_schedules_sale_month' AND object_id = OBJECT_ID('installment_schedules'))
            AND NOT EXISTS (SELECT 1 FROM installment_schedules GROUP BY sale_id, month_index HAVING COUNT(*) > 1)
            CREATE UNIQUE NONCLUSTERED INDEX UX_installment_schedules_sale_month ON installment_schedules (sale_id, month_index);`,
    },
    {
      name: 'IX_customers_phone',
      sql: `IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_customers_phone_nonempty' AND object_id = OBJECT_ID('customers'))
              DROP INDEX UX_customers_phone_nonempty ON customers;
            UPDATE customers SET phone = LTRIM(RTRIM(phone)) WHERE phone IS NOT NULL AND phone <> LTRIM(RTRIM(phone));
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_customers_phone' AND object_id = OBJECT_ID('customers'))
              CREATE NONCLUSTERED INDEX IX_customers_phone ON customers (phone);`,
    },
    {
      name: 'UX_customers_national_id_nonempty',
      sql: `UPDATE customers SET national_id = LTRIM(RTRIM(national_id)) WHERE national_id IS NOT NULL AND national_id <> LTRIM(RTRIM(national_id));
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_customers_national_id_nonempty' AND object_id = OBJECT_ID('customers'))
            AND NOT EXISTS (SELECT 1 FROM customers WHERE national_id IS NOT NULL AND national_id <> N'' GROUP BY national_id HAVING COUNT(*) > 1)
            CREATE UNIQUE NONCLUSTERED INDEX UX_customers_national_id_nonempty ON customers (national_id) WHERE national_id IS NOT NULL AND national_id <> N'';`,
    },
  ];

  for (const guard of schemaGuards) {
    try {
      await db.run(guard.sql);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(`[Schema Guard] Skipped ${guard.name}:`, err instanceof Error ? err.message : String(err));
    }
  }

  // Normalize negative rounding artifacts, void double-counted reversal contra-entries,
  // backfill warehouse cost_center on legacy categories, and reconcile historical supplier payouts onto purchases (P0-06)
  try {
    await db.run(`
      UPDATE customers SET balance = 0 WHERE balance < 0 AND balance > -1;
      UPDATE sales SET remaining = 0 WHERE remaining < 0 AND remaining > -1;
      UPDATE payments
      SET status = 'voided'
      WHERE status = 'posted'
        AND type = 'out'
        AND description LIKE 'Reverse of %'
        AND void_ref IN (SELECT id FROM payments WHERE status = 'voided');
      UPDATE expenses
      SET cost_center = 'warehouse'
      WHERE (cost_center IS NULL OR cost_center = 'financing')
        AND LOWER(LTRIM(RTRIM(COALESCE(category, '')))) IN (N'مصاريف مخزن', N'مصاريف المخزن', N'مخزن', N'warehouse');
    `);

    // Idempotent FIFO reconciliation: ensure SUM(purchases.remaining) aligns with suppliers.balance for pre-Phase-B supplier payments
    const mismatchedSuppliers = await db.all<{ id: string; balance: number; purchases_remaining: number }>(`
      SELECT s.id,
             CAST(COALESCE(s.balance, 0) AS DECIMAL(18,2)) AS balance,
             CAST(COALESCE((SELECT SUM(p.remaining) FROM purchases p WHERE p.supplier_id = s.id AND p.status <> 'cancelled'), 0) AS DECIMAL(18,2)) AS purchases_remaining
      FROM suppliers s
      WHERE COALESCE((SELECT SUM(p.remaining) FROM purchases p WHERE p.supplier_id = s.id AND p.status <> 'cancelled'), 0) > COALESCE(s.balance, 0) + 0.01
    `);
    for (const sup of mismatchedSuppliers) {
      const targetRemaining = Math.max(0, Number(sup.balance || 0));
      let deltaToAllocate = Number((Number(sup.purchases_remaining || 0) - targetRemaining).toFixed(2));
      if (deltaToAllocate <= 0.01) continue;
      const openPurchases = await db.all<{ id: string; paid: number; remaining: number }>(
        `SELECT id, paid, remaining FROM purchases WHERE supplier_id = ? AND status <> 'cancelled' AND remaining > 0 ORDER BY date ASC, created_at ASC`,
        sup.id,
      );
      for (const po of openPurchases) {
        if (deltaToAllocate <= 0.005) break;
        const poRem = Number(po.remaining || 0);
        const applied = Number(Math.min(poRem, deltaToAllocate).toFixed(2));
        if (applied <= 0) continue;
        const nextPaid = Number((Number(po.paid || 0) + applied).toFixed(2));
        const nextRem = Number(Math.max(0, poRem - applied).toFixed(2));
        const nextStatus = nextRem <= 0.01 ? 'completed' : 'pending';
        await db.run(
          'UPDATE purchases SET paid = ?, remaining = ?, status = ? WHERE id = ?',
          nextPaid,
          nextRem <= 0.01 ? 0 : nextRem,
          nextStatus,
          po.id,
        );
        deltaToAllocate = Number((deltaToAllocate - applied).toFixed(2));
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error normalizing negative rounding balances:', err);
  }

  // Separate batch after DDL so SQL Server compiles newly added columns cleanly
  try {
    await db.run(`
      UPDATE shareholders
      SET payout_preference = CASE WHEN payout_preference IS NULL OR payout_preference = 'ask' THEN 'capitalize' ELSE payout_preference END,
          payout_cycle_months = CASE
            WHEN payout_cycle_months IS NULL
              OR ((payout_preference IS NULL OR payout_preference <> 'cash')
                  AND (next_payout_date IS NULL
                       OR TRY_CONVERT(DATE, next_payout_date) IS NULL
                       OR TRY_CONVERT(DATE, next_payout_date) <> EOMONTH(TRY_CONVERT(DATE, next_payout_date))))
              THEN 1
            ELSE payout_cycle_months
          END,
          payout_notice_days = COALESCE(payout_notice_days, 15),
          next_payout_date = CASE
            WHEN (payout_preference IS NULL OR payout_preference <> 'cash')
                 AND (next_payout_date IS NULL OR TRY_CONVERT(DATE, next_payout_date) IS NULL OR TRY_CONVERT(DATE, next_payout_date) <> EOMONTH(TRY_CONVERT(DATE, next_payout_date)))
              THEN CONVERT(
                NVARCHAR(10),
                CASE
                  WHEN CONVERT(DATE, GETDATE()) < EOMONTH(GETDATE()) THEN EOMONTH(GETDATE())
                  ELSE EOMONTH(GETDATE(), 1)
                END,
                23
              )
            ELSE next_payout_date
          END
      WHERE payout_preference IS NULL
         OR payout_preference = 'ask'
         OR next_payout_date IS NULL
         OR payout_notice_days IS NULL
         OR ((payout_preference IS NULL OR payout_preference <> 'cash')
             AND (TRY_CONVERT(DATE, next_payout_date) IS NULL
                  OR TRY_CONVERT(DATE, next_payout_date) <> EOMONTH(TRY_CONVERT(DATE, next_payout_date))));
    `);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('Error normalizing shareholder rollover defaults:', err);
  }

  // Final verification: ensure core schema tables actually exist
  const usersTableCheck = await db.get<{ id: number | null }>("SELECT OBJECT_ID('users', 'U') AS id");
  if (!usersTableCheck?.id) {
    throw new Error('[DB] Schema verification failed: users table was not created.');
  }
}






