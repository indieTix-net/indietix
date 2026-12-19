// db-tls: TLS settings for IndieTix's database connections.
//
// CommonJS on purpose: the CommonJS functions (clientSetup-Teardown,
// clientReporting, DailyPgQueryAndSftp) require() it, and the ES-module
// functions import { databaseSsl } from 'db-tls' the same way.
'use strict';
const { readFileSync } = require('fs');

// Database connections check Aurora's certificate, not just encrypt
// (security review 2026-12, finding 10). Lambda's Node runtime ships
// Amazon's certificate authorities, RDS's included, at
// /var/runtime/ca-cert.pem. Without that file (off Lambda), or with
// DB_TLS_VERIFY=false as an emergency switch, connections stay encrypted
// without the check.
const RDS_CA_FILE = process.env.DB_TLS_CA_FILE || '/var/runtime/ca-cert.pem';
let rdsCa;

function databaseTls() {
  if (rdsCa === undefined) {
    try {
      rdsCa = process.env.DB_TLS_VERIFY === 'false' ? null : readFileSync(RDS_CA_FILE, 'utf8');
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

module.exports = { databaseTls, databaseSsl };
