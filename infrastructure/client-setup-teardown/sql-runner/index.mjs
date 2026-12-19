// Sandbox-only testing utility -- NOT part of the real indieTix Lambda set.
// Runs one ad hoc parameterized SQL statement against a named client
// database, using this environment's own Aurora master credentials
// (DB_ADMIN_SECRET_ARN + DB_HOST, set by the template; the fixed-name
// indietix secret is only a fallback for environments that predate it). Exists purely to seed
// test data (e.g. a Users row) that none of the real Lambdas create
// themselves, since the sandbox Aurora cluster has no direct/public
// access for a local psql session.
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import pg from 'pg';
import { readFileSync as readRdsCaFile } from 'node:fs';

// ---- DATABASE TLS ----
// Database connections check Aurora's certificate, not just encrypt
// (security review 2026-12, finding 10). Lambda's Node runtime ships
// Amazon's certificate authorities, RDS's included, at
// /var/runtime/ca-cert.pem. Without that file (off Lambda), or with
// DB_TLS_VERIFY=false as an emergency switch, connections stay encrypted
// without the check, as before.
const RDS_CA_FILE = process.env.DB_TLS_CA_FILE || '/var/runtime/ca-cert.pem';
let rdsCa;
function databaseTls() {
  if (rdsCa === undefined) {
    try {
      rdsCa = process.env.DB_TLS_VERIFY === 'false' ? null : readRdsCaFile(RDS_CA_FILE, 'utf8');
    } catch {
      rdsCa = null;
      console.warn(`DB_TLS: ${RDS_CA_FILE} not found; the database certificate is not checked`);
    }
  }
  return rdsCa ? { ca: rdsCa, rejectUnauthorized: true } : { rejectUnauthorized: false };
}
// TLS settings for a connection described by a credentials secret: always on
// (with the certificate check) for an Aurora/RDS address, even when the
// secret has no "ssl" flag (Liberty Hall's doesn't, so its connections were
// unencrypted); otherwise on only when the secret says ssl "true".
function databaseSsl(credentials) {
  const host = String((credentials && credentials.host) || '');
  return credentials && (credentials.ssl === 'true' || /\.rds\.amazonaws\.com$/i.test(host)) ? databaseTls() : false;
}
// ---- END DATABASE TLS ----

const { Pool } = pg;
const secretsClient = new SecretsManagerClient({ region: process.env.AWS_REGION });

export const handler = async (event) => {
  const useEnvCluster = Boolean(process.env.DB_ADMIN_SECRET_ARN && process.env.DB_HOST);
  const secretResponse = await secretsClient.send(new GetSecretValueCommand({
    SecretId: useEnvCluster ? process.env.DB_ADMIN_SECRET_ARN : 'indieTix/rds/clients/indietix/credentials'
  }));
  const secret = JSON.parse(secretResponse.SecretString);
  const creds = useEnvCluster
    ? { host: process.env.DB_HOST, port: process.env.DB_PORT || '5432', username: secret.username, password: secret.password, ssl: 'true' }
    : secret;

  const pool = new Pool({
    host: creds.host,
    port: parseInt(creds.port || '5432'),
    database: event.database,
    user: creds.username,
    password: creds.password,
    ssl: databaseSsl(creds),
    connectionTimeoutMillis: 20000 // covers an auto-paused sandbox cluster resuming (~15s)
  });

  try {
    const result = await pool.query(event.sql, event.params || []);
    return { statusCode: 200, rows: result.rows, rowCount: result.rowCount };
  } finally {
    await pool.end();
  }
};
