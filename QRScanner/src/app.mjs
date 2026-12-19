// app.mjs - Modified to use client-agnostic authentication with AWS Secrets Manager
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import bodyParser from 'body-parser';
import pkg from 'pg';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import AWS from 'aws-sdk';
import { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand, CreateSecretCommand, ListSecretsCommand } from '@aws-sdk/client-secrets-manager';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import mailcomposer from 'mailcomposer';
import { calendar } from '@googleapis/calendar';
import { GoogleAuth } from 'google-auth-library';
import { drive } from '@googleapis/drive';
import { Readable } from 'stream';
import crypto from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import sharp from 'sharp';

import { QRCodeProduct, initializeModelForClient, sequelize, Sequelize } from './models/index.mjs';
import { initializeModelForClient as initializeModelForClientOrder } from './models/order.mjs';
import { initializeModelForClient as initializeClientModel } from './models/client.mjs';
import { initializeModelForClient as initializeUserModel } from './models/user.mjs';
import { sealToken, openToken } from './utils/crypto-utils.mjs';
import { buildDataFilterWhereClause, normalizeEventType, eventExactPattern, eventContainsPattern } from './utils/data-filter-utils.mjs';
import { LEGAL_PAGES, renderLegalPage } from './utils/legal.mjs';
import { buildEventPages, EVENT_PAGES_FOLDER, ROBOTS_FILE, SITEMAP_FILE, sitemapXml } from './utils/event-pages.mjs';
import { boxOfficeFileNames, buildRtsCsv, buildEborXml } from './utils/box-office-files.mjs';
import { buildZip } from './utils/zip.mjs';
import { listSquareSubscriptionPlans, syncSquareMemberships } from './utils/membership-sync.mjs';
import { sendMemberPass, sendPendingPasses, findPassByOptInToken, textPassNow, reservationEmail, reserveLink } from './utils/member-pass-delivery.mjs';
import { MembershipError, PASS_STATUSES, parseGraceDays, parseReportValue, listPlans, createPlan, updatePlan, listPasses, createPass, getPass, updatePass, findPassByCode, memberAtDoor, admitMember, voidPassUse, reservableShowings, reserveShowing, checkReserveToken } from './utils/memberships.mjs';
import { parseShowtimeLabel, createDraftEvent, publishEventLinks, discardDraftEvent, validateRoomCapacity, ShowtimeError, listEvents, getEventWithShowings, addShowing, editShowing, setShowingSeats, cancelShowing, importFromSquare, getEventDetails, editEventDetails, deleteEvent, removeEventFromIndieTix, showingsForTickets, syncShowingSales, readShowtimeSeats, loadPublicEvents, setPublicListing } from './utils/native-events.mjs';
import { normalizeSubject, findSubjectRecords, previewRecords, exportRecords, redactRecords, subjectFingerprint, summarizeRecords } from './utils/privacy-requests.mjs';
import { sendSms, buildMessageBody, normalizeToE164, maskForDisplay } from 'sms-utils';
// Shared QR-gen/PDF-overlay logic (see ../../ticket-pdf-lib) -- comes from
// the "ticketPdfLib" Lambda layer at runtime, not this repo's own
// node_modules. getSquareOrders is NOT touched by this and keeps running
// its own original copy of this logic for every real order.
import { generateQRCode, renderTicketPdf } from 'ticket-pdf-lib';
import * as squareApi from 'square-api-lib';


const ses = new AWS.SES();
const { Pool } = pkg;
// ---- SQUARE API ----
// Every Square API call goes through the shared square-api-lib (squareFetch,
// uploadCatalogImage). It reads SQUARE_API_BASE: Square's production API
// unless an environment points it at the sandbox
// (https://connect.squareupsandbox.com; bootstrap.sh, SQUARE_ENVIRONMENT).
// ---- END SQUARE API ----
// The seller dashboard lives on squareupsandbox.com for a sandbox account.
const SQUARE_ITEM_LIBRARY_URL = squareApi.isSquareSandbox()
  ? 'https://squareupsandbox.com/dashboard/items/library'
  : 'https://squareup.com/dashboard/items/library';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Global configuration that gets populated from client config.
// No fallback for JWT_SECRET: every request path calls getClientConfiguration()
// before signing/verifying a token, so this should always be overwritten with the
// client's own secret. Leaving it unset makes jwt.sign/verify throw instead of
// silently falling back to a guessable value shared across every client.
// No STATIC_WEBSITE_URL fallback -- it used to default to Liberty Hall's
// own CloudFront URL, which meant a cold start (or any request landing
// before some other authenticated request has populated this from the
// real caller's own client config) would redirect a DIFFERENT client's
// staff to Liberty Hall's login page. /login checks for this explicitly
// instead of ever redirecting to the wrong venue.
// ---- PER-REQUEST VENUE SETTINGS ----
// globalConfig used to be one object that getClientConfiguration merged each
// venue's settings into and never reset, so a setting venue B lacks kept
// venue A's value (Square token, BCC email, Anthropic and Meta keys) on a
// warm Lambda (security review 2026-12, finding 2). Now each web request and
// each scheduled run gets its own store (AsyncLocalStorage), every
// getClientConfiguration call REPLACES the store's settings with that one
// venue's, and globalConfig is a read-only view of the current store. Code
// that runs outside any store sees only the base settings below.
const BASE_CONFIG = Object.freeze({ AWS_REGION: process.env.AWS_REGION });
const venueConfigStore = new AsyncLocalStorage();
function currentConfig() {
  return venueConfigStore.getStore()?.config || BASE_CONFIG;
}
const globalConfig = new Proxy({}, {
  get: (_, key) => currentConfig()[key],
  has: (_, key) => key in currentConfig(),
  ownKeys: () => Reflect.ownKeys(currentConfig()),
  getOwnPropertyDescriptor: (_, key) => {
    const config = currentConfig();
    return Object.prototype.hasOwnProperty.call(config, key)
      ? { value: config[key], enumerable: true, configurable: true, writable: false }
      : undefined;
  },
  set: () => { throw new Error('globalConfig is read-only; settings come from getClientConfiguration'); }
});
// Runs fn with a fresh, empty settings store (index.mjs wraps scheduled runs
// in it; the middleware below wraps every web request).
export function withVenueConfigStore(fn) {
  return venueConfigStore.run({ config: BASE_CONFIG }, fn);
}
// ---- END PER-REQUEST VENUE SETTINGS ----

// Configure AWS SDK with default region (will be updated from client config)
AWS.config.update({
  region: globalConfig.AWS_REGION
});

const s3 = new AWS.S3();
const secretsClient = new SecretsManagerClient({ region: process.env.AWS_REGION });

/**
 * Retrieves database credentials from AWS Secrets Manager
 * @param {string} clientId - The client ID used to construct the secret name
 * @returns {Promise<Object>} - Database credentials object
 */
// ---- RESERVED CLIENT IDS ----
// Names that are database logins or databases but never venues. "indietix"
// is the superuser login the nightly jobs use; without this, a public page
// given ?client=indietix made QRScanner open a superuser connection (it then
// failed only because that database has no Client table).
const RESERVED_CLIENT_IDS = new Set(['indietix', 'postgres', 'rdsadmin', 'template0', 'template1']);
export function isReservedClientId(clientId) {
  return RESERVED_CLIENT_IDS.has(String(clientId || '').toLowerCase());
}
// ---- END RESERVED CLIENT IDS ----

async function getDatabaseCredentials(clientId) {
  if (!clientId || !/^[A-Za-z0-9]+$/.test(String(clientId)) || isReservedClientId(clientId)) {
    throw new Error(`Not a venue: ${String(clientId).slice(0, 40)}`);
  }
  try {
    const secretName = `indieTix/rds/clients/${clientId}/credentials`;
    
    const response = await secretsClient.send(
      new GetSecretValueCommand({
        SecretId: secretName,
        VersionStage: "AWSCURRENT",
      })
    );
    
    const secret = JSON.parse(response.SecretString);
    console.log(`Successfully retrieved database credentials for client: ${clientId}`);
    return secret;
  } catch (error) {
    console.error(`Error retrieving database credentials for ${clientId}:`, error);
    throw error;
  }
}

/**
 * Gets client configuration from the database and updates global config
 * @param {Object} pool - Database connection pool
 * @param {string} clientId - The client ID
 * @returns {Promise<Object>} - Client configuration object
 */
async function getClientConfiguration(pool, clientId) {
  try {
    const query = `
      SELECT "configuration" FROM "Client" 
      WHERE "clientID" = $1
    `;

    const result = await pool.query(query, [clientId]);
    
    if (result.rows.length === 0) {
      throw new Error(`No configuration found for client: ${clientId}`);
    }
    
    const config = result.rows[0].configuration;
    console.log(`Retrieved configuration for client: ${clientId}`);
    
    // Update global configuration with client-specific values. AWS_REGION
    // is deliberately re-pinned to process.env.AWS_REGION afterward --
    // it's a deployment-level property (which region THIS Lambda runs in),
    // never a per-client one, but Client.configuration has historically
    // carried a (frequently stale/wrong) AWS_REGION key, and this spread
    // used to let it silently win, which then fed into AWS.config.update()
    // below and pointed the shared S3 client (ticket presigned URLs,
    // poster uploads, etc.) at the wrong region entirely in any deployment
    // other than the original us-east-2 one. Found running a real
    // bootstrap verification in a separate region (us-west-1) 2026-10-27 --
    // confirmed nothing else in the platform reads Client.configuration's
    // AWS_REGION for anything, so overriding it here is safe.
    // Replaces (never merges into) the current store's settings: nothing
    // from a venue loaded earlier survives (PER-REQUEST VENUE SETTINGS).
    const store = venueConfigStore.getStore();
    if (store) {
      store.config = Object.freeze({ ...config, AWS_REGION: process.env.AWS_REGION });
    } else {
      console.warn(`getClientConfiguration(${clientId}) ran outside a settings store; globalConfig not set`);
    }
    return config;
  } catch (error) {
    console.error(`Error retrieving client configuration for ${clientId}:`, error);
    throw error;
  }
}

/**
 * Creates a database connection pool using AWS Secrets Manager credentials
 * @param {string} clientId - The client ID (also used as database name)
 * @returns {Promise<Object>} - Database connection pool
 */
async function createClientDbConnection(clientId) {
  try {
    // Validate the clientId format
    if (!clientId || !/^[A-Za-z0-9]+$/.test(clientId)) {
      throw new Error(`Invalid clientId format: ${clientId}`);
    }
    
    // Get database credentials from AWS Secrets Manager
    const dbCredentials = await getDatabaseCredentials(clientId);
    
    // Create connection pool
    const pool = new Pool({
      host: dbCredentials.host,
      port: parseInt(dbCredentials.port || '5432'),
      database: clientId, // Database name is the clientId
      user: dbCredentials.username,
      password: dbCredentials.password,
      ssl: dbCredentials.ssl === 'true' ? { rejectUnauthorized: false } : false,
      // 20s, not 10s: an Aurora cluster allowed to auto-pause (sandbox,
      // AuroraMinCapacity 0) takes ~15s to resume on the first connection.
      connectionTimeoutMillis: 20000,
      max: 3
    });
    
    console.log(`Successfully created database connection for client: ${clientId}`);
    return pool;
  } catch (error) {
    console.error(`Error creating database connection for client ${clientId}:`, error);
    throw error;
  }
}

const app = express();


// Add middleware for parsing JSON requests. Default limit is 100kb, which
// is too small for the base64 image uploads a few routes accept directly
// in the JSON body (e.g. marketing post image edits) -- 6mb comfortably
// covers those while staying under the Lambda Function URL's own 6MB
// request payload ceiling (raising this further wouldn't help; Lambda
// itself would reject first). Large file uploads that don't need
// server-side processing (e.g. getMovieInfo.js's custom poster) still use
// the presigned-S3-URL pattern (/api/presigned-upload) instead, which
// bypasses this limit entirely.
app.use(bodyParser.json({ limit: '6mb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '6mb' }));

// ---- CORS ----
// Which websites' pages may call this API from a browser. Logins travel in
// the Authorization header (never a cookie), so CORS is defense in depth:
// with it limited, a page on some other site can't read API answers even
// with a stolen token in hand. Allowed: this environment's static site(s)
// (CORS_ALLOWED_ORIGINS, comma-separated, e.g. https://d123.cloudfront.net)
// and every venue address under VENUE_SITE_DOMAIN (https://<name>.indietix.net).
// With neither set (self-hosted installs), any site, as before. The Public
// API (/v1) is called by venues' own systems with API keys, so it stays open.
// The Function URL's own CORS setting must be off (infrastructure/qrscanner/
// template.yaml), or Lambda answers preflights itself and overrides these.
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Idempotency-Key';
const CORS_ALLOW_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
export function corsAllowedOrigin(origin, reqPath, env = process.env) {
  if (!origin) return null;
  const listed = String(env.CORS_ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const domain = String(env.VENUE_SITE_DOMAIN || '').trim().toLowerCase();
  if (String(reqPath || '').startsWith('/v1/') || (!listed.length && !domain)) return '*';
  if (listed.includes(origin)) return origin;
  if (domain) {
    let url;
    try { url = new URL(origin); } catch { return null; }
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:' && !url.port && (host === domain || (host.endsWith(`.${domain}`) && /^[a-z0-9-]+$/.test(host.slice(0, -domain.length - 1))))) return origin;
  }
  return null;
}
app.use((req, res, next) => {
  const allowed = corsAllowedOrigin(req.headers.origin, req.path);
  res.vary('Origin');
  if (allowed) {
    res.set('Access-Control-Allow-Origin', allowed);
    res.set('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    if (allowed) {
      res.set('Access-Control-Allow-Methods', CORS_ALLOW_METHODS);
      res.set('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
    }
    return res.status(204).end();
  }
  return next();
});
// ---- END CORS ----

// Every web request starts with no venue settings (PER-REQUEST VENUE
// SETTINGS). After the body parsers: they call next() from stream events,
// which would run outside a store entered before them.
app.use((req, res, next) => withVenueConfigStore(next));

// ---- API EDGE ----
// Behind the CloudFront + WAF edge (bootstrap.sh API_EDGE="true"),
// CloudFront adds X-IndieTix-Edge to every request it forwards. With
// EDGE_ORIGIN_SECRET set, anything without it was sent straight to the
// Function URL, around the firewall, and is refused. Unset (self-hosted
// installs, Liberty Hall today): no check.
function hasEdgeHeader(req) {
  const expected = process.env.EDGE_ORIGIN_SECRET;
  if (!expected) return true;
  const got = Buffer.from(String(req.headers['x-indietix-edge'] || ''));
  const want = Buffer.from(expected);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
app.use((req, res, next) => {
  if (hasEdgeHeader(req)) return next();
  return res.status(403).json({ success: false, message: 'Use this site\'s API address' });
});
// ---- END API EDGE ----

// For local development, serve static files
if (globalConfig.ENV_TYPE === 'development') {
  // Public routes that don't need authentication
  app.use('/login.html', express.static(path.join(__dirname, 'public', 'login.html')));
  app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
  app.use('/js', express.static(path.join(__dirname, 'public', 'js')));
  app.use('/img', express.static(path.join(__dirname, 'public', 'img')));
  
  // Protected routes that need authentication
  app.use('/', requireAuth, express.static(path.join(__dirname, 'public')));
}

// Fingerprint of a login's password hash, carried in its token as "sv"
// (LIVE LOGIN CHECK in requireAuth). Changes whenever the password does.
export function sessionFingerprint(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash || '')).digest('base64url').slice(0, 16);
}
// The login's current row if the token still matches it, else null.
async function currentSession(pool, decoded) {
  if (!decoded || typeof decoded.sv !== 'string') return null;
  let row;
  if (decoded.userType === 'client') {
    row = (await pool.query('SELECT "clientSecret" AS "Password" FROM "Client" WHERE "clientID" = $1', [decoded.dbName])).rows[0];
  } else if (decoded.userType === 'user' && Number.isInteger(decoded.userId)) {
    row = (await pool.query('SELECT "Password", "Permissions", "DataFilter" FROM "Users" WHERE "ID" = $1', [decoded.userId])).rows[0];
  }
  if (!row) return null;
  const want = Buffer.from(sessionFingerprint(row.Password));
  const got = Buffer.from(decoded.sv);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? row : null;
}

// Authentication middleware
const requireAuth = async (req, res, next) => {
  // Get token from Authorization header
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }
  
  try {
    // First decode the token WITHOUT verification to get the client ID
    const unverifiedDecoded = jwt.decode(token);
    
    if (!unverifiedDecoded || !unverifiedDecoded.username) {
      return res.status(401).json({ success: false, message: 'Invalid token format' });
    }
    
    // Get the client's configuration to get their JWT secret
    let clientPool;
    try {
      clientPool = await createClientDbConnection(unverifiedDecoded.username);
      await getClientConfiguration(clientPool, unverifiedDecoded.username);
    } catch (error) {
      console.error('Error retrieving client config for token verification:', error);
      if (clientPool) await clientPool.end().catch(() => {});
      return res.status(401).json({ success: false, message: 'Authentication failed' });
    }

    let decoded;
    try {
      // Now verify the token with the correct client-specific JWT secret
      decoded = jwt.verify(token, globalConfig.JWT_SECRET, { algorithms: ['HS256'] });

      // ---- LIVE LOGIN CHECK ----
      // A removed login, or one whose password changed, stops working on its
      // next request instead of lasting out its 24-hour token (security
      // review 2026-12, finding 7). The token carries a fingerprint of the
      // password hash it was issued against; permissions and data filters
      // are read fresh, so changes to a staff member apply right away.
      const session = await currentSession(clientPool, decoded);
      if (!session) {
        return res.status(401).json({ success: false, message: 'Your login has changed. Please log in again.' });
      }
      if (decoded.userType === 'user') {
        decoded.permissions = session.Permissions;
        decoded.dataFilter = session.DataFilter;
      }
      // ---- END LIVE LOGIN CHECK ----
    } finally {
      await clientPool.end().catch(() => {});
    }
    
    // Add user data to request
    req.user = decoded;
    
    // If this is a sub-user (not a client), attach their data filter
    if (decoded.userType === 'user' && decoded.dataFilter) {
      req.dataFilter = decoded.dataFilter;
    } else {
      req.dataFilter = null; // Client has no filter restrictions
    }
    
    next();
  } catch (error) {
    console.error('Token verification error:', error);
    return res.status(401).json({ success: false, message: 'Invalid or expired token' });
  }
};

// ---- SERVER-SIDE PERMISSIONS ----
// The UI's header-loader.js PAGE_ACCESS map decides what a user SEES;
// these decide what the API actually ALLOWS. Keep the two in step.
//
// Rules (decided route by route, 2026-10-29):
// - The client login (userType 'client', the venue's master account)
//   passes every permission check.
// - Sub-users pass if ANY listed flag is true. Flags are independent:
//   'admin' is NOT a superset of the others.
// - Permissions are read fresh from "Users" on every request (requireAuth's
//   LIVE LOGIN CHECK), so a change takes effect right away.
const PERMS_DOOR = ['view', 'edit', 'checkIn'];     // scanner, tickets, dashboard
const PERMS_ORDERS = ['view', 'edit'];              // order.html, reports.html
const PERMS_ANY = ['view', 'edit', 'checkIn', 'marketing', 'admin'];

const requirePermission = (...allowed) => (req, res, next) => {
  if (req.user?.userType === 'client') return next();
  let perms = req.user?.permissions || {};
  if (typeof perms === 'string') {
    try { perms = JSON.parse(perms); } catch { perms = {}; }
  }
  if (allowed.some(p => perms[p] === true)) return next();
  return res.status(403).json({
    success: false,
    returnStatus: 'failed_forbidden',
    message: 'Access denied. Insufficient permissions.'
  });
};

// True when this request has a sub-user data filter to enforce.
const hasDataFilter = (req) =>
  !!(req.dataFilter && req.dataFilter.datafilters && req.dataFilter.datafilters.length > 0);

// Whether a single ticket is visible to this request's data filter.
// column is one of the fixed identifiers below, never user input.
async function ticketPassesDataFilter(req, column, value) {
  if (!hasDataFilter(req)) return true;
  if (!['QRCode', 'ID'].includes(column)) throw new Error(`bad column ${column}`);
  const { whereClause, params } = buildDataFilterWhereClause(req.dataFilter, 2);
  const pool = await createDbConnection(req.user.dbName);
  try {
    const result = await pool.query(
      `SELECT 1 FROM "QRCodeProduct" WHERE "QRCodeProduct"."${column}" = $1 ${whereClause} LIMIT 1`,
      [value, ...params]
    );
    return result.rows.length > 0;
  } finally {
    await pool.end();
  }
}

// Whether an order (by "Order"."ID") has at least one ticket visible to
// this request's data filter -- same JOIN the GET /api/orders search uses.
async function orderPassesDataFilter(req, orderId) {
  if (!hasDataFilter(req)) return true;
  const { whereClause, params } = buildDataFilterWhereClause(req.dataFilter, 2);
  const pool = await createDbConnection(req.user.dbName);
  try {
    const result = await pool.query(
      `SELECT 1 FROM "Order" o
       INNER JOIN "QRCodeProductToOrder" pto ON o."ID" = pto."OrderID"
       INNER JOIN "QRCodeProduct" ON pto."QRCodeProductID" = "QRCodeProduct"."ID"
       WHERE o."ID" = $1 ${whereClause} LIMIT 1`,
      [orderId, ...params]
    );
    return result.rows.length > 0;
  } finally {
    await pool.end();
  }
}

// Data-filtered resources answer 404, not 403, so a filtered user can't
// probe for the existence of tickets/orders outside their filter.
const filteredNotFound = (res, what = 'Not found') =>
  res.status(404).json({ success: false, returnStatus: 'failed_not_found', message: what });

// Who actually performed an audited action, from the verified token --
// stored next to the free-text name the UI sends, which is spoofable.
const actorFromToken = (req) =>
  req.user?.userType === 'client'
    ? { userType: 'client', clientId: req.user.username }
    : { userType: 'user', userId: req.user?.userId ?? null };
// ---- END SERVER-SIDE PERMISSIONS ----

/**
 * Fetches (or decodes) a poster from any source and re-encodes it to a real
 * JPEG via sharp, regardless of the actual source format (webp, png, gif...)
 * or what a server happened to claim its Content-Type was. This is the one
 * place that normalizes poster images -- every call site that uploads a
 * poster to Square or S3 should go through here instead of trusting a
 * fetched buffer's declared format.
 *
 * OMDb/Amazon's media CDN increasingly serves posters as WebP, which Square's
 * Catalog Images API doesn't support and which doesn't render consistently
 * wherever the S3-hosted calendar poster link ends up being previewed. Sharp
 * decodes based on the real file signature, so this fixes both regardless of
 * why the source came back in an unexpected format.
 *
 * @param {Object} source - Exactly one of url / buffer / dataUrl
 * @param {string} [source.url] - URL to fetch the poster from
 * @param {Buffer} [source.buffer] - Raw poster bytes already in hand
 * @param {string} [source.dataUrl] - A data:image/...;base64,... URL
 * @param {Object} [options]
 * @param {boolean} [options.square=false] - Letterbox onto a square black
 *   canvas (preserving aspect ratio), matching the frontend's existing
 *   square-poster behavior for the Square catalog item image.
 * @param {number} [options.size=600] - Square canvas size in pixels
 * @returns {Promise<{buffer: Buffer, contentType: string, extension: string}>}
 */
async function normalizePosterImage({ url, buffer, dataUrl }, { square = false, size = 600 } = {}) {
  let inputBuffer = buffer;

  if (!inputBuffer) {
    if (dataUrl) {
      const matches = dataUrl.match(/^data:image\/\w+;base64,(.+)$/);
      if (!matches) {
        throw new Error('Invalid data URL format for poster');
      }
      inputBuffer = Buffer.from(matches[1], 'base64');
      console.log(`Decoded data URL poster, ${inputBuffer.length} bytes (pre-normalization)`);
    } else if (url) {
      // OMDB poster URLs carry the venue's API key; keep it out of the logs.
      console.log(`Downloading poster from: ${String(url).replace(/([?&]apikey=)[^&]*/i, '$1[redacted]')}`);
      const posterResponse = await fetch(url);
      if (!posterResponse.ok) {
        throw new Error(`Failed to download poster: ${posterResponse.status}`);
      }
      inputBuffer = Buffer.from(await posterResponse.arrayBuffer());
      console.log(`Downloaded poster, ${inputBuffer.length} bytes (pre-normalization)`);
    } else {
      throw new Error('normalizePosterImage requires one of: url, buffer, dataUrl');
    }
  }

  let pipeline = sharp(inputBuffer);

  if (square) {
    // Letterbox (black bars), preserving aspect ratio -- not a crop. Matches
    // getMovieInfo.js's createSquarePosterBlob behavior for consistency.
    pipeline = pipeline.resize(size, size, {
      fit: 'contain',
      background: { r: 0, g: 0, b: 0 }
    });
  } else {
    // Cap height at 1000px -- some source images (OMDB, etc.) come in oversized.
    // withoutEnlargement so smaller source images aren't upscaled.
    pipeline = pipeline.resize({ height: 1000, withoutEnlargement: true, fit: 'inside' });
  }

  const outputBuffer = await pipeline
    .withMetadata({ density: 72 })
    .jpeg({ quality: 90 })
    .toBuffer();
  console.log(`Poster normalized to ${square ? `${size}x${size} square ` : 'max 1000px height '}JPEG, ${outputBuffer.length} bytes`);

  return { buffer: outputBuffer, contentType: 'image/jpeg', extension: 'jpg' };
}

/**
 * Upload poster to S3
 * @param {Object} options - Upload options
 * @param {string} options.url - URL to download poster from (optional)
 * @param {Buffer} options.buffer - Buffer containing poster data (optional)
 * @param {string} options.dataUrl - data:image/...;base64,... URL (optional)
 * @param {string} options.filename - Suggested filename (optional, will be sanitized)
 * @param {boolean} [options.square=false] - Letterbox onto a square canvas
 * @param {string} clientId - Client ID for determining S3 bucket
 * @returns {Promise<string>} - S3 URL of uploaded poster
 */
async function uploadPosterToS3({ url, buffer, dataUrl, filename, square = false }, clientId) {
  const { buffer: posterBuffer, contentType: posterContentType, extension } =
    await normalizePosterImage({ url, buffer, dataUrl }, { square });

  // Create safe filename
  const safeFilename = filename
    ? `${filename.replace(/[^a-z0-9]/gi, '_')}_poster.${extension}`
    : `poster_${Date.now()}.${extension}`;

  const s3Key = `movie-posters/${safeFilename}`;
  const bucketName = globalConfig.S3_BUCKET_PREFIX+clientId.toLowerCase();

  // Upload to S3
  await s3.putObject({
    Bucket: bucketName,
    Key: s3Key,
    Body: posterBuffer,
    ContentType: posterContentType
  }).promise();

  const s3Url = `https://${bucketName}.s3.${globalConfig.AWS_REGION}.amazonaws.com/${s3Key}`;
  console.log(`✅ Uploaded poster to S3: ${s3Url}`);

  return s3Url;
}

// ---- DIGEST BACKGROUND IMAGE ----
// Any shape is allowed -- scaled down to fit within this max dimension
// (on whichever side is larger) if bigger, aspect ratio preserved, never
// cropped and never upscaled. The weekly digest's text-overlay offsets
// (top/right/bottom/left, in pixels) are then measured against this
// image's real resulting dimensions, not a fixed canvas -- see
// marketingEngine's generateDigestImage, which reads the actual
// width/height back out instead of assuming a constant.
const DIGEST_MAX_DIMENSION = 1024;

async function normalizeDigestBackgroundImage({ url, buffer, dataUrl }) {
  let inputBuffer = buffer;
  if (!inputBuffer) {
    if (dataUrl) {
      const matches = dataUrl.match(/^data:image\/\w+;base64,(.+)$/);
      if (!matches) throw new Error('Invalid data URL format for digest background');
      inputBuffer = Buffer.from(matches[1], 'base64');
    } else if (url) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Failed to download digest background: ${response.status}`);
      inputBuffer = Buffer.from(await response.arrayBuffer());
    } else {
      throw new Error('normalizeDigestBackgroundImage requires one of: url, buffer, dataUrl');
    }
  }

  const outputBuffer = await sharp(inputBuffer)
    .resize(DIGEST_MAX_DIMENSION, DIGEST_MAX_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .withMetadata({ density: 72 })
    .jpeg({ quality: 90 })
    .toBuffer();

  return { buffer: outputBuffer, contentType: 'image/jpeg', extension: 'jpg' };
}

async function uploadDigestBackgroundToS3({ url, buffer, dataUrl }, clientId) {
  const { buffer: bgBuffer, contentType, extension } = await normalizeDigestBackgroundImage({ url, buffer, dataUrl });

  const s3Key = `digest-backgrounds/background_${Date.now()}.${extension}`;
  const bucketName = globalConfig.S3_BUCKET_PREFIX + clientId.toLowerCase();

  await s3.putObject({
    Bucket: bucketName,
    Key: s3Key,
    Body: bgBuffer,
    ContentType: contentType
  }).promise();

  const s3Url = `https://${bucketName}.s3.${globalConfig.AWS_REGION}.amazonaws.com/${s3Key}`;
  console.log(`✅ Uploaded digest background to S3: ${s3Url}`);
  return s3Url;
}
// ---- end DIGEST BACKGROUND IMAGE ----

// Helper function to create a database connection (legacy - kept for compatibility)
function createDbConnection(dbName) {
  // This will now use the new client-specific connection method
  return createClientDbConnection(dbName);
}

// S3-specific URL encoding function (conservative approach)
function s3UrlEncode(str) {
  return str;
}

// Updated Login API endpoint - Supports both Client and User login
// Updated Login API endpoint - Supports both Client and User login
app.post('/api/login', async (req, res) => {
  const { username, password, clientId } = req.body;
  
  if (!username || !password || !clientId) {
    return res.status(400).json({ 
      success: false, 
      message: 'Username, password, and client ID are required' 
    });
  }
  
  let clientPool;
  
  try {
    console.log(`Attempting login for user: ${username} on client: ${clientId}`);
    
    // Connect to the client's database using clientId
    try {
      clientPool = await createClientDbConnection(clientId);
      
      // Get client configuration
      await getClientConfiguration(clientPool, clientId);
      
      // First, check if this is a client-level login (username === clientId)
      if (username === clientId) {
        // This might be a client login attempt
        const clientResult = await clientPool.query(
          'SELECT * FROM "Client" WHERE "clientID" = $1',
          [clientId]
        );
        
        if (clientResult.rows.length > 0) {
          const client = clientResult.rows[0];
          
          // Verify password for client
          const isValidPassword = await bcrypt.compare(password, client.clientSecret);
          
          if (isValidPassword) {
            // Generate token for client
            const token = jwt.sign(
              { 
                username: client.clientID,
                dbName: client.clientID,
                userType: 'client',
                sv: sessionFingerprint(client.clientSecret)
              },
              globalConfig.JWT_SECRET,
              { expiresIn: '24h' }
            );
            
            await clientPool.end();
            
            return res.json({ 
              success: true, 
              token,
              userType: 'client',
              message: 'Client login successful'
            });
          }
        }
      }
      
      // Not a client login, try user authentication
      // Query the Users table in the client's database
      const userResult = await clientPool.query(
        'SELECT * FROM "Users" WHERE "Username" = $1',
        [username]
      );
      
      if (userResult.rows.length > 0) {
        const user = userResult.rows[0];
        
        // Verify password for user
        const isValidPassword = await bcrypt.compare(password, user.Password);
        
        if (isValidPassword) {
          // Generate token for user with dataFilter
          const token = jwt.sign(
            { 
              //username: user.Username,
              username: clientId,
              dbName: clientId, // Use the clientId as the database name
              userType: 'user',
              userId: user.ID,
              dataFilter: user.DataFilter,
              permissions: user.Permissions,
              sv: sessionFingerprint(user.Password)
            },
            globalConfig.JWT_SECRET,
            { expiresIn: '24h' }
          );
          
          await clientPool.end();
          
          return res.json({ 
            success: true, 
            token,
            userType: 'user',
            message: 'User login successful'
          });
        }
      }
      
      // Neither client nor user found, or password was invalid
      await clientPool.end();
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid username or password' 
      });
      
    } catch (connectionError) {
      console.error(`Login attempt failed for ${username} on client ${clientId}:`, connectionError);
      if (clientPool) await clientPool.end();
      return res.status(401).json({ 
        success: false, 
        message: 'Invalid credentials or client ID'
      });
    }
    
  } catch (error) {
    console.error('Login error:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({ 
      success: false, 
      message: 'Internal server error' 
    });
  }
});

// ---- PASSWORD RESET ----
// Reset links are sealed tokens (AES-GCM: can't be read or altered; the old
// AES-CBC links could be bit-flipped to aim at a similar email). Each names
// one login (Users.ID), expires in 30 minutes, and carries a fingerprint of
// that login's current password hash, so a link stops working once it has
// been used (or the password changed some other way). A reset changes only
// that login, never every login that shares the email.
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const PASSWORD_RESET_PURPOSE = 'password-reset';
export const MIN_PASSWORD_LENGTH = 10;
function passwordResetKey(secret) {
  return crypto.createHash('sha256').update(`indietix-password-reset:${secret}`).digest();
}
function passwordFingerprint(hash) {
  return crypto.createHash('sha256').update(String(hash || '')).digest('base64url').slice(0, 16);
}

// Forgot Password endpoint - sends reset email
app.post('/api/forgot-password', async (req, res) => {
  const { email, clientId } = req.body;
  
  if (!email || !clientId) {
    return res.status(400).json({
      success: false,
      message: 'Email and client ID are required'
    });
  }
  
  let clientPool;
  
  try {
    // Connect to client database
    clientPool = await createClientDbConnection(clientId);
    
    // Get client configuration for email settings and password reset secret
    await getClientConfiguration(clientPool, clientId);
    if (!globalConfig.PASSWORD_RESET_SECRET) throw new Error('PASSWORD_RESET_SECRET is not set for this venue');
    
    // Every login with this email (families and small venues share one)
    const userResult = await clientPool.query(
      'SELECT "ID", "Username", "FirstName", "Password" FROM "Users" WHERE lower("Email") = lower($1) ORDER BY "ID"',
      [String(email).trim()]
    );
    
    if (userResult.rows.length === 0) {
      // Don't reveal if email doesn't exist (security best practice)
      await clientPool.end();
      return res.json({
        success: true,
        message: 'If that email exists, a password reset link has been sent'
      });
    }
    
    // One link per login, each changing only that login
    const key = passwordResetKey(globalConfig.PASSWORD_RESET_SECRET);
    const links = userResult.rows.map(user => {
      const resetToken = sealToken({ p: PASSWORD_RESET_PURPOSE, c: clientId, u: user.ID, f: passwordFingerprint(user.Password) }, key, PASSWORD_RESET_TTL_MS);
      const url = `${globalConfig.STATIC_WEBSITE_URL}/reset-password.html?token=${encodeURIComponent(resetToken)}&client=${encodeURIComponent(clientId)}`;
      return userResult.rows.length > 1 ? `Login "${user.Username}":\n${url}` : url;
    });
    const firstName = userResult.rows.length === 1 && userResult.rows[0].FirstName ? ` ${userResult.rows[0].FirstName}` : '';
    
    // Send email with reset link
    const emailBody = `
Hello${firstName},

You requested a password reset for your account. Click the link below to reset your password:

${links.join('\n\n')}

This link will expire in 30 minutes and works once.

If you didn't request this reset, please ignore this email.

Best regards,
IndieTix Team
    `;
    
    await sendEmailWithMultipleAttachments(
      // Same sender as every other email; EMAIL_FROM is the older key some configs still have.
      globalConfig.SENDER_EMAIL || globalConfig.EMAIL_FROM || 'noreply@indietix.net',
      email,
      'Password Reset Request',
      emailBody,
      []
    );
    
    await clientPool.end();
    
    return res.json({
      success: true,
      message: 'If that email exists, a password reset link has been sent'
    });
    
  } catch (error) {
    console.error('Forgot password error:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error processing password reset request'
    });
  }
});

// Reset Password endpoint - verifies token and updates password
app.post('/api/reset-password', async (req, res) => {
  const { token, email, password, repeatPassword, clientId } = req.body;
  
  if (!token || !email || !password || !repeatPassword || !clientId) {
    return res.status(400).json({
      success: false,
      message: 'All fields are required'
    });
  }
  
  if (password !== repeatPassword) {
    return res.status(400).json({
      success: false,
      message: 'Passwords do not match'
    });
  }

  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > 200) {
    return res.status(400).json({
      success: false,
      message: `Use a password of at least ${MIN_PASSWORD_LENGTH} characters.`
    });
  }
  
  let clientPool;
  
  try {
    // Connect to client database
    clientPool = await createClientDbConnection(clientId);
    
    // Get client configuration for password reset secret
    await getClientConfiguration(clientPool, clientId);
    const payload = globalConfig.PASSWORD_RESET_SECRET
      ? openToken(token, passwordResetKey(globalConfig.PASSWORD_RESET_SECRET), PASSWORD_RESET_PURPOSE)
      : null;
    
    if (!payload || payload.c !== clientId || !Number.isInteger(payload.u)) {
      await clientPool.end();
      return res.status(400).json({
        success: false,
        message: 'Invalid or expired reset link. Request a new one.'
      });
    }

    const { rows } = await clientPool.query('SELECT "ID", "Email", "Password" FROM "Users" WHERE "ID" = $1', [payload.u]);
    const user = rows[0];
    // Same answer for a used link, a changed password and a wrong email
    if (!user || passwordFingerprint(user.Password) !== payload.f
        || String(user.Email || '').trim().toLowerCase() !== String(email).trim().toLowerCase()) {
      await clientPool.end();
      return res.status(400).json({
        success: false,
        message: 'This reset link has already been used, has expired, or is for a different email. Request a new one.'
      });
    }
    
    // Hash new password
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Only this login, and only if nobody used the link in the meantime
    const updateResult = await clientPool.query(
      'UPDATE "Users" SET "Password" = $1, "UpdatedDate" = $2 WHERE "ID" = $3 AND "Password" = $4 RETURNING "ID"',
      [hashedPassword, new Date(), user.ID, user.Password]
    );
    
    if (updateResult.rows.length === 0) {
      await clientPool.end();
      return res.status(400).json({
        success: false,
        message: 'This reset link has already been used. Request a new one.'
      });
    }
    
    await clientPool.end();
    
    return res.json({
      success: true,
      message: 'Password reset successfully'
    });
    
  } catch (error) {
    console.error('Reset password error:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error resetting password'
    });
  }
});
// ---- END PASSWORD RESET ----

// User Management Endpoints (Client-only access)

// Middleware to check if user is a client (not a sub-user)
const requireClientAuth = (req, res, next) => {
  if (req.user.userType !== 'client') {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Client privileges required.'
    });
  }
  next();
};

// ---- DATA FILTER EVENT OPTIONS ----
// Event names for the data-filter pickers (User Management, API Keys): every
// ticketed Square catalog item (so a promoter's account can be set up before
// their show's first sale) plus every name already on a sold ticket (so past,
// archived shows stay pickable). Square being unreachable only drops the
// catalog half. Names match "QRCodeProduct"."ProductName", which
// getSquareOrders copies from the Square item name.
app.get('/api/data-filter/events', requireAuth, requireClientAuth, async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    const sold = await userPool.query(
      `SELECT DISTINCT "ProductName" FROM "QRCodeProduct" WHERE "ProductName" IS NOT NULL`
    );
    await userPool.end();
    userPool = null;

    const names = new Set(sold.rows.map(r => r.ProductName));
    if (globalConfig.SQUARE_ACCESS_TOKEN) {
      try {
        const targetCategories = globalConfig.TARGET_CATEGORIES
          ? globalConfig.TARGET_CATEGORIES.split(',').map(c => c.trim())
          : ['Cinema', 'Events'];
        const items = await searchMarketingCatalogItems(globalConfig.SQUARE_ACCESS_TOKEN, targetCategories);
        items.forEach(item => { if (item.name && item.name !== '(untitled)') names.add(item.name); });
      } catch (error) {
        console.error('Data filter events: Square catalog unavailable, using sold tickets only:', error.message);
      }
    }
    return res.json({ success: true, events: [...names].sort((x, y) => x.localeCompare(y)) });
  } catch (error) {
    console.error('Error loading data filter events:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error loading events' });
  }
});
// ---- END DATA FILTER EVENT OPTIONS ----

// Get all users for a client
app.get('/api/users', requireAuth, requireClientAuth, async (req, res) => {
  let userPool;
  
  try {
    userPool = await createDbConnection(req.user.dbName);
    
    const result = await userPool.query(
      'SELECT "ID", "Username", "Email", "FirstName", "LastName", "Permissions", "DataFilter", "CreatedDate", "UpdatedDate" FROM "Users" ORDER BY "ID"'
    );
    
    await userPool.end();
    
    return res.json({
      success: true,
      users: result.rows
    });
    
  } catch (error) {
    console.error('Error fetching users:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error fetching users'
    });
  }
});


// Create a new user
app.post('/api/users', requireAuth, requireClientAuth, async (req, res) => {
  const { username, password, email, firstName, lastName, permissions, dataFilter } = req.body;
  
  if (!username || !password || !email) {
    return res.status(400).json({
      success: false,
      message: 'Username, password, and email are required'
    });
  }
  
  let userPool;
  
  try {
    userPool = await createDbConnection(req.user.dbName);
    
    // Check if username already exists
    const existingUser = await userPool.query(
      'SELECT "ID" FROM "Users" WHERE "Username" = $1',
      [username]
    );
    
    if (existingUser.rows.length > 0) {
      await userPool.end();
      return res.status(400).json({
        success: false,
        message: 'Username already exists'
      });
    }
    
    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Insert new user
    const result = await userPool.query(
      `INSERT INTO "Users" ("Username", "Password", "Email", "FirstName", "LastName", "Permissions", "DataFilter", "CreatedDate", "UpdatedDate")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING "ID", "Username", "Email", "FirstName", "LastName", "Permissions", "DataFilter", "CreatedDate", "UpdatedDate"`,
      [username, hashedPassword, email, firstName, lastName, permissions || { view: true, edit: false, checkIn: false }, dataFilter || { datafilters: [] }, new Date(), new Date()]
    );
    
    await userPool.end();
    
    return res.json({
      success: true,
      user: result.rows[0],
      message: 'User created successfully'
    });
    
  } catch (error) {
    console.error('Error creating user:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error creating user'
    });
  }
});

// Update a user
app.put('/api/users/:userId', requireAuth, requireClientAuth, async (req, res) => {
  const { userId } = req.params;
  const { username, password, email, firstName, lastName, permissions, dataFilter } = req.body;
  
  if (!userId) {
    return res.status(400).json({
      success: false,
      message: 'User ID is required'
    });
  }
  
  let userPool;
  
  try {
    userPool = await createDbConnection(req.user.dbName);
    
    // Build update query dynamically based on provided fields
    const updates = [];
    const values = [];
    let paramIndex = 1;
    
    if (username) {
      updates.push(`"Username" = $${paramIndex++}`);
      values.push(username);
    }
    
    if (password) {
      const hashedPassword = await bcrypt.hash(password, 10);
      updates.push(`"Password" = $${paramIndex++}`);
      values.push(hashedPassword);
    }
    
    if (email) {
      updates.push(`"Email" = $${paramIndex++}`);
      values.push(email);
    }
    
    if (firstName !== undefined) {
      updates.push(`"FirstName" = $${paramIndex++}`);
      values.push(firstName);
    }
    
    if (lastName !== undefined) {
      updates.push(`"LastName" = $${paramIndex++}`);
      values.push(lastName);
    }
    
    if (permissions) {
      updates.push(`"Permissions" = $${paramIndex++}`);
      values.push(permissions);
    }
    
    if (dataFilter) {
      updates.push(`"DataFilter" = $${paramIndex++}`);
      values.push(dataFilter);
    }
    
    updates.push(`"UpdatedDate" = $${paramIndex++}`);
    values.push(new Date());
    
    values.push(userId);
    
    const result = await userPool.query(
      `UPDATE "Users" SET ${updates.join(', ')} WHERE "ID" = $${paramIndex} 
       RETURNING "ID", "Username", "Email", "FirstName", "LastName", "Permissions", "DataFilter", "CreatedDate", "UpdatedDate"`,
      values
    );
    
    await userPool.end();
    
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    return res.json({
      success: true,
      user: result.rows[0],
      message: 'User updated successfully'
    });
    
  } catch (error) {
    console.error('Error updating user:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error updating user'
    });
  }
});

// Delete a user
app.delete('/api/users/:userId', requireAuth, requireClientAuth, async (req, res) => {
  const { userId } = req.params;
  
  if (!userId) {
    return res.status(400).json({
      success: false,
      message: 'User ID is required'
    });
  }
  
  let userPool;
  
  try {
    userPool = await createDbConnection(req.user.dbName);
    
    const result = await userPool.query(
      'DELETE FROM "Users" WHERE "ID" = $1 RETURNING "ID"',
      [userId]
    );
    
    await userPool.end();
    
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }
    
    return res.json({
      success: true,
      message: 'User deleted successfully'
    });
    
  } catch (error) {
    console.error('Error deleting user:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      message: 'Error deleting user'
    });
  }
});

// Pre-signed URL generation endpoint
app.post('/api/presigned-download', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  try {
    const { qrCode } = req.body;
    
    if (!qrCode) {
      return res.status(400).json({ 
        success: false, 
        message: 'QR code is required' 
      });
    }

    console.log('Generating pre-signed URL for QR Code:', qrCode);
    console.log('Username from JWT:', req.user.username);

    // Verify the QR code exists in the user's database (optional security check)
    let userPool;
    try {
      userPool = await createDbConnection(req.user.dbName);
      const checkResult = await userPool.query(
        'SELECT "ID", "Status" FROM "QRCodeProduct" WHERE "QRCode" = $1',
        [qrCode]
      );
      
      if (checkResult.rows.length === 0 || !(await ticketPassesDataFilter(req, 'QRCode', qrCode))) {
        await userPool.end();
        return res.status(404).json({ 
          success: false, 
          message: 'QR code not found' 
        });
      }

      // Check if the ticket is refunded
      const qrCodeRecord = checkResult.rows[0];
      const status = qrCodeRecord.Status || 'valid';
      
      if (status === 'refunded') {
        await userPool.end();
        return res.status(403).json({ 
          success: false, 
          message: 'Cannot download refunded ticket' 
        });
      }

      await userPool.end();
    } catch (dbError) {
      console.error('Database verification error:', dbError);
      if (userPool) await userPool.end();
      return res.status(500).json({ 
        success: false, 
        message: 'Database verification failed' 
      });
    }

    // Construct the S3 object key
    const encodedQrCode = "QR-Ticket-"+s3UrlEncode(qrCode);
    const objectKey = `tickets-out/${encodedQrCode}.pdf`;
    const bucketName = globalConfig.S3_BUCKET_PREFIX+req.user.username.toLowerCase();

    console.log('S3 Bucket:', bucketName);
    console.log('S3 Object Key:', objectKey);

    // Generate pre-signed URL
    const params = {
      Bucket: bucketName,
      Key: objectKey,
      Expires: 300, // URL expires in 5 minutes (300 seconds)
      ResponseContentDisposition: `attachment; filename="ticket-${qrCode}.pdf"`
    };

    const signedUrl = await s3.getSignedUrlPromise('getObject', params);

    console.log('Pre-signed URL generated successfully');

    return res.json({
      success: true,
      downloadUrl: signedUrl,
      expiresIn: 300,
      message: 'Pre-signed URL generated successfully'
    });

  } catch (error) {
    console.error('Error generating pre-signed URL:', error);
    return res.status(500).json({ 
      success: false, 
      message: 'Failed to generate download URL',
      error: error.message
    });
  }
});

// Get presigned URL for uploading files to S3
// ---- OMDB MOVIE LOOKUP ----
// Add Movie looks movies up through these routes instead of calling OMDB from
// the browser, so the venue's OMDB_API_KEY (Client Settings) never ships to
// the page. Same `edit` permission as creating the movie.
const OMDB_API_URL = 'https://www.omdbapi.com/';
const OMDB_POSTER_URL = 'https://img.omdbapi.com/';
const IMDB_ID_PATTERN = /^tt\d{5,10}$/;

// The current venue's OMDB poster URL for an IMDb id, or null when no key is set.
function omdbPosterUrl(imdbID) {
  if (!globalConfig.OMDB_API_KEY || !IMDB_ID_PATTERN.test(String(imdbID))) return null;
  return `${OMDB_POSTER_URL}?i=${encodeURIComponent(imdbID)}&h=600&apikey=${encodeURIComponent(globalConfig.OMDB_API_KEY)}`;
}

// Loads the venue's config and answers 400 when it has no OMDB key. Returns
// the key, or null after responding.
async function requireOmdbKey(req, res) {
  const pool = await createDbConnection(req.user.dbName);
  try {
    await getClientConfiguration(pool, req.user.dbName);
  } finally {
    await pool.end();
  }
  if (!globalConfig.OMDB_API_KEY) {
    res.status(400).json({ Response: 'False', Error: 'Movie lookup needs an OMDB API key: add OMDB_API_KEY in Client Settings' });
    return null;
  }
  return globalConfig.OMDB_API_KEY;
}

app.get('/api/omdb/search', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    const title = String(req.query.title || '').trim();
    const year = String(req.query.year || '').trim();
    if (!title) return res.status(400).json({ Response: 'False', Error: 'A title is required' });
    if (year && !/^\d{4}$/.test(year)) return res.status(400).json({ Response: 'False', Error: 'Year must be four digits' });
    const key = await requireOmdbKey(req, res);
    if (!key) return;
    const params = new URLSearchParams({ apikey: key, s: title, type: 'movie' });
    if (year) params.set('y', year);
    const response = await fetch(`${OMDB_API_URL}?${params}`);
    return res.status(response.ok ? 200 : 502).json(await response.json());
  } catch (error) {
    console.error('OMDB search failed:', error.message);
    return res.status(502).json({ Response: 'False', Error: 'Movie search is unavailable right now' });
  }
});

app.get('/api/omdb/movie/:imdbID', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    if (!IMDB_ID_PATTERN.test(req.params.imdbID)) return res.status(400).json({ Response: 'False', Error: 'Invalid IMDb id' });
    const key = await requireOmdbKey(req, res);
    if (!key) return;
    const params = new URLSearchParams({ apikey: key, i: req.params.imdbID, plot: 'full' });
    const response = await fetch(`${OMDB_API_URL}?${params}`);
    return res.status(response.ok ? 200 : 502).json(await response.json());
  } catch (error) {
    console.error('OMDB lookup failed:', error.message);
    return res.status(502).json({ Response: 'False', Error: 'Movie details are unavailable right now' });
  }
});

// The poster comes back as base64 JSON rather than raw bytes, so it works
// through the Lambda Function URL without binary-response setup.
app.get('/api/omdb/poster/:imdbID', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    if (!IMDB_ID_PATTERN.test(req.params.imdbID)) return res.status(400).json({ success: false, message: 'Invalid IMDb id' });
    const key = await requireOmdbKey(req, res);
    if (!key) return;
    const response = await fetch(omdbPosterUrl(req.params.imdbID));
    if (!response.ok) return res.status(404).json({ success: false, message: 'No poster for this movie' });
    const contentType = response.headers.get('content-type') || 'image/jpeg';
    if (!contentType.startsWith('image/')) return res.status(404).json({ success: false, message: 'No poster for this movie' });
    const data = Buffer.from(await response.arrayBuffer()).toString('base64');
    return res.json({ success: true, contentType, data });
  } catch (error) {
    console.error('OMDB poster fetch failed:', error.message);
    return res.status(502).json({ success: false, message: 'Poster is unavailable right now' });
  }
});
// ---- END OMDB MOVIE LOOKUP ----

// ---- INTEGRATION STATUS ----
// Add Movie / Add Event ask which integrations the venue has set up, so they
// can warn up front and disable the Google Calendar checkbox instead of
// "succeeding" at something that was never configured. Booleans only --
// never the values themselves. New clients start with "updateWithReal..."
// placeholders (clientSetup's default config), which count as not set.
function isIntegrationValueSet(value) {
  if (value && typeof value === 'object') return Object.keys(value).length > 0;
  const text = String(value ?? '').trim();
  return text !== '' && !text.startsWith('updateWithReal');
}

function isCalendarConfigured(calendarId) {
  return isIntegrationValueSet(globalConfig.GOOGLE_SERVICE_ACCOUNT_KEY) && isIntegrationValueSet(calendarId);
}

app.get('/api/integrations/status', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    const pool = await createDbConnection(req.user.dbName);
    try {
      await getClientConfiguration(pool, req.user.dbName);
    } finally {
      await pool.end();
    }
    return res.json({
      success: true,
      omdb: isIntegrationValueSet(globalConfig.OMDB_API_KEY),
      cinemaCalendar: isCalendarConfigured(globalConfig.CINEMA_CALENDAR_ID),
      eventCalendar: isCalendarConfigured(globalConfig.EVENT_CALENDAR_ID)
    });
  } catch (error) {
    console.error('Integration status check failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not check integration settings' });
  }
});
// ---- END INTEGRATION STATUS ----

app.post('/api/presigned-upload', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    const { fileName, contentType, folder } = req.body;
    
    if (!fileName) {
      return res.status(400).json({ 
        success: false, 
        error: 'File name is required' 
      });
    }
    
    // Poster images only, and the upload must be sent as that type (S3
    // stores and serves whatever type the link was signed for). No SVG:
    // it can carry script.
    const UPLOAD_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
    if (!UPLOAD_TYPES[contentType]) {
      return res.status(400).json({
        success: false,
        error: 'Only JPEG, PNG, WebP or GIF images are allowed'
      });
    }
    
    // The caller doesn't get to pick where in the bucket this lands:
    // ticket PDFs live in the same bucket (tickets-out/), and a presigned
    // PUT into that prefix would let any editor overwrite a real ticket.
    // Every real caller sends 'movie-posters'.
    const UPLOAD_FOLDER = 'movie-posters';
    if (folder && folder !== UPLOAD_FOLDER) {
      return res.status(400).json({
        success: false,
        error: `Uploads are only allowed to ${UPLOAD_FOLDER}/`
      });
    }

    console.log(`Generating presigned upload URL for: ${fileName}`);
    
    // Safe name, plus a random part so one upload can't replace another
    // poster that has the same name
    const baseName = String(fileName).replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[^a-z0-9.-]/gi, '_').slice(0, 120) || 'poster';
    const safeFilename = `${baseName}_${crypto.randomBytes(6).toString('hex')}.${UPLOAD_TYPES[contentType]}`;
    const s3Key = `${UPLOAD_FOLDER}/${safeFilename}`;
    const bucketName = globalConfig.S3_BUCKET_PREFIX+req.user.username.toLowerCase();
    
    // Generate presigned URL for PUT operation
    const params = {
      Bucket: bucketName,
      Key: s3Key,
      Expires: 300, // URL expires in 5 minutes
      ContentType: contentType
    };
    
    const uploadUrl = await s3.getSignedUrlPromise('putObject', params);
    
    // Calculate final S3 URL
    const s3Url = `https://${bucketName}.s3.${globalConfig.AWS_REGION}.amazonaws.com/${s3Key}`;
    
    console.log('Presigned upload URL generated successfully');
    
    return res.json({
      success: true,
      uploadUrl: uploadUrl,
      fileUrl: s3Url,
      expiresIn: 300,
      message: 'Presigned URL generated successfully'
    });
    
  } catch (error) {
    console.error('Error generating presigned upload URL:', error);
    return res.status(500).json({ 
      success: false, 
      error: 'Failed to generate upload URL',
      details: error.message
    });
  }
});

// Login page route
app.get('/login', async (req, res) => {
  // Redirect to the venue's own hosted login page. Only /login?client=<id>
  // knows which venue that is (settings are per request now, never left over
  // from another venue's request); without it, fail explicitly rather than
  // guess.
  const clientId = typeof req.query.client === 'string' ? req.query.client : '';
  if (!/^[A-Za-z0-9]+$/.test(clientId) || isReservedClientIdForLogin(clientId)) {
    return res.status(503).send('Service temporarily unavailable, please try again.');
  }
  let pool;
  try {
    pool = await createClientDbConnection(clientId);
    const config = await getClientConfiguration(pool, clientId);
    if (!config.STATIC_WEBSITE_URL) return res.status(503).send('Service temporarily unavailable, please try again.');
    return res.redirect(`${config.STATIC_WEBSITE_URL}/login.html?client=${encodeURIComponent(clientId)}`);
  } catch {
    return res.status(503).send('Service temporarily unavailable, please try again.');
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
});
function isReservedClientIdForLogin(clientId) {
  return ['indietix', 'postgres', 'rdsadmin', 'template0', 'template1'].includes(clientId.toLowerCase());
}

// Logout endpoint
app.get('/api/logout', (req, res) => {
  // With JWT, we don't need to do anything server-side for logout
  // The client will handle removing the token
  res.json({ success: true, message: 'Logged out successfully' });
});

// Create a simple API endpoint for health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});


app.get('/api/orders', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  let userPool;
  try {
    const { search, startDate, endDate } = req.query;
    console.log('GET /api/orders — search:', search, 'dates:', { startDate, endDate });
    // ---- ORDER <-> TICKET LINKS: ?order=<Order.ID> lists just that order ----
    const onlyOrderId = orderIdParam(req.query.order);
    if (onlyOrderId === false) return res.status(400).json({ error: 'order must be an order number from this list' });

    userPool = await createDbConnection(req.user.dbName);

    // --- parameterised clause builders ---
    let queryParams = [];
    let searchClause = '';
    let dateClause = '';

    // Search: same 5 fields, single param reused across OR branches
    if (search) {
      const idx = queryParams.length + 1;
      searchClause = ` AND (
        o."OrderID"      ILIKE $${idx} OR
        o."FirstName"    ILIKE $${idx} OR
        o."LastName"     ILIKE $${idx} OR
        o."EmailAddress" ILIKE $${idx} OR
        o."PhoneNumber"  ILIKE $${idx}
      )`;
      queryParams.push(`%${search}%`);
    }

    // Date range: up to two params depending on which bounds are present
    if (startDate && endDate) {
      const start = new Date(startDate);
      const end   = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      dateClause = ` AND o."CreatedDate" BETWEEN $${queryParams.length + 1} AND $${queryParams.length + 2}`;
      queryParams.push(start, end);
    } else if (startDate) {
      dateClause = ` AND o."CreatedDate" >= $${queryParams.length + 1}`;
      queryParams.push(new Date(startDate));
    } else if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      dateClause = ` AND o."CreatedDate" <= $${queryParams.length + 1}`;
      queryParams.push(end);
    }

    if (onlyOrderId) {
      dateClause += ` AND o."ID" = $${queryParams.length + 1}`;
      queryParams.push(onlyOrderId);
    }

    // --- data-filter JOIN + WHERE (sub-users only, conditional) ---
    let joinClause        = '';
    let dataFilterClause  = '';

    if (req.dataFilter && req.dataFilter.datafilters && req.dataFilter.datafilters.length > 0) {
      // JOIN is only needed when filtering by product attributes
      joinClause = `
        INNER JOIN "QRCodeProductToOrder" pto        ON o."ID" = pto."OrderID"
        INNER JOIN "QRCodeProduct"                   ON pto."QRCodeProductID" = "QRCodeProduct"."ID"
      `;

      // buildDataFilterWhereClause needs to know where to start numbering its own $N params
      const { whereClause: dfClause, params: filterParams } = buildDataFilterWhereClause(
        req.dataFilter,
        queryParams.length + 1
      );
      dataFilterClause = dfClause;
      queryParams.push(...filterParams);
    }

    // Hard cap on rows returned. Without a date filter this query can span a
    // venue's entire order history; each row carries a full OrderMetaData JSON
    // blob, and an unbounded result set has blown past Lambda's 6MB synchronous
    // response payload limit (crashes with 413 RequestEntityTooLarge before the
    // client ever sees a normal HTTP error).
    // With ?page, one page plus the total count; without it, the newest 500 as before.
    const paging = listPaging(req.query);
    if (paging) {
      const where = `FROM "Order" o ${joinClause} WHERE 1=1 ${searchClause} ${dateClause} ${dataFilterClause}`;
      const countResult = await userPool.query(`SELECT count(DISTINCT o."ID")::int AS total ${where}`, queryParams);
      const pageResult = await userPool.query(
        `SELECT DISTINCT o.* ${where} ORDER BY o."ID" DESC LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}`,
        [...queryParams, paging.pageSize, paging.offset]);
      await userPool.end();
      return res.json({ orders: pageResult.rows, total: countResult.rows[0].total, page: paging.page, pageSize: paging.pageSize, truncated: false });
    }

    const ORDERS_QUERY_LIMIT = 500;
    const limitIdx = queryParams.length + 1;
    queryParams.push(ORDERS_QUERY_LIMIT + 1); // fetch one extra to detect truncation

    // --- single query, all clauses slotted in ---
    const query = `
      SELECT DISTINCT o.*
      FROM "Order" o
      ${joinClause}
      WHERE 1=1
      ${searchClause}
      ${dateClause}
      ${dataFilterClause}
      ORDER BY o."ID" DESC
      LIMIT $${limitIdx}
    `;

    console.log('GET /api/orders — query:', query, 'params:', queryParams);

    const result = await userPool.query(query, queryParams);
    await userPool.end();

    const truncated = result.rows.length > ORDERS_QUERY_LIMIT;
    const rows = truncated ? result.rows.slice(0, ORDERS_QUERY_LIMIT) : result.rows;

    return res.json({ orders: rows, truncated, limit: ORDERS_QUERY_LIMIT });

  } catch (error) {
    console.error('Error fetching orders:', error);
    if (userPool) await userPool.end();
    res.status(500).json({ error: 'Internal server error', details: error.message });
  }
});

// API route to get all QRCode products with optional search and date filtering
// ---- LIST PAGING ----
// The ticket and order lists page on the server when asked (?page=&pageSize=),
// returning { <items>, total, page, pageSize }. Without ?page the ticket list
// is returned whole, as before, unless it's too big for one Lambda response
// (6 MB), in which case it's refused with a message to narrow the dates.
const LIST_PAGE_SIZES = [25, 50, 100, 200];
const LIST_DEFAULT_PAGE_SIZE = 100;
const TICKET_LIST_MAX_ROWS = 7500; // about 650 bytes a ticket, so about 5 MB
function listPaging(query) {
  if (query.page === undefined) return null;
  const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
  const pageSize = LIST_PAGE_SIZES.includes(Number(query.pageSize)) ? Number(query.pageSize) : LIST_DEFAULT_PAGE_SIZE;
  return { page, pageSize, offset: (page - 1) * pageSize };
}
// The same text the QRCodeProduct model's date getters produce, from one
// shared formatter each (toLocaleString builds a new one per call, which was
// most of the time spent listing thousands of tickets).
const PURCHASE_DATE_FORMAT = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Chicago' });
const SHOW_DATE_FORMAT = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
function formatListDate(value, format) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Invalid Date' : format.format(date);
}
/** A raw QRCodeProduct row (model attribute names) shaped like the model's toJSON(). */
function ticketListRow(row) {
  return {
    ...row,
    purchaseDate: formatListDate(row.purchaseDate, PURCHASE_DATE_FORMAT),
    expirationDate: formatListDate(row.expirationDate, PURCHASE_DATE_FORMAT),
    productDate: formatListDate(row.productDate, SHOW_DATE_FORMAT)
  };
}
// ---- END LIST PAGING ----

app.get('/api/products', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  try {
    const { search, startDate, endDate } = req.query;
    console.log('Search query:', search);
    // ---- ORDER <-> TICKET LINKS: ?order=<Order.ID> lists that order's tickets ----
    const onlyOrderId = orderIdParam(req.query.order);
    if (onlyOrderId === false) return res.status(400).json({ error: 'order must be an order number from this list' });
    console.log('Date range:', { startDate, endDate });
    
    // Add debug logging here
    console.log('About to get database credentials for:', req.user.dbName);
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    console.log('Retrieved credentials:', { 
      host: dbCredentials.host, 
      port: dbCredentials.port,
      database: req.user.dbName 
    });
    
    console.log('About to initialize model for client');
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    console.log('Model initialized successfully');
    
    let whereClause = {};
    let andConditions = [];
    
    // Add search conditions if search term provided
    if (search) {
      andConditions.push({
        [Sequelize.Op.or]: [
          { ProductDetails: { [Sequelize.Op.iLike]: `%${search}%` } },
          { ProductName: { [Sequelize.Op.iLike]: `%${search}%` } },
          { EmailAddress: { [Sequelize.Op.iLike]: `%${search}%` } },
          { PhoneNumber: { [Sequelize.Op.iLike]: `%${search}%` } },
          { FirstName: { [Sequelize.Op.iLike]: `%${search}%` } },
          { LastName: { [Sequelize.Op.iLike]: `%${search}%` } }
        ]
      });
    }
    
    if (onlyOrderId) {
      // onlyOrderId is a validated positive integer, so inlining it is safe.
      andConditions.push({ id: { [Sequelize.Op.in]: Sequelize.literal(`(SELECT "QRCodeProductID" FROM "QRCodeProductToOrder" WHERE "OrderID" = ${onlyOrderId})`) } });
    }

    // Add date range filtering if provided
    if (startDate || endDate) {
      let dateCondition = {};
      
      if (startDate && endDate) {
        // Both start and end date provided
        const start = new Date(startDate);
        const end = new Date(endDate);
        // Set end date to end of day
        end.setHours(23, 59, 59, 999);
        
        dateCondition = {
          ProductDate: { [Sequelize.Op.between]: [start, end] }
        };
      } else if (startDate) {
        // Only start date provided
        const start = new Date(startDate);
        dateCondition = {
          ProductDate: { [Sequelize.Op.gte]: start }
        };
      } else if (endDate) {
        // Only end date provided
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateCondition = {
          ProductDate: { [Sequelize.Op.lte]: end }
        };
      }
      
      andConditions.push(dateCondition);
    }
    
    // Build final where clause
    if (andConditions.length > 0) {
      if (andConditions.length === 1) {
        whereClause = andConditions[0];
      } else {
        whereClause = {
          [Sequelize.Op.and]: andConditions
        };
      }
    }
    
    // Apply user data filters if they exist (for sub-users)
    if (req.dataFilter && req.dataFilter.datafilters && req.dataFilter.datafilters.length > 0) {
      console.log('Applying user data filters:', JSON.stringify(req.dataFilter, null, 2));
      
      const orConditions = [];
      
      for (const filter of req.dataFilter.datafilters) {
        const filterConditions = {};
        
        // Date filter - use Sequelize's date comparison with CAST to DATE
        if (filter.date) {
          // Use sequelize.where with sequelize.fn to cast to DATE
          filterConditions[Sequelize.Op.and] = [
            Sequelize.where(
              Sequelize.fn('DATE', Sequelize.col('ProductDate')),
              filter.date
            )
          ];
        }
        
        // Event name filter - case-insensitive
        if (filter.event || filter.eventContains) {
          const nameConditions = [];
          if (filter.event) nameConditions.push({ [Sequelize.Op.iLike]: eventExactPattern(filter.event) });
          if (filter.eventContains) nameConditions.push({ [Sequelize.Op.iLike]: eventContainsPattern(filter.eventContains) });
          filterConditions.ProductName = { [Sequelize.Op.and]: nameConditions };
        }
        
        // Event type filter - case-insensitive
        if (filter.eventType) {
          filterConditions.ProductType = { [Sequelize.Op.iLike]: normalizeEventType(filter.eventType) };
        }
        
        if (Object.keys(filterConditions).length > 0) {
          orConditions.push(filterConditions);
        }
      }
      
      // Combine user filters with existing conditions
      if (orConditions.length > 0) {
        console.log('User filter OR conditions:', JSON.stringify(orConditions, null, 2));
        
        if (Object.keys(whereClause).length > 0) {
          whereClause = {
            [Sequelize.Op.and]: [
              whereClause,
              { [Sequelize.Op.or]: orConditions }
            ]
          };
        } else {
          whereClause = { [Sequelize.Op.or]: orConditions };
        }
      }
    }
    
    console.log('Final where clause:', JSON.stringify(whereClause, null, 2));
    
    const paging = listPaging(req.query);
    const total = await QRCodeProduct.count({ where: whereClause });
    if (!paging && total > TICKET_LIST_MAX_ROWS) {
      return res.status(413).json({
        error: 'too_many_tickets', total, limit: TICKET_LIST_MAX_ROWS,
        message: `${total.toLocaleString('en-US')} tickets match, more than can be shown at once (${TICKET_LIST_MAX_ROWS.toLocaleString('en-US')}). Choose a shorter date range.`
      });
    }
    // raw: plain rows under the model's attribute names, without building a
    // model instance per ticket; ticketListRow formats the dates as before.
    const products = (await QRCodeProduct.findAll({
      where: whereClause,
      order: [['id', 'DESC']],
      raw: true,
      ...(paging ? { limit: paging.pageSize, offset: paging.offset } : {})
    })).map(ticketListRow);

    console.log(`Found ${products.length} of ${total} products`);

    // Attach who refunded each ticket an order refund invalidated (ORDER REFUND ATTRIBUTION)
    const refundedIds = products.filter(p => p.status === 'refunded').map(p => Number(p.id));
    const orderRefunds = await getOrderRefundsForTickets(QRCodeProduct.sequelize, refundedIds);
    const ticketOrders = await getOrdersForTickets(QRCodeProduct.sequelize, products.map(p => Number(p.id)));
    const tickets = products.map(p => {
      const orderRefund = orderRefunds.get(Number(p.id));
      const order = ticketOrders.get(Number(p.id)) || null;
      return orderRefund ? { ...p, order, orderRefund } : { ...p, order };
    });
    res.json(paging ? { tickets, total, page: paging.page, pageSize: paging.pageSize } : tickets);
  } catch (error) {
    console.error('Error fetching products:', error);
    res.status(500).json({ error: 'Internal server error', details: error.message });
  }
});

/* =============================================================================
 *  DASHBOARD ENDPOINT  —  paste this block into app.mjs
 * =============================================================================
 *  Adds:  GET /api/dashboard/today
 *
 *  Returns every movie / event showing TODAY (venue-local time) together with
 *  tickets-sold and checked-in counts pulled from the "QRCodeProduct" table,
 *  scoped to the requesting user's data filter.
 *
 *  Optional ?date=YYYY-MM-DD (added for the dashboard's calendar picker)
 *  views any other day instead -- defaults to today when omitted/invalid.
 *
 *  WHERE TO PASTE:
 *  Drop this whole block in right after the existing
 *  `app.get('/api/square/showtimes-for-date', ...)` handler. It only uses
 *  things already defined at module scope in app.mjs:
 *
 *      app, requireAuth, createClientDbConnection, getClientConfiguration,
 *      getDatabaseCredentials, initializeModelForClient, Sequelize,
 *      globalConfig, squareApi (square-api-lib),
 *      parseShowtimeString(), extractRuntime()
 *
 *  parseShowtimeString / extractRuntime are function declarations, so they are
 *  hoisted and callable from here regardless of paste position.
 *
 *  ----------------------------------------------------------------------------
 *  SCHEMA NOTES (confirmed against \d "QRCodeProduct")
 *
 *   - "ProductMetadata"  jsonb       <-- NOTE the lowercase 'd'. The Sequelize
 *                                       model attribute is row.ProductMetadata.
 *   - "CheckedIn"        boolean NOT NULL DEFAULT false
 *   - "ProductDate"      timestamp without time zone NOT NULL
 *   - "Status"           varchar(100)   values seen: 'valid', 'refunded'
 *   - "ProductName"      varchar(420) NOT NULL
 *   - "ProductType"      varchar(200) NOT NULL  (e.g. 'Movie', 'Live')
 *
 *  Refunded / cancelled tickets are excluded from BOTH sold and checked-in
 *  counts via:  Status NOT IN ('refunded','cancelled','canceled')
 *  (NULL Status is treated as countable — COALESCE to '' so it passes.)
 *
 *  ----------------------------------------------------------------------------
 *  ACCESS & FILTERING
 *
 *  Guarded by requireAuth only (no requireClientAuth) so clients AND sub-users
 *  of every permission level can open the dashboard.
 *
 *  Data scoping works exactly like /api/products: if the request carries
 *  `req.dataFilter.datafilters`, those filters are applied to the QRCodeProduct
 *  query (OR of {date, event, eventType} conditions, same code as /api/products).
 *  Filtering is done in ONE place — the ticket query. The Square catalog scan
 *  is intentionally NOT filtered; a showtime is only surfaced if the filtered
 *  ticket set produced at least one matching ticket for it.
 *
 *  KNOWN TRADEOFF: a show in a filtered sub-user's scope but with zero sales so
 *  far will not appear for them (no tickets => nothing to match). Clients and
 *  unfiltered sub-users still see every show. Mirrors /api/products row scoping.
 *
 *  ----------------------------------------------------------------------------
 *  HOW TICKETS LINK TO SHOWTIMES
 *
 *  Each QRCodeProduct row's "ProductMetadata" jsonb has a `modifiers` array;
 *  each modifier is a Square SHOWTIME, e.g.:
 *      "modifiers": [{
 *         "name": "Sun 05-17-2026 2:30 PM (Little Theater)",
 *         "catalog_object_id": "YNFPNRIMLYSHMGTOG4SV2TXB"
 *      }]
 *  That `catalog_object_id` is the Square MODIFIER id — an exact match for the
 *  modifier's `id` in the catalog — so ticket links to showing by modifier id,
 *  with no date math. (The TOP-LEVEL ProductMetadata `catalog_object_id` is the
 *  price-variation id, e.g. "Adult", and is NOT used.) A normalized movie-title
 *  match is kept only as a safety net for tickets lacking a modifiers array.
 *
 *  ----------------------------------------------------------------------------
 *  ONE THING TO VERIFY: depends on parseShowtimeString() returning numeric
 *  `year, month, day, hour, minute` plus `location` (optionally `descriptors`).
 *  If your parseShowtimeString returns a different shape, adjust the field
 *  reads in getShowtimesForDate() — otherwise date-matching fails silently and
 *  the dashboard will look empty.
 *
 *  Venue timezone comes from globalConfig.VENUE_TIMEZONE; falls back to
 *  America/Chicago (Lawrence, KS).
 * ========================================================================== */

const VENUE_TZ_FALLBACK = 'America/Chicago';

// Ticket statuses that must NOT count toward sold / checked-in totals.
const EXCLUDED_TICKET_STATUSES = ['refunded', 'cancelled', 'canceled', 'transferred'];

/**
 * Scan the Square catalog and return every showtime on `dateStr` (YYYY-MM-DD).
 * Each showtime carries `modifierId` — the Square modifier's catalog object id,
 * which is what a ticket's ProductMetadata.modifiers[].catalog_object_id holds.
 */
async function getShowtimesForDate(accessToken, dateStr) {
  const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
    method: 'POST',
    body: JSON.stringify({ object_types: ['ITEM'], include_related_objects: true })
  });

  if (!searchResponse.ok) {
    const errorText = await searchResponse.text();
    throw new Error(`Square catalog search failed: ${searchResponse.status} ${errorText}`);
  }

  const searchData = await searchResponse.json();
  if (!searchData.objects || searchData.objects.length === 0) return [];

  // Index related modifier lists by id.
  const modifierListMap = {};
  (searchData.related_objects || [])
    .filter(o => o.type === 'MODIFIER_LIST')
    .forEach(m => { modifierListMap[m.id] = m; });

  const showtimes = [];

  for (const item of searchData.objects) {
    if (item.type !== 'ITEM') continue;

    const title   = item.item_data?.name || 'Untitled';
    const runtime = extractRuntime(item.item_data?.description || '');

    for (const modListInfo of (item.item_data?.modifier_list_info || [])) {
      const modifierList = modifierListMap[modListInfo.modifier_list_id];
      if (!modifierList) continue;

      for (const modifier of (modifierList.modifier_list_data?.modifiers || [])) {
        const showtimeName = modifier.modifier_data?.name;
        if (!showtimeName) continue;

        const parsed = parseShowtimeString(showtimeName);
        if (!parsed) continue;

        // Compare on the parsed wall-clock date directly — no Date()/UTC
        // conversion — so this is timezone-safe wherever the Lambda runs.
        const ymd = `${parsed.year}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
        if (ymd !== dateStr) continue;

        // 12-hour display string built straight from the parsed components.
        const h12  = (parsed.hour % 12) || 12;
        const ampm = parsed.hour < 12 ? 'AM' : 'PM';
        const displayTime = `${h12}:${String(parsed.minute).padStart(2, '0')} ${ampm}`;

        showtimes.push({
          itemId:      item.id,
          modifierId:  modifier.id,            // <-- the per-showtime link key
          title,
          location:    parsed.location,
          descriptors: parsed.descriptors || [],
          runtime,
          hour:        parsed.hour,
          minute:      parsed.minute,
          displayTime,
          // Ordering key only — minutes since midnight. Never sent as an instant.
          sortKey:     parsed.hour * 60 + parsed.minute,
          rawModifier: showtimeName
        });
      }
    }
  }

  showtimes.sort((a, b) => a.sortKey - b.sortKey);
  return showtimes;
}

/**
 * Pull the modifiers array out of a ProductMetadata value, tolerating either a
 * parsed object (jsonb column, the normal case) or a JSON string (defensive).
 */
function extractTicketModifiers(productMetadata) {
  if (!productMetadata) return [];
  let meta = productMetadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch (_) { return []; }
  }
  return Array.isArray(meta.modifiers) ? meta.modifiers : [];
}




app.get('/api/product_by_qrcode', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  let userPool;
  try {
    const { search } = req.query;
    
    if (!search) {
      return res.json([]);
    }
    
    // Get client-specific models
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    
    // First try to find in regular products
    const products = await QRCodeProduct.findAll({
      where: {
        qrCode: search
      },
      order: [['id', 'DESC']]
    });
    
    // If found in regular products, return them -- unless a sub-user's
    // data filter hides this ticket, in which case answer exactly like an
    // unknown code (an empty list) rather than revealing it exists.
    if (products.length > 0) {
      if (!(await ticketPassesDataFilter(req, 'QRCode', search))) {
        return res.json([]);
      }
      return res.json(products);
    }
    
    // Not found in regular products, check skeleton keys
    userPool = await createDbConnection(req.user.dbName);
    
    const skeletonKeyResult = await userPool.query(
      'SELECT * FROM "SkeletonKey" WHERE "qrCode" = $1',
      [search]
    );
    
    await userPool.end();
    
    // If found as skeleton key, return in a format compatible with the UI
    if (skeletonKeyResult.rows.length > 0) {
      const key = skeletonKeyResult.rows[0];
      
      // Return skeleton key data formatted like a product
      return res.json([{
        id: key.id,
        qrCode: key.qrCode,
        productName: `🔑 Skeleton Key: ${key.description}`,
        itemVariationName: key.keyType,
        expirationDate: key.expiresAt, // null unless an expiration date was set
        checkedIn: false, // Always show as not checked in (they can be used multiple times)
        isSkeletonKey: true,
        skeletonKeyData: {
          keyType: key.keyType,
          description: key.description,
          eventName: key.eventName,
          isActive: key.isActive,
          maxUsesPerDay: key.maxUsesPerDay,
          maxTotalUses: key.maxTotalUses,
          expiresAt: key.expiresAt,
          totalUses: key.totalUses,
          lastUsedAt: key.lastUsedAt
        }
      }]);
    }
    
    // Not found anywhere
    return res.json([]);
    
  } catch (error) {
    console.error('Error fetching products:', error);
    if (userPool) await userPool.end();
    res.status(500).json({ error: 'Internal server error' });
  }
});


// QR code check-in (authenticated)
// ---- CHECK-IN SAFEGUARDS ----
// A ticket checks in without a question only near its own showtime: from
// CHECKIN_EARLY_HOURS before it starts to CHECKIN_LATE_HOURS after. Outside
// that (another day, or an earlier/later show today) the scanner asks the
// door person first, and they can admit anyway (logged as an override).
// ProductDate is venue wall-clock with no timezone, so both sides are
// compared as venue wall-clock. A ticket with no date isn't checked.
const CHECKIN_EARLY_HOURS = 4;
const CHECKIN_LATE_HOURS = 4;

function venueWallClockNow(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: venueTz(), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

// productDateText: 'YYYY-MM-DDTHH:MM:SS' venue wall-clock, or null.
// Returns null when the ticket is fine to check in now, else
// { reason: 'other_day' | 'earlier_show' | 'later_show', showDate, showtime }.
function showtimeMismatch(productDateText, nowText) {
  if (!productDateText) return null;
  const show = Date.parse(`${productDateText}Z`);
  const now = Date.parse(`${nowText}Z`);
  if (Number.isNaN(show) || Number.isNaN(now)) return null;
  const hours = (show - now) / 3600000;
  if (hours <= CHECKIN_EARLY_HOURS && hours >= -CHECKIN_LATE_HOURS) return null;
  const showtime = showtimeMismatchLabel(productDateText);
  const reason = productDateText.slice(0, 10) !== nowText.slice(0, 10) ? 'other_day' : (hours > 0 ? 'later_show' : 'earlier_show');
  return { reason, showDate: productDateText.slice(0, 10), showtime };
}

function showtimeMismatchLabel(productDateText) {
  const d = new Date(`${productDateText}Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const CHECKIN_SOURCES = new Set(['scanner', 'manual', 'api']);

// One row per check-in, check-out or refused check-in of a real ticket:
// who (login), from where (scanner, manual list, API key), and whether the
// showtime warning was overridden. Best effort: a venue database without
// the table yet (42P01) or any logging error never blocks the door.
async function logCheckIn(pool, req, { ticketId, action, result, override = false, overrideReason = null, source }) {
  if (!ticketId) return;
  try {
    const isClient = req.user?.userType === 'client';
    await pool.query(
      `INSERT INTO "CheckInLog" ("QRCodeProductID", "Action", "Result", "Override", "OverrideReason", "UserType", "UserID", "ApiKeyID", "Source", "IPAddress")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [ticketId, action, result, override, overrideReason,
       req.apiKey ? 'api' : (isClient ? 'client' : 'user'),
       isClient ? null : (req.user?.userId ?? null),
       req.apiKey?.id ?? null,
       CHECKIN_SOURCES.has(source) ? source : 'scanner',
       String(req.ip || '').slice(0, 64) || null]
    );
  } catch (error) {
    if (error.code !== '42P01') console.error('CheckInLog write failed:', error.message);
  }
}

// Who checked this ticket in last, and when: { checkedInBy, checkedInAt }
// ("Main login", a staff username, "API key: <name>"), or {} if unknown.
async function lastCheckIn(pool, ticketId) {
  try {
    const r = await pool.query(
      `SELECT l."CreatedAt", l."UserType", u."Username", k."Name" AS "KeyName"
         FROM "CheckInLog" l
         LEFT JOIN "Users" u ON u."ID" = l."UserID"
         LEFT JOIN "ApiKey" k ON k."ID" = l."ApiKeyID"
        WHERE l."QRCodeProductID" = $1 AND l."Action" = 'check_in' AND l."Result" = 'successful_checkin'
        ORDER BY l."ID" DESC LIMIT 1`, [ticketId]);
    if (r.rows.length === 0) return {};
    const row = r.rows[0];
    const who = row.UserType === 'client' ? 'Main login'
      : row.UserType === 'api' ? `API key${row.KeyName ? `: ${row.KeyName}` : ''}`
      : (row.Username || 'Staff login');
    return { checkedInBy: who, checkedInAt: new Date(row.CreatedAt).toISOString() };
  } catch {
    return {};
  }
}
// ---- END CHECK-IN SAFEGUARDS ----

// ---- MEMBERSHIPS ----
// Member passes (utils/memberships.mjs; plan in the memberships plan doc).
// Door: /api/checkin answers a member pass (see MEMBER PASS AT THE DOOR).
// Management: /api/memberships/* for the Memberships page, edit
// permission, never for logins with a data filter (passes are personal).
async function venueConfig(pool) {
  const r = await pool.query('SELECT "configuration" FROM "Client" LIMIT 1');
  const c = r.rows[0]?.configuration;
  return (typeof c === 'string' ? JSON.parse(c) : c) || {};
}
const membershipsOn = (config) => config.MEMBERSHIPS_ENABLED === true || config.MEMBERSHIPS_ENABLED === 'true';
const memberUser = (req) => ({ userType: req.user?.userType === 'client' ? 'client' : 'user', userId: req.user?.userType === 'client' ? null : (req.user?.userId ?? null) });

async function memberPassCheckin(pool, req, pass, source) {
  const config = await venueConfig(pool);
  if (!membershipsOn(config)) return { returnStatus: 'failed_member_pass', message: 'Memberships are turned off for this venue', isMemberPass: true };
  const nowText = venueWallClockNow();
  const graceDays = parseGraceDays(config.MEMBER_GRACE_DAYS);
  const admit = req.body.memberAdmit;
  if (!admit) {
    const door = await memberAtDoor(pool, pass, { nowText, graceDays });
    if (door.problem) return { returnStatus: 'failed_member_pass', message: door.problem.message, reason: door.problem.reason, member: door.member, showings: door.showings || [], isMemberPass: true };
    return { returnStatus: 'needs_member_admit', member: door.member, showings: door.showings, isMemberPass: true };
  }
  const showingId = Number(admit.showingId);
  if (!Number.isInteger(showingId)) return { returnStatus: 'failed_member_pass', message: 'Choose a showing', isMemberPass: true };
  try {
    const result = await admitMember(pool, pass.QRCode, showingId, admit.guest === true, {
      nowText, graceDays, reportValueDefault: config.MEMBER_REPORT_VALUE, location: config.SQUARE_LOCATION_ID, user: memberUser(req)
    });
    if (result.alreadyAdmitted) {
      return { returnStatus: 'member_already_admitted', member: result.member, admittedAt: new Date(result.admittedAt).toISOString(), productName: result.showing.title, showtime: result.showing.label, isMemberPass: true };
    }
    for (const t of result.tickets) {
      await logCheckIn(pool, req, { ticketId: t.id, action: 'check_in', result: 'successful_member_checkin', source });
    }
    return { returnStatus: 'successful_member_checkin', member: result.member, admitted: result.tickets.length, guest: result.tickets.some((t) => t.guest), fromReservation: Boolean(result.fromReservation), productName: result.showing.title, showtime: result.showing.label, location: result.showing.venue, isMemberPass: true };
  } catch (error) {
    if (error instanceof MembershipError) return { returnStatus: 'failed_member_pass', message: error.message, ...(error.extra || {}), isMemberPass: true };
    throw error;
  }
}

async function withMembershipPool(req, res, work) {
  if (hasDataFilter(req)) return res.status(403).json({ error: 'Memberships aren\'t available to logins limited to certain events' });
  let pool;
  try {
    pool = await createDbConnection(req.user.dbName);
    const config = await venueConfig(pool);
    res.json(await work(pool, config));
  } catch (error) {
    if (error instanceof MembershipError) return res.status(error.status).json({ ...(error.extra || {}), error: error.message });
    if (error.code === '42P01' || error.code === '42703') return res.status(409).json({ error: 'This venue\'s database doesn\'t have memberships yet' });
    console.error('Memberships error:', error);
    res.status(500).json({ error: 'Something went wrong with memberships', details: error.message });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}
const memberDeps = (req, config) => ({
  normalizePhone: (raw) => { try { return normalizeToE164(raw) || null; } catch { return null; } },
  createdBy: req.user?.username, today: venueWallClockNow().slice(0, 10), graceDays: config.MEMBER_GRACE_DAYS
});
const idParam = (v) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new MembershipError(404, 'Not found'); return n; };
const MEMBER_PERMS = requirePermission('edit');

app.get('/api/memberships/plans', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => ({ enabled: membershipsOn(config), plans: await listPlans(pool) })));
app.post('/api/memberships/plans', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool) => ({ plan: await createPlan(pool, req.body || {}) })));
app.put('/api/memberships/plans/:id', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool) => ({ plan: await updatePlan(pool, idParam(req.params.id), req.body || {}) })));

app.get('/api/memberships/passes', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const pageSize = [25, 50, 100, 200].includes(Number(req.query.pageSize)) ? Number(req.query.pageSize) : 50;
    const status = PASS_STATUSES.includes(req.query.status) ? req.query.status : '';
    const planId = Number.parseInt(req.query.planId, 10) || null;
    return listPasses(pool, { search: String(req.query.search || '').trim().slice(0, 100), planId, status, page, pageSize });
  }));
app.post('/api/memberships/passes', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => ({ pass: await createPass(pool, req.body || {}, memberDeps(req, config)) })));
app.get('/api/memberships/passes/:id', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => ({ pass: await getPass(pool, idParam(req.params.id), memberDeps(req, config)) })));
app.put('/api/memberships/passes/:id', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => ({ pass: await updatePass(pool, idParam(req.params.id), req.body || {}, memberDeps(req, config)) })));
// The pass's QR code as a PNG data URL, for the page to show and download.
app.get('/api/memberships/passes/:id/qr', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    const pass = await getPass(pool, idParam(req.params.id), memberDeps(req, config));
    const png = await generateQRCode(pass.qrCode);
    return { qrCode: pass.qrCode, dataUrl: `data:image/png;base64,${Buffer.from(png).toString('base64')}` };
  }));
// ---- MEMBER PASS DELIVERY (utils/member-pass-delivery.mjs) ----
// The pass PDF uses the venue's ticket templates; the text version is
// stored where texted tickets are (tickets-out/QR-Ticket-<code>-sms.pdf) so
// the same short signed link texted tickets get: signed by the ticket
// signer user (TICKET_SIGNER_*), 7 days, like presignTicketPdf (which sits
// inside the dashboard route's wrapper further down, out of reach here).
async function presignPassTextPdf(bucket, key) {
  const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
  const { S3Client, GetObjectCommand } = await import('@aws-sdk/client-s3');
  const signer = new S3Client({
    region: process.env.AWS_REGION,
    credentials: { accessKeyId: process.env.TICKET_SIGNER_ACCESS_KEY, secretAccessKey: process.env.TICKET_SIGNER_SECRET_KEY }
  });
  return getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: 604800 });
}
function passDeliveryDeps(config, clientId, pool) {
  const cfg = { ...config, S3_BUCKET_PREFIX: config.S3_BUCKET_PREFIX || globalConfig.S3_BUCKET_PREFIX || 'indietix-' };
  const bucket = cfg.S3_BUCKET_PREFIX + clientId.toLowerCase();
  const renderPdf = async (qrCode, info, kind) => {
    const text = kind === 'text';
    const key = text ? (cfg.TICKET_SMS_FILENAME || 'ticket_vertical.pdf') : (cfg.TICKET_FILENAME || 'ticket_horizontal.pdf');
    const orientation = text ? (cfg.TICKET_SMS_ORIENTATION || 'vertical') : (cfg.TICKET_ORIENTATION || 'horizontal');
    const [qr, template] = await Promise.all([
      generateQRCode(qrCode),
      s3.getObject({ Bucket: bucket, Key: key }).promise().then((r) => r.Body)
    ]);
    return renderTicketPdf(template, qr, info, orientation);
  };
  return {
    config: cfg,
    clientId,
    renderPdf,
    textLink: async (qrCode, info) => {
      const pdf = await renderPdf(qrCode, info, 'text');
      const key = `tickets-out/QR-Ticket-${qrCode}-sms.pdf`;
      await s3.putObject({ Bucket: bucket, Key: key, Body: Buffer.from(pdf), ContentType: 'application/pdf' }).promise();
      return presignPassTextPdf(bucket, key);
    },
    sendEmail: ({ to, subject, text, attachments }) => sendEmailWithMultipleAttachments(cfg.SENDER_EMAIL, to, subject, text, attachments),
    sendText: (phone, content) => sendSms({ toPhone: phone, body: buildMessageBody(cfg.SMS_SENDER_BRAND, content), clientConfig: cfg, pool })
  };
}
// "Send pass" / "Resend pass" on a member's record.
app.post('/api/memberships/passes/:id/send', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    if (!membershipsOn(config)) throw new MembershipError(409, 'Memberships are turned off');
    const result = await sendMemberPass(pool, idParam(req.params.id), passDeliveryDeps(config, req.user.dbName, pool));
    if (!result.via) {
      const textWords = { sms_disabled: 'texting is off for this venue', no_consent: 'this phone hasn\'t agreed to texts from the venue' }[result.textReason];
      throw new MembershipError(502, result.emailError || (textWords ? `Not sent: ${textWords}, and there's no email to send it to` : 'The pass couldn\'t be sent'), { textReason: result.textReason });
    }
    return { success: true, ...result };
  }));

app.post('/api/memberships/uses/:id/void', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool) => {
    const useId = idParam(req.params.id);
    // Reservations are final: only the main login can undo one that
    // hasn't been used at the door yet.
    const use = (await pool.query(`SELECT u."Reserved", q."CheckedIn" FROM "PassUse" u LEFT JOIN "QRCodeProduct" q ON q."ID" = u."QRCodeProductID" WHERE u."ID" = $1`, [useId])).rows[0];
    if (use && use.Reserved && !use.CheckedIn && req.user?.userType !== 'client') {
      throw new MembershipError(403, 'Only the main login can undo a reservation');
    }
    const result = await voidPassUse(pool, useId, req.user?.username || 'Main login');
    if (result.ticketId) await syncShowingsAfterTicketChange(pool, { ticketIds: [result.ticketId] });
    return result;
  }));

// ---- MEMBER RESERVATIONS ----
// Staff reserve from the member's record; the member reserves from the
// link in their pass email (public, signed per pass; see RESERVATIONS in
// utils/memberships.mjs). Both send a confirmation email, and the seats
// count at once: with ENFORCE_CAPACITY on, a showing they fill comes off
// Square like any sale.
const reserveOpts = (config, user) => ({
  nowText: venueWallClockNow(), graceDays: parseGraceDays(config.MEMBER_GRACE_DAYS),
  reportValueDefault: config.MEMBER_REPORT_VALUE, location: config.SQUARE_LOCATION_ID, user
});
async function reserveAndConfirm(pool, config, clientId, passId, body, user) {
  const showingId = Number(body?.showingId);
  if (!Number.isInteger(showingId) || showingId < 1) throw new MembershipError(400, 'Choose a showing');
  const guest = body?.guest === true;
  const result = await reserveShowing(pool, passId, showingId, guest, reserveOpts(config, user));
  const showtimes = await syncShowingsAfterTicketChange(pool, { ticketIds: result.tickets.map((t) => t.id) });
  let emailed = false;
  if (result.member.email && config.SENDER_EMAIL) {
    try {
      const deps = passDeliveryDeps(config, clientId, pool);
      const { subject, text } = reservationEmail({
        holderName: result.member.name, venueName: config.WEB_HEADER_COMPANY || 'the venue', title: result.showing.title,
        label: result.showing.label, guest, reserveUrl: reserveLink(deps.config, clientId, passId)
      });
      await deps.sendEmail({ to: result.member.email, subject, text, attachments: [] });
      emailed = true;
    } catch (error) {
      console.error(`Reservation ${passId}/${showingId}: confirmation email failed:`, error.message);
    }
  }
  return {
    success: true, emailed, guest, remaining: result.member.remaining, showtimes,
    showing: { id: result.showing.id, title: result.showing.title, label: result.showing.label, startsAt: result.showing.startsAt }
  };
}

app.get('/api/memberships/passes/:id/reservable', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    if (!membershipsOn(config)) throw new MembershipError(409, 'Memberships are turned off');
    return reservableShowings(pool, idParam(req.params.id), reserveOpts(config));
  }));
app.post('/api/memberships/passes/:id/reservations', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    if (!membershipsOn(config)) throw new MembershipError(409, 'Memberships are turned off');
    return reserveAndConfirm(pool, config, req.user.dbName, idParam(req.params.id), req.body, memberUser(req));
  }));

// The member's page (member-reserve.html). No login: the client ID, pass
// ID and the pass's signed token in the link are the key.
async function withPublicReservePool(req, res, src, work) {
  const clientId = String(src.client || '');
  const passId = Number(src.pass);
  if (!/^[A-Za-z0-9]+$/.test(clientId) || !Number.isInteger(passId) || passId < 1 || typeof src.t !== 'string' || src.t.length > 64) {
    return res.status(400).json({ error: 'This reservation link isn\'t complete' });
  }
  let pool;
  try {
    pool = await createClientDbConnection(clientId);
    const config = await venueConfig(pool);
    if (!checkReserveToken(config.JWT_SECRET, passId, src.t)) return res.status(404).json({ error: 'This reservation link isn\'t valid' });
    if (!membershipsOn(config)) return res.status(409).json({ error: 'Memberships are turned off at this venue' });
    res.json(await work(pool, config, clientId, passId));
  } catch (error) {
    if (error instanceof MembershipError) return res.status(error.status).json({ ...(error.extra || {}), error: error.message });
    console.error('Member reservation (public) error:', error.message);
    res.status(500).json({ error: 'Something went wrong. Please try again in a moment.' });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}
app.get('/api/public/member-reserve', (req, res) =>
  withPublicReservePool(req, res, req.query, async (pool, config, clientId, passId) => {
    const r = await reservableShowings(pool, passId, reserveOpts(config));
    const first = String(r.member.name || '').trim().split(/\s+/)[0] || '';
    return {
      venueName: config.WEB_HEADER_COMPANY || null,
      member: {
        firstName: first, planName: r.member.planName, allowanceText: r.member.allowanceText, allowanceCount: r.member.allowanceCount,
        periodRule: r.member.periodRule, dailyCap: r.member.dailyCap, guestsAllowed: r.member.guestsAllowed, paidThrough: r.member.paidThrough
      },
      problem: r.problem || null,
      showings: r.showings.map((s) => ({
        id: s.id, title: s.title, label: s.label, startsAt: s.startsAt, kind: s.kind, blocked: s.blocked,
        soldOut: s.seatsLeft !== null && s.seatsLeft < 1, seatsLeft: s.seatsLeft, remaining: s.remaining,
        periodStart: s.periodStart, periodEnd: s.periodEnd, dailyFull: Boolean(s.dailyFull),
        reserved: Boolean(s.reservedMember || s.admittedAt), guestReserved: Boolean(s.reservedGuest || s.guestAdmitted)
      }))
    };
  }));
app.post('/api/public/member-reserve', (req, res) =>
  withPublicReservePool(req, res, req.body || {}, (pool, config, clientId, passId) =>
    reserveAndConfirm(pool, config, clientId, passId, req.body, { userType: 'member', userId: null })));
// ---- END MEMBER RESERVATIONS ----

// Per-event pass settings on the Showtimes page: whether passes work for
// this event, and the value a member admission reports to distributors.
app.put('/api/events/:eventId/member-settings', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool) => {
    const { eventId } = showtimeIds(req);
    const passesAllowed = req.body?.passesAllowed;
    if (typeof passesAllowed !== 'boolean') throw new ShowtimeError(400, 'passesAllowed must be true or false');
    const raw = req.body?.memberReportValue;
    const value = raw === null || raw === undefined || raw === '' ? null : parseReportValue(raw);
    if (value === null && !(raw === null || raw === undefined || raw === '')) throw new ShowtimeError(400, 'Report value must be an amount, like 8.00');
    const r = await pool.query(`UPDATE "Event" SET "PassesAllowed" = $2, "MemberReportValue" = $3, "UpdatedAt" = NOW() WHERE "ID" = $1 RETURNING "ID"`, [eventId, passesAllowed, value]);
    if (r.rows.length === 0) throw new ShowtimeError(404, 'Event not found');
    return { success: true, passesAllowed, memberReportValue: value };
  }));
// ---- MEMBERSHIP SQUARE SYNC (routes and the 15-minute task) ----
// See utils/membership-sync.mjs. A venue syncs when memberships are on, it
// has a Square token, and a plan is linked to a Square subscription plan.
const squareSyncDeps = (config) => ({
  token: config.SQUARE_ACCESS_TOKEN, squareFetch: squareApi.squareFetch,
  normalizePhone: (raw) => { try { return normalizeToE164(raw) || null; } catch { return null; } }
});
function squareSyncProblem(config) {
  if (!membershipsOn(config)) return 'Memberships are turned off';
  if (!config.SQUARE_ACCESS_TOKEN) return 'Square isn\'t connected';
  return null;
}

// The venue's Square subscription plans, to link one to an IndieTix plan.
app.get('/api/memberships/square-plans', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    if (!config.SQUARE_ACCESS_TOKEN) return { plans: [], problem: 'Square isn\'t connected' };
    try {
      return { plans: await listSquareSubscriptionPlans(config.SQUARE_ACCESS_TOKEN, squareApi.squareFetch) };
    } catch (error) {
      console.error('Square subscription plans:', error.message);
      return { plans: [], problem: error.status === 401 || error.status === 403 ? 'Square refused: the connection needs permission to read subscriptions' : 'Could not read subscription plans from Square' };
    }
  }));

// "Sync now" on the Memberships page.
app.post('/api/memberships/sync', requireAuth, MEMBER_PERMS, (req, res) =>
  withMembershipPool(req, res, async (pool, config) => {
    const problem = squareSyncProblem(config);
    if (problem) throw new MembershipError(409, problem);
    let result;
    try {
      result = await syncSquareMemberships(pool, squareSyncDeps(config));
    } catch (error) {
      console.error('Membership sync:', error.message);
      throw new MembershipError(502, 'Could not read subscriptions from Square. Try again in a minute.');
    }
    // New Square members get their pass (see MEMBER PASS DELIVERY).
    return { ...result, passes: await sendPendingPasses(pool, passDeliveryDeps(config, req.user.dbName, pool)) };
  }));

// Every venue database: the credentials secrets under indieTix/rds/clients/
// (the same discovery as the inbound-SMS function). "indietix" is the
// jobs' admin login, not a venue.
async function listVenueClientIds() {
  const ids = [];
  let NextToken;
  do {
    const page = await secretsClient.send(new ListSecretsCommand({ Filters: [{ Key: 'name', Values: ['indieTix/rds/clients/'] }], NextToken }));
    for (const secret of page.SecretList || []) {
      const m = /^indieTix\/rds\/clients\/([A-Za-z0-9]+)\/credentials$/.exec(secret.Name || '');
      if (m && m[1] !== 'indietix') ids.push(m[1]);
    }
    NextToken = page.NextToken;
  } while (NextToken);
  return ids;
}

// The scheduled {"indietixTask": "sync-memberships"} (every 15 minutes).
// One venue's failure never stops the others.
export async function syncAllMemberships() {
  const results = {};
  for (const clientId of await listVenueClientIds()) {
    let pool;
    try {
      pool = await createClientDbConnection(clientId);
      const config = await venueConfig(pool);
      const problem = squareSyncProblem(config);
      if (problem) continue;
      results[clientId] = await syncSquareMemberships(pool, squareSyncDeps(config));
      try {
        const passes = await sendPendingPasses(pool, passDeliveryDeps(config, clientId, pool));
        if (passes.sent || passes.notSent) results[clientId].passes = passes;
      } catch (error) {
        console.error(`Member passes not sent for ${clientId}:`, error.message);
        results[clientId].passes = { error: error.message };
      }
    } catch (error) {
      if (error.code === '42P01' || error.code === '42703') continue; // no membership tables yet
      console.error(`Membership sync failed for ${clientId}:`, error.message);
      results[clientId] = { error: error.message };
    } finally {
      if (pool) await pool.end().catch(() => {});
    }
  }
  const changed = Object.entries(results).filter(([, r]) => r.created || r.updated || r.error || r.passes);
  if (changed.length) console.log(`Membership sync: ${JSON.stringify(Object.fromEntries(changed))}`);
  return { venues: Object.keys(results).length, results };
}
// ---- END MEMBERSHIP SQUARE SYNC ----
// ---- END MEMBERSHIPS ----

app.post('/api/checkin', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  const { qrCode, eventName, notes } = req.body;
  // override: the door person saw the showtime warning and chose to admit
  // anyway. source: which screen asked ('scanner' or 'manual').
  const override = req.body.override === true;
  const source = req.body.source === 'manual' ? 'manual' : 'scanner';
  console.log('QR Code:', qrCode);
  if (!qrCode) {
    return res.status(400).json({ 
      returnStatus: 'failed_invalid_request', 
      message: 'QR code is required' 
    });
  }
  
  let userPool;
  try {
    // Create a connection to the user-specific database using JWT info
    userPool = await createDbConnection(req.user.dbName);
    
    // Check if QR code exists and its status
    const checkResult = await userPool.query(
      `SELECT "ID", "CheckedIn", "ExpirationDate", "ProductVenue", "ProductName", "Status",
              to_char("ProductDate", 'YYYY-MM-DD"T"HH24:MI:SS') AS "ProductDateText"
         FROM "QRCodeProduct" WHERE "QRCode" = $1`,
      [qrCode]
    );
    
    // A ticket hidden by the sub-user's data filter answers exactly like an
    // unknown code -- same response the scanner lookup gives for it.
    if (checkResult.rows.length > 0 && !(await ticketPassesDataFilter(req, 'QRCode', qrCode))) {
      await userPool.end();
      return res.json({ returnStatus: 'failed_no_QRCode' });
    }

    // If found in regular tickets, process as normal ticket
    if (checkResult.rows.length > 0) {
      const qrCodeRecord = checkResult.rows[0];

      // Only a 'valid' ticket (or a legacy NULL status) may be checked in.
      // Refunded, cancelled, deleted and transferred tickets used to scan in
      // as if nothing had happened -- this route never looked at Status.
      const ticketStatus = qrCodeRecord.Status || 'valid';
      const refuse = async (body) => {
        await logCheckIn(userPool, req, { ticketId: qrCodeRecord.ID, action: 'refused', result: body.returnStatus, source });
        await userPool.end();
        return res.json(body);
      };
      const ticketInfo = {
        productName: qrCodeRecord.ProductName,
        location: qrCodeRecord.ProductVenue,
        showDate: qrCodeRecord.ProductDateText ? qrCodeRecord.ProductDateText.slice(0, 10) : null
      };
      if (ticketStatus !== 'valid') {
        return refuse({ returnStatus: 'failed_ticket_not_valid', ticketStatus, ...ticketInfo });
      }
      
      // Already checked in: say who and when, so the door can tell a
      // second scan of the same phone from a copied ticket.
      if (qrCodeRecord.CheckedIn) {
        const last = await lastCheckIn(userPool, qrCodeRecord.ID);
        return refuse({ returnStatus: 'failed_already_checked_in', ...ticketInfo, ...last });
      }
      
      // Check if expired
      const currentDate = new Date();
      const expirationDate = new Date(qrCodeRecord.ExpirationDate);
      
      if (currentDate > expirationDate) {
        return refuse({ returnStatus: 'failed_expired_qrcode', expirationDate: expirationDate.toISOString(), ...ticketInfo });
      }
      
      // Another day, or a show well before/after now: ask first.
      const mismatch = showtimeMismatch(qrCodeRecord.ProductDateText, venueWallClockNow(currentDate));
      if (mismatch && !override) {
        await userPool.end();
        return res.json({ returnStatus: 'needs_confirm_showtime', ...ticketInfo, ...mismatch });
      }
      
      // Conditional update: two scanners racing on one ticket can't both
      // win -- the loser gets "already checked in" with who beat it.
      const updated = await userPool.query(
        `UPDATE "QRCodeProduct" SET "CheckedIn" = true, "LastEditedDate" = $1
          WHERE "ID" = $2 AND "CheckedIn" = false AND COALESCE("Status", 'valid') = 'valid'
          RETURNING "ID"`,
        [currentDate.toISOString(), qrCodeRecord.ID]
      );
      if (updated.rows.length === 0) {
        const last = await lastCheckIn(userPool, qrCodeRecord.ID);
        return refuse({ returnStatus: 'failed_already_checked_in', ...ticketInfo, ...last });
      }
      await logCheckIn(userPool, req, {
        ticketId: qrCodeRecord.ID, action: 'check_in', result: 'successful_checkin',
        override: Boolean(mismatch), overrideReason: mismatch ? mismatch.reason : null, source
      });

      await userPool.end();
      return res.json({ 
        returnStatus: 'successful_checkin',
        ...ticketInfo,
        showtime: qrCodeRecord.ProductDateText ? showtimeMismatchLabel(qrCodeRecord.ProductDateText) : null,
        overridden: Boolean(mismatch)
      });

    }
    
    // ---- MEMBER PASS AT THE DOOR ----
    // A member pass (MP-...) is answered before skeleton keys. The first
    // scan spends nothing: it returns who the member is, what's left and
    // the showings near now (needs_member_admit). The scanner then sends
    // memberAdmit {showingId, guest} to admit, which makes the $0 tickets.
    const memberPass = await findPassByCode(userPool, qrCode);
    if (memberPass) {
      if (hasDataFilter(req)) { await userPool.end(); return res.json({ returnStatus: 'failed_no_QRCode' }); }
      const result = await memberPassCheckin(userPool, req, memberPass, source);
      await userPool.end();
      return res.json(result);
    }

    // QR code not found in regular tickets, check skeleton keys
    const skeletonKeyResult = await userPool.query(
      'SELECT * FROM "SkeletonKey" WHERE "qrCode" = $1 AND "isActive" = true',
      [qrCode]
    );
    
    if (skeletonKeyResult.rows.length === 0) {
      await userPool.end();
      return res.json({ returnStatus: 'failed_no_QRCode' });
    }
    
    const key = skeletonKeyResult.rows[0];

    // Check expiration first -- cheapest check, no query needed. expiresAt
    // is a calendar date (not a timestamp), so the key is still good
    // through the end of that day -- only expired once the current date
    // is strictly after it.
    // Dates are the venue's own calendar (not UTC, which used to end a key
    // around 6 PM Chicago on its expiry day).
    if (key.expiresAt) {
      const today = venueWallClockNow().slice(0, 10);
      const expiresAtDate = new Date(key.expiresAt).toISOString().slice(0, 10);
      if (today > expiresAtDate) {
        await userPool.end();
        return res.json({
          returnStatus: 'failed_skeleton_key_expired',
          message: `Skeleton key expired on ${expiresAtDate}`,
          isSkeletonKey: true
        });
      }
    }

    // Check lifetime use cap -- also no extra query, totalUses is already
    // on the row we just fetched.
    if (key.maxTotalUses && key.totalUses >= key.maxTotalUses) {
      await userPool.end();
      return res.json({
        returnStatus: 'failed_skeleton_key_total_limit',
        message: `Skeleton key lifetime use limit reached (${key.maxTotalUses} total uses)`,
        isSkeletonKey: true
      });
    }

    // Check daily rate limits if set
    if (key.maxUsesPerDay) {
      const todayUsesResult = await userPool.query(`
        SELECT COUNT(*) FROM "SkeletonKeyUsage"
        WHERE "skeletonKeyId" = $1 
        AND "usedAt" >= ((date_trunc('day', NOW() AT TIME ZONE $2) AT TIME ZONE $2) AT TIME ZONE current_setting('TimeZone'))
      `, [key.id, venueTz()]);
      
      const todayUses = parseInt(todayUsesResult.rows[0].count);
      
      if (todayUses >= key.maxUsesPerDay) {
        await userPool.end();
        return res.json({ 
          returnStatus: 'failed_skeleton_key_limit',
          message: `Skeleton key daily limit reached (${key.maxUsesPerDay} per day)`,
          isSkeletonKey: true
        });
      }
    }
    
    // Check recent use (rate limiting: maxUsesPer10Min, default 5 in 10 minutes)
    const recentUsesResult = await userPool.query(`
      SELECT COUNT(*) FROM "SkeletonKeyUsage"
      WHERE "skeletonKeyId" = $1 
      AND "usedAt" > NOW() - INTERVAL '10 minutes'
    `, [key.id]);
    
    const recentUses = parseInt(recentUsesResult.rows[0].count);
    
    const recentLimit = Number.isInteger(key.maxUsesPer10Min) && key.maxUsesPer10Min > 0 ? key.maxUsesPer10Min : 5;
    if (recentUses >= recentLimit) {
      await userPool.end();
      return res.json({ 
        returnStatus: 'failed_skeleton_key_rate_limit',
        message: `Skeleton key used ${recentLimit} times in 10 minutes - wait, or raise its limit`,
        isSkeletonKey: true
      });
    }
    
    // Log the usage
    await userPool.query(`
      INSERT INTO "SkeletonKeyUsage" 
      ("skeletonKeyId", "eventName", "notes", "ipAddress")
      VALUES ($1, $2, $3, $4)
    `, [key.id, eventName || key.eventName || null, notes || null, req.ip]);
    
    // Update last used and total uses
    await userPool.query(`
      UPDATE "SkeletonKey" 
      SET "lastUsedAt" = NOW(), "totalUses" = "totalUses" + 1
      WHERE "id" = $1
    `, [key.id]);
    
    await userPool.end();
    
    return res.json({ 
      returnStatus: 'successful_skeleton_key_checkin',
      message: `Skeleton key accepted: ${key.description}`,
      isSkeletonKey: true,
      holderName: key.holderName || null,
      keyType: key.keyType,
      description: key.description,
      eventName: key.eventName
    });
    
  } catch (error) {
    console.error('Database error:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ 
      returnStatus: 'failed_server_error',
      message: 'An error occurred while processing your request',
      error: error.message
    });
  }
});

// GET skeleton keys (authenticated)
app.get('/api/skeleton-keys', requireAuth, requireClientAuth, async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    
    const result = await userPool.query(
      'SELECT * FROM "SkeletonKey" ORDER BY "createdAt" DESC'
    );
    
    await userPool.end();
    
    return res.json({
      success: true,
      skeletonKeys: result.rows
    });
  } catch (error) {
    console.error('Error fetching skeleton keys:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to fetch skeleton keys',
      error: error.message
    });
  }
});

// POST create skeleton key (authenticated)
app.post('/api/skeleton-keys', requireAuth, requireClientAuth, async (req, res) => {
  let userPool;
  try {
    const { qrCode, keyType, description, eventName, maxUsesPerDay, maxTotalUses, expiresAt, isActive } = req.body;
    // Optional holder (the person a key belongs to) and 10-minute limit.
    // Only written when given, so a venue database without these columns
    // yet still creates plain keys.
    const extras = {};
    for (const [field, column, max] of [['holderName', 'holderName', 200], ['holderEmail', 'holderEmail', 420]]) {
      const v = String(req.body[field] || '').trim();
      if (v) extras[column] = v.slice(0, max);
    }
    if (req.body.holderPhone) {
      let phone = null;
      try { phone = normalizeToE164(String(req.body.holderPhone)); } catch { phone = null; }
      if (!phone) return res.status(400).json({ success: false, returnStatus: 'failed_validation', message: 'That phone number doesn\'t look right' });
      extras.holderPhone = phone;
    }
    if (req.body.maxUsesPer10Min !== undefined && req.body.maxUsesPer10Min !== null && req.body.maxUsesPer10Min !== '') {
      const n = Number(req.body.maxUsesPer10Min);
      if (!Number.isInteger(n) || n < 1 || n > 1000) return res.status(400).json({ success: false, returnStatus: 'failed_validation', message: 'Uses per 10 minutes must be a whole number from 1 to 1000' });
      extras.maxUsesPer10Min = n;
    }
    
    // Validation
    if (!qrCode || !keyType || !description) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: 'QR code, key type, and description are required'
      });
    }
    
    userPool = await createDbConnection(req.user.dbName);
    
    // Check for duplicates
    const checkResult = await userPool.query(
      'SELECT "id" FROM "SkeletonKey" WHERE "qrCode" = $1',
      [qrCode]
    );
    
    if (checkResult.rows.length > 0) {
      await userPool.end();
      return res.status(409).json({
        success: false,
        returnStatus: 'failed_duplicate',
        message: 'A skeleton key with this QR code already exists'
      });
    }
    
    // Create skeleton key
    const columns = ['qrCode', 'keyType', 'description', 'eventName', 'maxUsesPerDay', 'maxTotalUses', 'expiresAt', 'isActive', ...Object.keys(extras)];
    const values = [qrCode, keyType, description, eventName || null, maxUsesPerDay || null, maxTotalUses || null, expiresAt || null, isActive !== false, ...Object.values(extras)];
    const insertResult = await userPool.query(
      `INSERT INTO "SkeletonKey" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      values);
    
    await userPool.end();
    
    console.log(`Created skeleton key: ${qrCode} (${keyType})`);
    
    return res.json({
      success: true,
      skeletonKey: insertResult.rows[0]
    });
  } catch (error) {
    console.error('Error creating skeleton key:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to create skeleton key',
      error: error.message
    });
  }
});

// PATCH update skeleton key (authenticated)
app.patch('/api/skeleton-keys/:qrCode', requireAuth, requireClientAuth, async (req, res) => {
  let userPool;
  try {
    const { qrCode } = req.params;
    const { isActive } = req.body;
    
    if (isActive === undefined) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: 'isActive field is required'
      });
    }
    
    userPool = await createDbConnection(req.user.dbName);
    
    const result = await userPool.query(`
      UPDATE "SkeletonKey"
      SET "isActive" = $1
      WHERE "qrCode" = $2
      RETURNING *
    `, [isActive, qrCode]);
    
    await userPool.end();
    
    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_not_found',
        message: 'Skeleton key not found'
      });
    }
    
    console.log(`Updated skeleton key ${qrCode}: isActive=${isActive}`);
    
    return res.json({
      success: true,
      skeletonKey: result.rows[0]
    });
  } catch (error) {
    console.error('Error updating skeleton key:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to update skeleton key',
      error: error.message
    });
  }
});

// requireClientAuth matters here: this returns the entire configuration
// blob verbatim, including live secrets (SQUARE_ACCESS_TOKEN, JWT_SECRET).
// Found via testing that requireAuth alone let any sub-user token read
// it -- use /api/client/branding for anything a non-client staff view needs.
app.get('/api/client', requireAuth, requireClientAuth, async (req, res) => {
  try {
    // Get client-specific models
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
    
    const client = await Client.findOne({
      where: {
        clientID: req.user.username
      }
    });
    
    if (!client) {
      return res.status(404).json({ 
        success: false,
        returnStatus: 'failed_no_client',
        message: 'Client not found' 
      });
    }
    
    // Remove sensitive data for response
    const clientData = {
      id: client.id,
      clientID: client.clientID,
      contactName: client.contactName,
      clientEmail: client.clientEmail,
      createdDate: client.createdDate,
      updatedDate: client.updatedDate,
      hasBeenSetup: client.hasBeenSetup,
      status: client.status,
      // Only what Client Settings can edit (see CLIENT SETTINGS ALLOWLIST) --
      // internals like JWT_SECRET never need to reach the browser. Secrets
      // are write-only: just their names, in savedSecrets, when set.
      configuration: Object.fromEntries(
        Object.entries(client.configuration || {}).filter(([key]) =>
          allowedClientSettingKeys(client.configuration || {}).has(key) && !CLIENT_SETTINGS_SECRET_KEYS.has(key))
      ),
      savedSecrets: Object.entries(client.configuration || {})
        .filter(([key, value]) => CLIENT_SETTINGS_SECRET_KEYS.has(key) && !isBlankSetting(value))
        .map(([key]) => key)
        .sort()
    };
    
    res.json({
      success: true,
      client: clientData,
      // Client Settings shows the logo upload instead of the file-name box
      // when this deployment can store logos (see VENUE LOGO UPLOAD).
      logoUpload: Boolean(staticSiteBucket())
    });
  } catch (error) {
    console.error('Error fetching client:', error);
    res.status(500).json({ 
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Internal server error', 
      error: error.message 
    });
  }
});

// UPDATE client information (authenticated). requireClientAuth matters here
// too -- this can overwrite configuration (including secrets) and set a
// brand new clientSecret (the venue's own login password); requireAuth
// alone let any sub-user token do both.
// ---- CLIENT SETTINGS ALLOWLIST ----
// The configuration keys PUT /api/client (Client Settings) may write. Kept in
// step with clientSetup-Teardown's USER_DEFINABLE default (test/clientSettings
// checks the two match). A venue's own stored USER_DEFINABLE list is honored
// too, but isn't relied on alone: it's copied at onboarding, so older venues'
// lists are missing keys added since (OMDB_API_KEY, SENDER_EMAIL, ...).
// Everything else -- JWT_SECRET, ENV_TYPE, S3_BUCKET_PREFIX, SENDER_EMAIL's
// older EMAIL_FROM, USER_DEFINABLE itself -- can't be changed from the page.
const CLIENT_SETTINGS_KEYS = [
  'SQUARE_ACCESS_TOKEN', 'SQUARE_SIGNATURE_KEY', 'SQUARE_WEBHOOK_URL', 'SQUARE_LOCATION_ID',
  'STATIC_WEBSITE_URL', 'DISTRIBUTOR_NAME', 'EVENT_TYPE', 'EVENT_LOCATIONS', 'EVENT_DESCRIPTORS',
  'USERS_NAMES', 'GOOGLE_SERVICE_ACCOUNT_KEY', 'CINEMA_CALENDAR_ID', 'EVENT_CALENDAR_ID',
  'ANTHROPIC_API_KEY', 'OMDB_API_KEY', 'FTP1_HOST', 'FTP1_PASSWORD', 'FTP1_PORT',
  'FTP1_REMOTE_PATH', 'FTP1_TYPE', 'FTP1_USER', 'FTP2_HOST', 'FTP2_PASSWORD', 'FTP2_PORT',
  'FTP2_REMOTE_PATH', 'FTP2_TYPE', 'FTP2_USER', 'FTP3_HOST', 'FTP3_PASSWORD', 'FTP3_PORT',
  'FTP3_REMOTE_PATH', 'FTP3_TYPE', 'FTP3_USER', 'USE_FTP', 'THEATER_ID', 'THEATER_NAME',
  'WEB_HEADER_COMPANY', 'LOGO_FILE', 'EBOR_THEATRE_NO', 'FILM_CODE_PREFIX', 'MODIFIER_NAME_FILTER',
  'TARGET_CATEGORIES', 'SEND_SMS', 'PASSWORD_RESET_SECRET', 'ECOMMERCE_SITE_URL',
  'SMS_CAMPAIGN_ID', 'SMS_ORIGINATION_NUMBER', 'SMS_SENDER_BRAND', 'SMS_OPT_OUT_LIST_NAME',
  'SMS_SPEND_LIMIT_PER_5MIN', 'SMS_LOG_RETENTION_DAYS', 'BAD_SHOWTIME_SNS_TOPIC_ARN',
  'INDIETIX_PRIVACY_URL', 'INDIETIX_TERMS_URL', 'MARKETING_ENGINE_ENABLED', 'DIGEST_ENABLED',
  'DIGEST_DAY_OF_WEEK', 'DIGEST_TIME', 'DIGEST_CHANNELS', 'DIGEST_BACKGROUND_IMAGE_URL',
  'DIGEST_TEXT_BOUNDS', 'DIGEST_DATE_FONT_SIZE', 'DIGEST_DATE_BOLD', 'DIGEST_EVENT_FONT_SIZE',
  'DIGEST_EVENT_BOLD', 'DIGEST_TIME_FONT_SIZE', 'DIGEST_TIME_BOLD', 'DIGEST_HEADER_TEXT',
  'DIGEST_HEADER_FONT_SIZE', 'DIGEST_HEADER_BOLD', 'DIGEST_HEADER_IN_IMAGE',
  'DIGEST_HEADER_IN_CAPTION', 'DIGEST_FOOTER_TEXT', 'DIGEST_FOOTER_FONT_SIZE',
  'DIGEST_FOOTER_BOLD', 'DIGEST_FOOTER_IN_IMAGE', 'DIGEST_FOOTER_IN_CAPTION',
  'MARKETING_SES_CONFIGURATION_SET', 'SHARE_NUDGE_ENABLED', 'TICKET_ORIENTATION',
  'TICKET_FILENAME', 'SENDER_EMAIL', 'OWNER_BCC_EMAIL', 'WALKUP_PHONE', 'ONE_PER_EMAIL_ITEMS',
  'LEGAL_NAME', 'LEGAL_SHORT_NAME', 'LEGAL_ADDRESS', 'LEGAL_PHONE', 'LEGAL_EMAIL',
  'LEGAL_STATE', 'LEGAL_COURT_COUNTY', 'SALES_TAX_RATE', 'SCREEN_NUMBERS',
  'MOVIE_TICKET_TYPES', 'EVENT_TICKET_TYPES', 'MOVIE_DISTRIBUTOR', 'EVENT_DISTRIBUTOR', 'ROOM_CAPACITY', 'ENFORCE_CAPACITY', 'PUBLIC_EVENT_PAGES',
  'MEMBERSHIPS_ENABLED', 'MEMBER_REPORT_VALUE', 'MEMBER_GRACE_DAYS',
  'META_PAGE_ACCESS_TOKEN', 'META_PAGE_ID', 'META_IG_BUSINESS_ID', 'TIKTOK_ACCESS_TOKEN',
  'TIKTOK_REFRESH_TOKEN', 'TIKTOK_CLIENT_KEY', 'TIKTOK_CLIENT_SECRET', 'TIKTOK_PRIVACY_LEVEL'
];

function allowedClientSettingKeys(currentConfig) {
  const stored = Array.isArray(currentConfig.USER_DEFINABLE) ? currentConfig.USER_DEFINABLE : [];
  return new Set([...CLIENT_SETTINGS_KEYS, ...stored]);
}
// Write-only settings: GET /api/client never sends their values (only which
// ones are saved, as savedSecrets), and PUT treats a blank value as "keep
// the current one"; clearing one takes an explicit clearSecrets entry.
// Found 2026-11-02: the page used to load every secret into its form and
// save every box back, so when a password manager (LastPass) filled the
// venue's login password into the FTP1 password box, Save quietly replaced
// the FTP1 password and that night's EBOR upload failed.
const CLIENT_SETTINGS_SECRET_KEYS = new Set([
  'SQUARE_ACCESS_TOKEN', 'SQUARE_SIGNATURE_KEY', 'GOOGLE_SERVICE_ACCOUNT_KEY',
  'ANTHROPIC_API_KEY', 'OMDB_API_KEY', 'FTP1_PASSWORD', 'FTP2_PASSWORD', 'FTP3_PASSWORD',
  'PASSWORD_RESET_SECRET', 'META_PAGE_ACCESS_TOKEN', 'TIKTOK_CLIENT_SECRET',
  'TIKTOK_ACCESS_TOKEN', 'TIKTOK_REFRESH_TOKEN'
]);
function isBlankSetting(value) {
  return value === undefined || value === null || String(value).trim() === '';
}
// The box-office report (bdor_for_date) reads these two at run time, so a
// malformed value would quietly skew a distributor report. Returns an
// error message, or null if they're fine (or not being saved).
function validateReportSettings(configuration) {
  if (!configuration || typeof configuration !== 'object') return null;
  const rate = configuration.SALES_TAX_RATE;
  if (rate !== undefined && rate !== null && String(rate).trim() !== '') {
    const text = String(rate).trim();
    if (!/^[0-9]+(\.[0-9]+)?$/.test(text) || Number(text) > 100) {
      return 'Sales tax rate must be a percent from 0 to 100, like 9.3 (or blank for none)';
    }
  }
  const screens = configuration.SCREEN_NUMBERS;
  if (screens !== undefined && screens !== null) {
    if (typeof screens !== 'object' || Array.isArray(screens)) {
      return 'Screen numbers must be a list of venue text and screen number pairs';
    }
    for (const [text, screen] of Object.entries(screens)) {
      if (!text.trim() || text.length > 100) return 'Each screen number needs the venue text it matches (up to 100 characters)';
      if (!/^[0-9]{1,3}$/.test(String(screen))) return `Screen number for "${text}" must be a whole number`;
    }
  }
  // Add Movie / Add Event ticket types and distributors (SQUARE TICKET ITEM SETUP)
  for (const [key, label] of [['MOVIE_TICKET_TYPES', 'Movie'], ['EVENT_TICKET_TYPES', 'Event']]) {
    const value = configuration[key];
    const blank = isBlankSetting(value) || (Array.isArray(value) && value.length === 0);
    if (!blank && !parseTicketTypes(value)) {
      return `${label} ticket types need a name and a price like 12.50 on each row (up to 20, no repeated names)`;
    }
  }
  // Seats per room for new showings (ROOM CAPACITY in utils/native-events.mjs)
  const roomCapacityError = validateRoomCapacity(configuration.ROOM_CAPACITY);
  if (roomCapacityError) return roomCapacityError;
  for (const key of ['MOVIE_DISTRIBUTOR', 'EVENT_DISTRIBUTOR']) {
    if (configuration[key] !== undefined && configuration[key] !== null && String(configuration[key]).length > 255) {
      return 'A distributor name can be up to 255 characters';
    }
  }
  return null;
}
// ---- END CLIENT SETTINGS ALLOWLIST ----

app.put('/api/client', requireAuth, requireClientAuth, async (req, res) => {
  try {
    const { 
      clientSecret, 
      contactName, 
      clientEmail,
      configuration,
      clearSecrets
    } = req.body;
    
    // Validate required fields
    if (!contactName || !clientEmail) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: 'Contact name and email are required'
      });
    }
    
    // Validate email format
    if (!clientEmail.includes('@')) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: 'Valid email address is required'
      });
    }
    
    const reportSettingsError = validateReportSettings(configuration);
    if (reportSettingsError) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: reportSettingsError
      });
    }

    // Only the client login itself may change the client secret (the
    // master login's password). The route is already client-only via
    // requireClientAuth; this is a second guard in case that ever loosens,
    // since a sub-user who could reset it could then log in as the client.
    if (clientSecret && clientSecret.trim() !== '' && req.user.userType !== 'client') {
      return res.status(403).json({
        success: false,
        returnStatus: 'failed_forbidden',
        message: 'Only the client login can change the client secret'
      });
    }
    
    console.log(`Updating client: ${req.user.username}`);
    
    // Get client-specific models
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
    
    const client = await Client.findOne({
      where: {
        clientID: req.user.username
      }
    });
    
    if (!client) {
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_no_client',
        message: 'Client not found'
      });
    }
    
    // Prepare update data
    const updateData = {
      contactName: contactName.trim(),
      clientEmail: clientEmail.trim(),
      updatedDate: new Date()
    };
    
    // Hash password if provided
    if (clientSecret && clientSecret.trim() !== '') {
      const hashedSecret = await bcrypt.hash(clientSecret.trim(), 10);
      updateData.clientSecret = hashedSecret;
    }
    
    // Update configuration if provided
    const ignoredKeys = [];
    if (configuration && typeof configuration === 'object') {
      // Get current configuration
      const currentConfig = client.configuration || {};
      
      // Merge in only the keys Client Settings may change (see CLIENT
      // SETTINGS ALLOWLIST); anything else is dropped and named in the
      // response, so a non-user-definable field can't be overwritten.
      const allowed = allowedClientSettingKeys(currentConfig);
      const accepted = {};
      for (const [key, value] of Object.entries(configuration)) {
        if (!allowed.has(key)) ignoredKeys.push(key);
        // A blank secret keeps the saved one (see CLIENT_SETTINGS_SECRET_KEYS).
        else if (CLIENT_SETTINGS_SECRET_KEYS.has(key) && isBlankSetting(value)) continue;
        else accepted[key] = value;
      }
      if (Array.isArray(clearSecrets)) {
        for (const key of clearSecrets) {
          if (CLIENT_SETTINGS_SECRET_KEYS.has(key) && allowed.has(key)) accepted[key] = '';
          else ignoredKeys.push(key);
        }
      }
      // A token typed or removed here is a personal token: the venue is no
      // longer on Connect Square (see SQUARE OAUTH), so the refresh job
      // must leave it alone.
      if (accepted.SQUARE_ACCESS_TOKEN !== undefined) accepted.SQUARE_AUTH_MODE = 'personal';
      if (ignoredKeys.length) {
        console.warn(`Client settings save ignored non-user-definable keys: ${ignoredKeys.join(', ')}`);
      }

      updateData.configuration = { ...currentConfig, ...accepted };
    }
    
    // Update the client
    await client.update(updateData);
    // Its own web address's legal pages and login details follow the settings
    await refreshVenueSite(req.user.username, updateData.configuration);
    
    console.log(`Client updated successfully: ${req.user.username}`);
    
    return res.json({
      success: true,
      returnStatus: 'successful_update',
      message: 'Client information updated successfully',
      ...(ignoredKeys.length ? { ignoredKeys } : {}),
      // A new password ends every older login (LIVE LOGIN CHECK); this one
      // keeps the person who changed it logged in
      ...(updateData.clientSecret ? {
        token: jwt.sign({ username: req.user.username, dbName: req.user.dbName, userType: 'client', sv: sessionFingerprint(updateData.clientSecret) },
          globalConfig.JWT_SECRET, { expiresIn: '24h' })
      } : {})
    });
    
  } catch (error) {
    console.error('Error updating client:', error);
    
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to update client information',
      error: error.message
    });
  }
});

// ---- VENUE LOGO UPLOAD ----
// Client Settings uploads the venue's logo instead of typing a file name.
// The header loads LOGO_FILE relative to the environment's static site,
// which every venue in the environment shares, so each venue's uploads go
// under its own venue-logos/<clientId>/ folder with a random name (no venue
// can replace another's file, and a new name means no stale CDN copy).
// Off unless STATIC_SITE_BUCKET names the static site's bucket (bootstrap.sh
// sets it); without it the page keeps the file-name box.
const staticSiteBucket = () => process.env.STATIC_SITE_BUCKET || '';
const LOGO_MAX_BYTES = 4 * 1024 * 1024;
// No SVG: it can carry script, and it's served from the site's own origin.
const LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DEFAULT_LOGO_FILE = 'indieTixLogo.png';
const venueLogoFolder = (clientId) => `venue-logos/${clientId}/`;

async function setVenueLogoFile(req, logoFile) {
  const dbCredentials = await getDatabaseCredentials(req.user.dbName);
  const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
  const client = await Client.findOne({ where: { clientID: req.user.username } });
  if (!client) return null;
  const previous = (client.configuration || {}).LOGO_FILE || '';
  const configuration = { ...(client.configuration || {}), LOGO_FILE: logoFile };
  await client.update({ configuration, updatedDate: new Date() });
  await refreshVenueSite(req.user.username, configuration);
  // Only ever delete this venue's own earlier upload.
  if (previous !== logoFile && previous.startsWith(venueLogoFolder(req.user.username))) {
    try {
      await s3.deleteObject({ Bucket: staticSiteBucket(), Key: previous }).promise();
    } catch (error) {
      console.warn(`Could not delete old logo ${previous}: ${error.message}`);
    }
  }
  return logoFile;
}

app.post('/api/client/logo', requireAuth, requireClientAuth, async (req, res) => {
  try {
    if (!staticSiteBucket()) {
      return res.status(503).json({ success: false, message: 'Logo upload is not set up for this site' });
    }
    const match = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(req.body?.dataUrl || ''));
    if (!match || !LOGO_TYPES.has(match[1].toLowerCase())) {
      return res.status(400).json({ success: false, message: 'Choose a PNG, JPG, WebP or GIF image' });
    }
    const input = Buffer.from(match[2], 'base64');
    if (input.length > LOGO_MAX_BYTES) {
      return res.status(413).json({ success: false, message: 'That image is over 4 MB' });
    }
    let png;
    try {
      // PNG keeps transparency; 600x300 is plenty for the header's 200px.
      png = await sharp(input).rotate()
        .resize({ width: 600, height: 300, fit: 'inside', withoutEnlargement: true })
        .png().toBuffer();
    } catch (error) {
      return res.status(400).json({ success: false, message: 'That file could not be read as an image' });
    }
    const key = `${venueLogoFolder(req.user.username)}logo-${crypto.randomBytes(8).toString('hex')}.png`;
    await s3.putObject({
      Bucket: staticSiteBucket(),
      Key: key,
      Body: png,
      ContentType: 'image/png',
      CacheControl: 'public, max-age=31536000, immutable'
    }).promise();
    if (!await setVenueLogoFile(req, key)) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }
    console.log(`Logo uploaded for ${req.user.username}: ${key} (${png.length} bytes)`);
    return res.json({ success: true, logoFile: key });
  } catch (error) {
    console.error('Logo upload failed:', error);
    return res.status(500).json({ success: false, message: 'Logo upload failed' });
  }
});

app.delete('/api/client/logo', requireAuth, requireClientAuth, async (req, res) => {
  try {
    if (!staticSiteBucket()) {
      return res.status(503).json({ success: false, message: 'Logo upload is not set up for this site' });
    }
    if (!await setVenueLogoFile(req, DEFAULT_LOGO_FILE)) {
      return res.status(404).json({ success: false, message: 'Client not found' });
    }
    return res.json({ success: true, logoFile: DEFAULT_LOGO_FILE });
  } catch (error) {
    console.error('Logo reset failed:', error);
    return res.status(500).json({ success: false, message: 'Could not reset the logo' });
  }
});
// ---- END VENUE LOGO UPLOAD ----

// ---- VENUE WEB ADDRESS ----
// Each venue can pick its own <name>.<VENUE_SITE_DOMAIN> address (for
// example thunderbeaver.indietix.net). Every name reaches the environment's
// one static site (a wildcard DNS record and CloudFront alias); what makes
// it the venue's is a small public folder on that site, venue-sites/<name>/:
//   site.json     {clientId, venueName, logoFile}. The login page reads it to
//                 fill in the Client ID. The clientId in it owns the name, so
//                 the folder is the reservation: no shared table, the same
//                 per-venue-folder pattern as venue-logos/.
//   privacy.html, terms.html  the venue's own legal pages, rendered from its
//                 LEGAL_* settings. A CloudFront Function serves them as
//                 <name>.<domain>/privacy.html and /terms.html, the plain URLs
//                 a 10DLC campaign registers.
// The venue's configuration keeps SITE_SUBDOMAIN, and STATIC_WEBSITE_URL
// follows it, so emails and texts link to the venue's own address.
// Off unless VENUE_SITE_DOMAIN and STATIC_SITE_BUCKET are both set.
const venueSiteDomain = () => String(process.env.VENUE_SITE_DOMAIN || '').trim().toLowerCase();
const venueSitesEnabled = () => !!(venueSiteDomain() && staticSiteBucket());
const SITE_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
const RESERVED_SITE_NAMES = new Set([
  'www', 'mail', 'email', 'smtp', 'imap', 'pop', 'mx', 'ftp', 'sftp', 'api', 'app', 'apps', 'admin',
  'administrator', 'root', 'status', 'support', 'help', 'docs', 'blog', 'signup', 'login', 'account',
  'accounts', 'billing', 'dashboard', 'static', 'assets', 'cdn', 'media', 'img', 'images', 'test',
  'staging', 'dev', 'demo', 'sandbox', 'indietix', 'square', 'security', 'abuse', 'postmaster',
  'hostmaster', 'webmaster', 'noreply', 'no-reply', 'privacy', 'legal', 'terms', 'tickets'
]);
const venueSiteFolder = (name) => `venue-sites/${name}/`;
const venueSiteUrl = (name) => `https://${name}.${venueSiteDomain()}`;

// Returns { name } or { error } (a message the page can show).
function checkSiteName(raw) {
  const name = String(raw || '').trim().toLowerCase();
  if (!SITE_NAME_PATTERN.test(name)) {
    return { error: 'Use 3 to 30 lowercase letters, numbers or hyphens, starting and ending with a letter or number' };
  }
  if (name.includes('--')) return { error: 'Use single hyphens only' };
  if (RESERVED_SITE_NAMES.has(name)) return { error: 'That address is reserved. Please pick another.' };
  return { name };
}

// The clientId that owns a name, or null if nobody does.
async function siteNameOwner(name) {
  try {
    const object = await s3.getObject({ Bucket: staticSiteBucket(), Key: `${venueSiteFolder(name)}site.json` }).promise();
    return JSON.parse(object.Body.toString('utf8')).clientId || null;
  } catch (error) {
    if (error.code === 'NoSuchKey' || error.code === 'NotFound') return null;
    throw error;
  }
}

async function siteNameAvailability(name, clientId) {
  const owner = await siteNameOwner(name);
  if (owner && owner !== clientId) return { available: false, message: 'That address is taken. Please pick another.' };
  return { available: true };
}

// Writes the venue's public folder: site.json plus its legal pages.
async function publishVenueSite(name, clientId, config = {}) {
  const Bucket = staticSiteBucket();
  const folder = venueSiteFolder(name);
  await s3.putObject({
    Bucket,
    Key: `${folder}site.json`,
    Body: JSON.stringify({
      clientId,
      venueName: config.WEB_HEADER_COMPANY || config.THEATER_NAME || '',
      logoFile: config.LOGO_FILE || DEFAULT_LOGO_FILE
    }),
    ContentType: 'application/json',
    CacheControl: 'public, max-age=60'
  }).promise();
  for (const page of LEGAL_PAGES) {
    await s3.putObject({
      Bucket,
      Key: `${folder}${page}.html`,
      Body: renderLegalPage(page, config),
      ContentType: 'text/html; charset=utf-8',
      CacheControl: 'public, max-age=300'
    }).promise();
  }
}

// Removes a name's folder, only if this venue owns it.
async function releaseVenueSite(name, clientId) {
  if (await siteNameOwner(name) !== clientId) return;
  const folder = venueSiteFolder(name);
  // Its public event pages go too (PUBLIC EVENT PAGES), before the name is free
  await syncEventPageFiles(name, {});
  await s3.deleteObjects({
    Bucket: staticSiteBucket(),
    Delete: { Objects: ['site.json', ...LEGAL_PAGES.map(page => `${page}.html`)].map(file => ({ Key: `${folder}${file}` })) }
  }).promise();
}

// Custom poster uploads go straight from the browser to the venue's own
// bucket, so its CORS rules must allow the address staff use. Adds the new
// address, drops the old one, and keeps every other origin.
async function updateVenueBucketOrigins(clientId, config, addOrigin, removeOrigin) {
  if (!config.S3_BUCKET_PREFIX) return false;
  const Bucket = config.S3_BUCKET_PREFIX + clientId.toLowerCase();
  try {
    let rules = [];
    try {
      rules = (await s3.getBucketCors({ Bucket }).promise()).CORSRules || [];
    } catch (error) {
      if (error.code !== 'NoSuchCORSConfiguration') throw error;
    }
    if (!rules.length) {
      rules = [{ AllowedHeaders: ['*'], AllowedMethods: ['PUT', 'POST', 'GET'], AllowedOrigins: [], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3000 }];
    }
    const origins = (rules[0].AllowedOrigins || []).filter(origin => origin !== removeOrigin);
    if (!origins.includes(addOrigin)) origins.push(addOrigin);
    rules[0] = { ...rules[0], AllowedOrigins: origins };
    await s3.putBucketCors({ Bucket, CORSConfiguration: { CORSRules: rules } }).promise();
    return true;
  } catch (error) {
    console.warn(`Could not update upload origins on ${Bucket}: ${error.message}`);
    return false;
  }
}

// Re-publishes after a settings or logo change (the legal pages and the
// login page's venue name and logo come from them). Never fails the save.
async function refreshVenueSite(clientId, config) {
  if (!venueSitesEnabled() || !config || !config.SITE_SUBDOMAIN) return;
  try {
    if (await siteNameOwner(config.SITE_SUBDOMAIN) !== clientId) return;
    await publishVenueSite(config.SITE_SUBDOMAIN, clientId, config);
  } catch (error) {
    console.warn(`Could not refresh venue site ${config.SITE_SUBDOMAIN}: ${error.message}`);
    return;
  }
  // The event pages show the venue's name, logo, address and store link.
  await refreshEventPages(clientId, { config });
}

app.get('/api/client/site-address', requireAuth, requireClientAuth, async (req, res) => {
  if (!venueSitesEnabled()) return res.json({ success: true, enabled: false });
  try {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
    const client = await Client.findOne({ where: { clientID: req.user.username } });
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });
    const name = (client.configuration || {}).SITE_SUBDOMAIN || null;
    return res.json({ success: true, enabled: true, domain: venueSiteDomain(), subdomain: name, url: name ? venueSiteUrl(name) : null });
  } catch (error) {
    console.error('Site address lookup failed:', error);
    return res.status(500).json({ success: false, message: 'Could not load the web address' });
  }
});

app.get('/api/client/site-address/check', requireAuth, requireClientAuth, async (req, res) => {
  if (!venueSitesEnabled()) return res.status(503).json({ success: false, message: 'Web addresses are not set up for this site' });
  const checked = checkSiteName(req.query.name);
  if (checked.error) return res.json({ success: true, available: false, message: checked.error });
  try {
    return res.json({ success: true, name: checked.name, ...(await siteNameAvailability(checked.name, req.user.username)) });
  } catch (error) {
    console.error('Site address check failed:', error);
    return res.status(500).json({ success: false, message: 'Could not check that address' });
  }
});

app.put('/api/client/site-address', requireAuth, requireClientAuth, async (req, res) => {
  if (!venueSitesEnabled()) return res.status(503).json({ success: false, message: 'Web addresses are not set up for this site' });
  const checked = checkSiteName(req.body?.name);
  if (checked.error) return res.status(400).json({ success: false, message: checked.error });
  const name = checked.name;
  const clientId = req.user.username;
  try {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
    const client = await Client.findOne({ where: { clientID: clientId } });
    if (!client) return res.status(404).json({ success: false, message: 'Client not found' });

    const availability = await siteNameAvailability(name, clientId);
    if (!availability.available) return res.status(409).json({ success: false, message: availability.message });

    const current = client.configuration || {};
    const oldName = current.SITE_SUBDOMAIN || null;
    const url = venueSiteUrl(name);
    const configuration = { ...current, SITE_SUBDOMAIN: name, STATIC_WEBSITE_URL: url };
    // Publishing first claims the name before anything points at it.
    await publishVenueSite(name, clientId, configuration);
    await client.update({ configuration, updatedDate: new Date() });
    const uploadsUpdated = await updateVenueBucketOrigins(clientId, configuration, url, oldName && oldName !== name ? venueSiteUrl(oldName) : null);
    if (oldName && oldName !== name) {
      try {
        await releaseVenueSite(oldName, clientId);
      } catch (error) {
        console.warn(`Could not release old venue site ${oldName}: ${error.message}`);
      }
    }
    // Event pages for the new address (if the venue has them turned on)
    await refreshEventPages(clientId, { config: configuration });
    console.log(`Venue ${clientId} web address set to ${url}${oldName && oldName !== name ? ` (was ${oldName})` : ''}`);
    return res.json({ success: true, subdomain: name, url, uploadsUpdated });
  } catch (error) {
    console.error('Setting the site address failed:', error);
    return res.status(500).json({ success: false, message: 'Could not save the web address' });
  }
});

// The signup page checks a name before the venue exists.
app.get('/api/public/site-address/check', async (req, res) => {
  if (!venueSitesEnabled()) return res.status(404).json({ success: false, message: 'Web addresses are not set up for this site' });
  if (signupRateLimited(req, 120)) return res.status(429).json({ success: false, message: 'Too many checks. Try again in an hour.' });
  const checked = checkSiteName(req.query.name);
  if (checked.error) return res.json({ success: true, available: false, message: checked.error });
  try {
    return res.json({ success: true, name: checked.name, ...(await siteNameAvailability(checked.name, null)) });
  } catch (error) {
    console.error('Public site address check failed:', error);
    return res.status(500).json({ success: false, message: 'Could not check that address' });
  }
});
// ---- END VENUE WEB ADDRESS ----

// ---- PUBLIC EVENT PAGES ----
// A venue with PUBLIC_EVENT_PAGES on and a claimed web address (VENUE WEB
// ADDRESS) gets public pages for its upcoming shows at
// <name>.<domain>/events/: a list, a page per show and a page per showing
// with Google event data (utils/event-pages.mjs, EVENT_PAGES_PLAN.md).
// Rebuilt whole after anything that changes them; a manifest of each file's
// hash means only changed files are written and stale ones deleted. Turning
// the setting off removes them. Never throws: a failed rebuild logs
// EVENT_PAGES_FAILED and the next one catches up (plus the nightly run).
const eventPagesOn = (config) => config.PUBLIC_EVENT_PAGES === true || config.PUBLIC_EVENT_PAGES === 'true';
const eventPagesManifestKey = (name) => `${venueSiteFolder(name)}${EVENT_PAGES_FOLDER}manifest.json`;
const sha1 = (text) => crypto.createHash('sha1').update(text).digest('hex');

async function readEventPagesManifest(name) {
  try {
    const object = await s3.getObject({ Bucket: staticSiteBucket(), Key: eventPagesManifestKey(name) }).promise();
    const manifest = JSON.parse(object.Body.toString('utf8'));
    return { files: manifest.files || {}, modified: manifest.modified || {} };
  } catch (error) {
    if (error.code === 'NoSuchKey' || error.code === 'NotFound') return { files: {}, modified: {} };
    throw error;
  }
}

// Writes `files` ({path: body}, relative to events/'s parent) and deletes
// anything the last publish wrote that isn't in it. Returns counts.
// SITEMAP DATES: the manifest also keeps when each page's content last
// changed (`modified`); with `sitemapEntries` the sitemap is rewritten with
// those dates as <lastmod>, so Google can tell which pages changed.
const isEventPagesFile = (path) => path.startsWith(EVENT_PAGES_FOLDER) || path === ROBOTS_FILE;

async function syncEventPageFiles(name, inputFiles, sitemapEntries = []) {
  const Bucket = staticSiteBucket();
  const folder = venueSiteFolder(name);
  const manifest = await readEventPagesManifest(name);
  const previous = manifest.files;
  const files = { ...inputFiles };
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const modified = {};
  for (const [path, content] of Object.entries(files)) {
    if (path === SITEMAP_FILE) continue;
    const same = previous[path] === sha1(content) && manifest.modified[path];
    modified[path] = same ? manifest.modified[path] : now;
  }
  if (sitemapEntries.length && files[SITEMAP_FILE] !== undefined) {
    files[SITEMAP_FILE] = sitemapXml(sitemapEntries.map((e) => ({ loc: e.loc, lastmod: modified[e.path] })));
  }
  const hashes = Object.fromEntries(Object.entries(files).map(([path, body]) => [path, sha1(body)]));
  const changed = Object.keys(files).filter((path) => previous[path] !== hashes[path]);
  const removed = Object.keys(previous).filter((path) => !(path in files) && isEventPagesFile(path));
  for (let i = 0; i < changed.length; i += 10) {
    await Promise.all(changed.slice(i, i + 10).map((path) => s3.putObject({
      Bucket,
      Key: `${folder}${path}`,
      Body: files[path],
      ContentType: path.endsWith('.xml') ? 'application/xml; charset=utf-8'
        : path.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8',
      CacheControl: 'public, max-age=300'
    }).promise()));
  }
  for (let i = 0; i < removed.length; i += 1000) {
    await s3.deleteObjects({ Bucket, Delete: { Objects: removed.slice(i, i + 1000).map((path) => ({ Key: `${folder}${path}` })) } }).promise();
  }
  if (Object.keys(files).length === 0) {
    await s3.deleteObject({ Bucket, Key: eventPagesManifestKey(name) }).promise().catch(() => {});
  } else if (changed.length || removed.length) {
    await s3.putObject({
      Bucket, Key: eventPagesManifestKey(name), Body: JSON.stringify({ files: hashes, modified }),
      ContentType: 'application/json', CacheControl: 'no-store'
    }).promise();
  }
  return { written: changed.length, deleted: removed.length };
}

function eventPagesVenue(name, config) {
  const siteUrl = venueSiteUrl(name);
  const logo = config.LOGO_FILE || DEFAULT_LOGO_FILE;
  return {
    name: config.WEB_HEADER_COMPANY || config.THEATER_NAME || config.LEGAL_SHORT_NAME || name,
    address: config.LEGAL_ADDRESS || '',
    siteUrl,
    logoUrl: /^https?:\/\//i.test(logo) ? logo : `${siteUrl}/${logo.replace(/^\/+/, '')}`
  };
}

// ---- EVENT TICKET LINKS (per POS provider) ----
// Where a public event page's "Buy tickets" goes, by the POS an event is
// sold through (ExternalCatalogLink.Provider). Each provider says whether
// the venue is connected to it and builds the store link from its own
// helpers; a new POS adds one entry here. A venue not connected to a
// provider (the demo has no Square) gets no link from it: its item ids
// aren't real.
const EVENT_TICKET_LINKS = {
  square: {
    connected: (config) => Boolean(config.SQUARE_ACCESS_TOKEN),
    itemUrl: (config, event, externalId) => squareApi.squareOnlineItemUrl(config.ECOMMERCE_SITE_URL, event.title, externalId)
  }
};

// The first catalog item (oldest link first) whose provider is connected
// and can link to it; null when none can.
function eventTicketUrl(config, event) {
  for (const item of event.catalogItems || []) {
    const provider = EVENT_TICKET_LINKS[item.provider];
    if (!provider || !provider.connected(config)) continue;
    const url = provider.itemUrl(config, event, item.externalId);
    if (url) return url;
  }
  return null;
}
// ---- END EVENT TICKET LINKS ----

/**
 * Rebuild one venue's public event pages.
 * @param {string|null} clientId the venue (its database name); null = read it from `pool`
 * @param {{pool?, config?}} [opts] an open pool / current config, if the caller has them
 * @returns {Promise<{skipped?: string, pages?: number, written?: number, deleted?: number}>}
 */
async function refreshEventPages(clientId, { pool, config } = {}) {
  if (!venueSitesEnabled()) return { skipped: 'web addresses are off' };
  let ownPool = null;
  try {
    if (!pool) pool = ownPool = await createClientDbConnection(clientId);
    if (!config || !clientId) {
      // One Client row per venue database (same read as the showing sync).
      const row = (await pool.query(`SELECT "clientID", "configuration" FROM "Client" WHERE "configuration" IS NOT NULL LIMIT 1`)).rows[0] || {};
      config = config || row.configuration || {};
      clientId = clientId || row.clientID;
    }
    const name = config.SITE_SUBDOMAIN;
    if (!name) return { skipped: 'no web address' };
    if (await siteNameOwner(name) !== clientId) return { skipped: 'web address not owned' };
    if (!eventPagesOn(config)) {
      const result = await syncEventPageFiles(name, {});
      return { skipped: 'turned off', ...result };
    }
    const events = (await loadPublicEvents(pool)).map((e) => ({ ...e, ticketUrl: eventTicketUrl(config, e) }));
    const { files, showingPages, sitemapEntries } = buildEventPages({ venue: eventPagesVenue(name, config), events, now: Date.now() });
    const result = await syncEventPageFiles(name, files, sitemapEntries);
    if (result.written || result.deleted) {
      console.log(`Event pages for ${clientId} (${name}): ${showingPages} showing pages, ${result.written} written, ${result.deleted} deleted`);
    }
    return { pages: showingPages, ...result };
  } catch (error) {
    console.error(`EVENT_PAGES_FAILED: ${clientId}: ${error.message}`);
    return { skipped: 'failed' };
  } finally {
    if (ownPool) await ownPool.end().catch(() => {});
  }
}

// The nightly run (index.mjs, a scheduled {"indietixTask": "rebuild-event-pages"}):
// every venue that has claimed a web address, found from the site.json
// files in venue-sites/ (no shared venue list). Drops past showings and
// picks up sell-outs getSquareOrders made.
export async function rebuildAllEventPages() {
  if (!venueSitesEnabled()) return { venues: 0 };
  const owners = new Set();
  let ContinuationToken;
  do {
    const page = await s3.listObjectsV2({ Bucket: staticSiteBucket(), Prefix: 'venue-sites/', Delimiter: '/', ContinuationToken }).promise();
    for (const prefix of page.CommonPrefixes || []) {
      const name = prefix.Prefix.slice('venue-sites/'.length, -1);
      const owner = await siteNameOwner(name).catch(() => null);
      if (owner && /^[A-Za-z0-9]+$/.test(owner)) owners.add(owner);
    }
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  const results = {};
  for (const clientId of owners) results[clientId] = await refreshEventPages(clientId);
  console.log(`Nightly event pages: ${JSON.stringify(results)}`);
  return { venues: owners.size, results };
}

// "Don't list publicly" on the Showtimes page.
app.put('/api/events/:eventId/public-listing', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool) => {
    const { eventId } = showtimeIds(req);
    if (typeof req.body?.listed !== 'boolean') throw new ShowtimeError(400, 'listed must be true or false');
    await setPublicListing(pool, eventId, req.body.listed);
    return { success: true, listed: req.body.listed };
  }));
// ---- END PUBLIC EVENT PAGES ----

// ---- SQUARE OAUTH ----
// "Connect Square": a venue authorizes the IndieTix Square app (OAuth code
// flow) instead of pasting a personal access token. A deployment turns it
// on with three environment variables:
//   SQUARE_APP_ID             the app's Application ID (Developer Dashboard)
//   SQUARE_APP_SECRET_ID      Secrets Manager secret holding the app's
//                             secret as {"client_secret": "..."}, plus the
//                             environment's app-wide webhook subscription
//                             ("webhook_signature_key", "webhook_url"), which
//                             each connected venue gets so getSquareOrders
//                             can verify that subscription's events
//   SQUARE_OAUTH_REDIRECT_URL this API's /square/oauth/callback, exactly as
//                             registered in the Developer Dashboard
// The access token goes in the venue's existing SQUARE_ACCESS_TOKEN, so
// every Lambda keeps working unchanged; the refresh token goes in Secrets
// Manager (indieTix/square/clients/{clientId}), never in the database.
// Personal-token mode (SQUARE_AUTH_MODE unset or "personal") stays the
// default, for Liberty Hall and self-hosters.
const SQUARE_OAUTH_SCOPES = [
  'MERCHANT_PROFILE_READ',
  'ITEMS_READ', 'ITEMS_WRITE',
  'INVENTORY_READ', 'INVENTORY_WRITE',
  'ORDERS_READ',
  'PAYMENTS_READ', 'PAYMENTS_WRITE',
  'CUSTOMERS_READ',
  // Memberships billed by Square (MEMBERSHIP SQUARE SYNC): read-only.
  // Venues connected before 2026-12 re-approve to add these.
  'SUBSCRIPTIONS_READ', 'INVOICES_READ'
];

function squareOAuthSettings() {
  const appId = process.env.SQUARE_APP_ID;
  const secretId = process.env.SQUARE_APP_SECRET_ID;
  const redirectUrl = process.env.SQUARE_OAUTH_REDIRECT_URL;
  return appId && secretId && redirectUrl ? { appId, secretId, redirectUrl } : null;
}

async function loadClientConfigFresh(clientId) {
  const pool = await createClientDbConnection(clientId);
  try {
    return await getClientConfiguration(pool, clientId);
  } finally {
    await pool.end();
  }
}

async function saveSquareRefreshToken(clientId, refreshToken) {
  const name = `indieTix/square/clients/${clientId}`;
  const SecretString = JSON.stringify({ refresh_token: refreshToken });
  try {
    await secretsClient.send(new PutSecretValueCommand({ SecretId: name, SecretString }));
  } catch (error) {
    if (error.name !== 'ResourceNotFoundException') throw error;
    await secretsClient.send(new CreateSecretCommand({
      Name: name,
      SecretString,
      Description: `Square OAuth refresh token for IndieTix venue ${clientId}`
    }));
  }
}

// Where the browser goes when the flow ends: back to Client Settings with
// a result the page shows. Without a known venue there's no page to go to.
function squareOAuthReturn(res, config, result) {
  if (config && config.STATIC_WEBSITE_URL) {
    return res.redirect(302, `${config.STATIC_WEBSITE_URL.replace(/\/+$/, '')}/client.html?square=${encodeURIComponent(result)}`);
  }
  return res.status(400).type('text/plain').send('Square could not be connected. Go back to Client Settings and try again.');
}

// Status for Client Settings' Connect Square panel.
app.get('/api/square/oauth/status', requireAuth, requireClientAuth, async (req, res) => {
  try {
    const config = await loadClientConfigFresh(req.user.dbName);
    res.json({
      success: true,
      available: !!squareOAuthSettings(),
      sandbox: squareApi.isSquareSandbox(),
      mode: config.SQUARE_AUTH_MODE === 'oauth' ? 'oauth' : 'personal',
      revokedAt: config.SQUARE_AUTH_MODE === 'oauth' ? (config.SQUARE_OAUTH_REVOKED_AT || null) : null,
      merchantId: config.SQUARE_MERCHANT_ID || null,
      expiresAt: config.SQUARE_TOKEN_EXPIRES_AT || null,
      locationId: config.SQUARE_LOCATION_ID || null
    });
  } catch (error) {
    console.error('Square OAuth status failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not read the Square connection' });
  }
});

// Step 1: the page asks for Square's sign-in URL (a fetch can't follow a
// redirect with the login token on it), then sends the browser there.
// state = a 10-minute token signed with the venue's own JWT_SECRET, naming
// the venue, so the public callback knows which venue it's for and can't
// be forged or replayed later.
app.get('/api/square/oauth/start', requireAuth, requireClientAuth, async (req, res) => {
  const settings = squareOAuthSettings();
  if (!settings) {
    return res.status(404).json({ success: false, message: 'Connect Square is not set up on this deployment' });
  }
  try {
    const config = await loadClientConfigFresh(req.user.dbName);
    const state = jwt.sign(
      { purpose: 'square-oauth', clientId: req.user.dbName, nonce: crypto.randomBytes(16).toString('hex') },
      config.JWT_SECRET,
      { expiresIn: '10m' }
    );
    const url = new URL(`${squareApi.squareApiBase()}/oauth2/authorize`);
    url.searchParams.set('client_id', settings.appId);
    url.searchParams.set('scope', SQUARE_OAUTH_SCOPES.join(' '));
    url.searchParams.set('session', 'false');
    url.searchParams.set('state', state);
    url.searchParams.set('redirect_uri', settings.redirectUrl);
    res.json({ success: true, url: url.toString() });
  } catch (error) {
    console.error('Square OAuth start failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not start Connect Square' });
  }
});

// Step 2 (public): Square sends the browser back here with a code. Checks
// state, swaps the code for tokens, makes sure the Square account is this
// venue's (venue ID = Square merchant ID), stores the tokens, and returns
// to Client Settings. Tokens are never logged.
app.get('/square/oauth/callback', async (req, res) => {
  const settings = squareOAuthSettings();
  const { code, state, error } = req.query;

  // Hosted signup's state is a sealed token, not a venue's JWT.
  if (typeof state === 'string' && state && !jwt.decode(state)) {
    return handleSignupCallback(req, res);
  }

  // Which venue: from state, verified below with that venue's own secret.
  const unverified = typeof state === 'string' ? jwt.decode(state) : null;
  const clientId = unverified && typeof unverified.clientId === 'string' ? unverified.clientId : null;
  if (!settings || !clientId || !/^[A-Za-z0-9]+$/.test(clientId)) {
    console.warn('Square OAuth callback: no usable state');
    return squareOAuthReturn(res, null);
  }

  let config;
  try {
    config = await loadClientConfigFresh(clientId);
  } catch (loadError) {
    console.warn(`Square OAuth callback: unknown venue ${clientId}`);
    return squareOAuthReturn(res, null);
  }
  try {
    const verified = jwt.verify(state, config.JWT_SECRET);
    if (verified.purpose !== 'square-oauth' || verified.clientId !== clientId) throw new Error('wrong purpose');
  } catch (stateError) {
    console.warn(`Square OAuth callback for ${clientId}: state rejected (${stateError.message})`);
    return squareOAuthReturn(res, config, 'expired');
  }
  if (error || typeof code !== 'string' || !code) {
    console.log(`Square OAuth callback for ${clientId}: not authorized (${error || 'no code'})`);
    return squareOAuthReturn(res, config, 'denied');
  }

  try {
    const secretResponse = await secretsClient.send(new GetSecretValueCommand({ SecretId: settings.secretId }));
    const appSecret = JSON.parse(secretResponse.SecretString);
    const clientSecret = appSecret.client_secret;
    if (!clientSecret) throw new Error('Square app secret has no client_secret');

    const tokenResponse = await squareApi.squareFetch(null, '/oauth2/token', {
      method: 'POST',
      body: JSON.stringify({
        client_id: settings.appId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: settings.redirectUrl
      })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.access_token || !tokens.refresh_token) {
      console.error(`Square OAuth token exchange failed for ${clientId}: HTTP ${tokenResponse.status} ${(tokens.errors || []).map(e => e.code).join(',')}`);
      return squareOAuthReturn(res, config, 'failed');
    }
    if (tokens.merchant_id !== clientId) {
      console.warn(`Square OAuth callback for ${clientId}: signed in as a different Square account (${tokens.merchant_id})`);
      return squareOAuthReturn(res, config, 'wrong-account');
    }

    const update = {
      SQUARE_ACCESS_TOKEN: tokens.access_token,
      SQUARE_TOKEN_EXPIRES_AT: tokens.expires_at || null,
      SQUARE_AUTH_MODE: 'oauth',
      SQUARE_MERCHANT_ID: tokens.merchant_id,
      SQUARE_OAUTH_REVOKED_AT: null
    };
    // Events for every connected venue arrive on the environment's one
    // app-wide subscription, signed with its key and URL.
    if (appSecret.webhook_signature_key && appSecret.webhook_url) {
      update.SQUARE_SIGNATURE_KEY = appSecret.webhook_signature_key;
      update.SQUARE_WEBHOOK_URL = appSecret.webhook_url;
      // With the key and URL in hand, check every webhook's signature
      // (security review 2026-12, finding 11)
      update.ENV_TYPE = 'prod';
    }
    // A venue with one active location gets it filled in, as bootstrap.sh
    // does for a personal token; with several, they pick in Client Settings.
    if (!config.SQUARE_LOCATION_ID) {
      try {
        const locationsResponse = await squareApi.squareFetch(tokens.access_token, '/v2/locations');
        const active = ((await locationsResponse.json()).locations || []).filter(l => l.status === 'ACTIVE');
        if (active.length === 1) update.SQUARE_LOCATION_ID = active[0].id;
      } catch (locationError) {
        console.warn(`Square OAuth callback for ${clientId}: locations lookup failed (${locationError.message})`);
      }
    }

    await saveSquareRefreshToken(clientId, tokens.refresh_token);
    const pool = await createClientDbConnection(clientId);
    try {
      await pool.query(
        `UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb, "updatedDate" = CURRENT_TIMESTAMP WHERE "clientID" = $2`,
        [JSON.stringify(update), clientId]
      );
    } finally {
      await pool.end();
    }
    console.log(`Square OAuth: ${clientId} connected (token expires ${update.SQUARE_TOKEN_EXPIRES_AT})`);
    return squareOAuthReturn(res, config, 'connected');
  } catch (callbackError) {
    console.error(`Square OAuth callback failed for ${clientId}:`, callbackError.message);
    return squareOAuthReturn(res, config, 'failed');
  }
});
// ---- END SQUARE OAUTH ----

// ---- HOSTED SIGNUP ----
// Self-serve signup for hosted IndieTix (Marketplace plan phase 6): a venue
// goes from the public signup page, through Square's sign-in, to a working
// box office with nobody running bootstrap.sh.
//   1. POST /api/public/signup/start: venue name, contact, Terms accepted ->
//      Square's sign-in URL. The details ride in `state` as a sealed token
//      (encrypted, 30 minutes), so nothing readable passes through Square.
//   2. The Square callback (handleSignupCallback): swaps the code, saves the
//      refresh token, and starts the onboarding Lambda in the background
//      (it takes ~20s, longer if Aurora is waking, past this Lambda's
//      timeout). The venue ID is the Square merchant ID. Then the browser
//      goes to signup.html?status=<sealed token>.
//   3. GET /api/public/signup/status: the page polls until the venue exists,
//      then the welcome email goes out exactly once, with a link to
//   4. POST /api/public/signup/set-password: sets the venue's main login
//      password, once (the link is good for 7 days).
// Signing up again with a Square account that already has a venue just
// re-sends the set-password email if the password was never set.
// Off unless HOSTED_SIGNUP_ENABLED="true", Connect Square is set up, and
// CLIENT_SETUP_FUNCTION, HOSTED_STATIC_SITE_URL and HOSTED_SENDER_EMAIL are
// set (bootstrap.sh, HOSTED_SIGNUP="true"). Optional: VENUE_BUCKET_PREFIX,
// HOSTED_TERMS_URL, HOSTED_PRIVACY_URL, HOSTED_SUPPORT_EMAIL (shown on
// support.html and the signup page). Self-hosted installs leave it off.
// The in-memory rate limit is per Lambda instance; the WAF in front of the
// API (Marketplace plan phase 7) is the real limit.
const lambdaClient = new LambdaClient({ region: process.env.AWS_REGION });
const SIGNUP_STATE_TTL = 30 * 60 * 1000;
const SIGNUP_STATUS_TTL = 2 * 60 * 60 * 1000;
const SET_PASSWORD_TTL = 7 * 24 * 60 * 60 * 1000;

function hostedSignupSettings() {
  const oauth = squareOAuthSettings();
  const site = (process.env.HOSTED_STATIC_SITE_URL || '').replace(/\/+$/, '');
  const setupFunction = process.env.CLIENT_SETUP_FUNCTION;
  const sender = process.env.HOSTED_SENDER_EMAIL;
  if (process.env.HOSTED_SIGNUP_ENABLED !== 'true' || !oauth || !site || !setupFunction || !sender) return null;
  return {
    oauth, site, setupFunction, sender,
    bucketPrefix: process.env.VENUE_BUCKET_PREFIX || 'indietix-',
    termsUrl: process.env.HOSTED_TERMS_URL || null,
    privacyUrl: process.env.HOSTED_PRIVACY_URL || null
  };
}

async function readSquareAppSecret(secretId) {
  const response = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretId }));
  const secret = JSON.parse(response.SecretString);
  if (!secret.client_secret) throw new Error('Square app secret has no client_secret');
  return secret;
}

// Signup tokens are sealed with a key derived from the Square app secret:
// nothing new to configure, and rotating the app secret voids old links.
function signupKey(appSecret) {
  return crypto.createHash('sha256').update(`indietix-hosted-signup:${appSecret.client_secret}`).digest();
}

const signupAttempts = new Map();
function signupRateLimited(req, limit = 10) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const now = Date.now();
  const recent = (signupAttempts.get(ip) || []).filter(t => now - t < 60 * 60 * 1000);
  recent.push(now);
  signupAttempts.set(ip, recent);
  return recent.length > limit;
}

function cleanSignupText(value, max) {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length >= 2 && text.length <= max ? text : null;
}

async function sendSignupWelcome({ clientId, contactName, contactEmail, sender, site, key }) {
  const setLink = `${site}/signup.html?set=${sealToken({ p: 'set-password', clientId }, key, SET_PASSWORD_TTL)}`;
  const body = [
    `Hello ${contactName},`,
    '',
    'Your IndieTix box office is ready, connected to your Square account.',
    '',
    'Set your password here (the link works once, for 7 days):',
    setLink,
    '',
    `Then log in at ${site}/login.html?client=${clientId}`,
    `Your Client ID and username are both: ${clientId}`,
    '',
    'Next steps: in Client Settings, check your theater details, then add your first showtime.',
    '',
    'IndieTix'
  ].join('\n');
  await sendEmailWithMultipleAttachments(sender, contactEmail, 'Your IndieTix box office is ready', body, []);
}

app.get('/api/public/signup/config', (req, res) => {
  const settings = hostedSignupSettings();
  res.json({
    success: true,
    enabled: !!settings,
    sandbox: squareApi.isSquareSandbox(),
    termsUrl: settings ? settings.termsUrl : null,
    privacyUrl: settings ? settings.privacyUrl : null,
    // The optional "your web address" field (VENUE WEB ADDRESS)
    siteDomain: settings && venueSitesEnabled() ? venueSiteDomain() : null,
    // support.html shows this whether or not signup is open.
    supportEmail: process.env.HOSTED_SUPPORT_EMAIL || null
  });
});

app.post('/api/public/signup/start', async (req, res) => {
  const settings = hostedSignupSettings();
  if (!settings) return res.status(404).json({ success: false, message: 'Signup is not open on this site' });
  if (signupRateLimited(req)) return res.status(429).json({ success: false, message: 'Too many signups from here. Try again in an hour.' });

  const venueName = cleanSignupText(req.body.venueName, 100);
  const contactName = cleanSignupText(req.body.contactName, 100);
  const contactEmail = String(req.body.contactEmail || '').trim();
  if (!venueName || !contactName) {
    return res.status(400).json({ success: false, message: 'Venue name and contact name are required (2 to 100 characters)' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail) || contactEmail.length > 254) {
    return res.status(400).json({ success: false, message: 'A valid contact email is required' });
  }
  if (req.body.acceptTerms !== true) {
    return res.status(400).json({ success: false, message: 'Please accept the Terms of Service and Privacy Policy' });
  }
  // Optional web address (see VENUE WEB ADDRESS); claimed in the callback.
  let siteName = null;
  if (venueSitesEnabled() && String(req.body.siteName || '').trim()) {
    const checked = checkSiteName(req.body.siteName);
    if (checked.error) return res.status(400).json({ success: false, message: checked.error });
    try {
      const availability = await siteNameAvailability(checked.name, null);
      if (!availability.available) return res.status(409).json({ success: false, message: availability.message });
    } catch (error) {
      console.error('Hosted signup start: web address check failed:', error.message);
      return res.status(500).json({ success: false, message: 'Could not check the web address' });
    }
    siteName = checked.name;
  }
  try {
    const appSecret = await readSquareAppSecret(settings.oauth.secretId);
    const state = sealToken(
      { p: 'signup', venueName, contactName, contactEmail, siteName, termsAcceptedAt: new Date().toISOString() },
      signupKey(appSecret),
      SIGNUP_STATE_TTL
    );
    const url = new URL(`${squareApi.squareApiBase()}/oauth2/authorize`);
    url.searchParams.set('client_id', settings.oauth.appId);
    url.searchParams.set('scope', SQUARE_OAUTH_SCOPES.join(' '));
    url.searchParams.set('session', 'false');
    url.searchParams.set('state', state);
    url.searchParams.set('redirect_uri', settings.oauth.redirectUrl);
    res.json({ success: true, url: url.toString() });
  } catch (error) {
    console.error('Hosted signup start failed:', error.message);
    res.status(500).json({ success: false, message: 'Could not start signup' });
  }
});

async function handleSignupCallback(req, res) {
  const settings = hostedSignupSettings();
  if (!settings) return res.status(400).type('text/plain').send('Signup is not open on this site.');
  const back = (params) => res.redirect(302, `${settings.site}/signup.html?${new URLSearchParams(params)}`);
  const { code, state, error } = req.query;

  let appSecret, key, signup;
  try {
    appSecret = await readSquareAppSecret(settings.oauth.secretId);
    key = signupKey(appSecret);
    signup = openToken(state, key, 'signup');
  } catch (secretError) {
    console.error('Hosted signup callback: app secret unavailable:', secretError.message);
    return back({ result: 'failed' });
  }
  if (!signup) return back({ result: 'expired' });
  if (error || typeof code !== 'string' || !code) return back({ result: 'denied' });

  try {
    const tokenResponse = await squareApi.squareFetch(null, '/oauth2/token', {
      method: 'POST',
      body: JSON.stringify({
        client_id: settings.oauth.appId,
        client_secret: appSecret.client_secret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: settings.oauth.redirectUrl
      })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.access_token || !tokens.refresh_token || !/^[A-Za-z0-9]+$/.test(tokens.merchant_id || '')) {
      console.error(`Hosted signup token exchange failed: HTTP ${tokenResponse.status} ${(tokens.errors || []).map(e => e.code).join(',')}`);
      return back({ result: 'failed' });
    }
    const clientId = tokens.merchant_id;

    // A venue for this Square account already exists: don't create another.
    let existing = null;
    try {
      existing = await loadClientConfigFresh(clientId);
    } catch {
      existing = null;
    }
    if (existing) {
      if (existing.SIGNUP_SOURCE === 'hosted' && !existing.SIGNUP_PASSWORD_SET_AT) {
        await sendSignupWelcome({ clientId, contactName: signup.contactName, contactEmail: signup.contactEmail, sender: existing.SENDER_EMAIL || settings.sender, site: settings.site, key });
      }
      console.log(`Hosted signup: ${clientId} already has a venue`);
      return back({ result: 'exists', client: clientId });
    }

    if (!appSecret.webhook_signature_key || !appSecret.webhook_url) {
      console.error('Hosted signup: the app secret has no webhook_signature_key/webhook_url (bootstrap.sh SQUARE_WEBHOOK_AUTO)');
      return back({ result: 'failed' });
    }

    let locationId = '';
    try {
      const locationsResponse = await squareApi.squareFetch(tokens.access_token, '/v2/locations');
      const active = ((await locationsResponse.json()).locations || []).filter(l => l.status === 'ACTIVE');
      if (active.length === 1) locationId = active[0].id;
    } catch (locationError) {
      console.warn(`Hosted signup ${clientId}: locations lookup failed (${locationError.message})`);
    }

    await saveSquareRefreshToken(clientId, tokens.refresh_token);
    // Claim the chosen web address now; if someone took it meanwhile, the
    // venue keeps the shared address and can pick another in Client Settings.
    let siteName = null;
    if (signup.siteName && venueSitesEnabled()) {
      try {
        if ((await siteNameAvailability(signup.siteName, clientId)).available) {
          await publishVenueSite(signup.siteName, clientId, { WEB_HEADER_COMPANY: signup.venueName });
          siteName = signup.siteName;
        }
      } catch (siteError) {
        console.warn(`Hosted signup ${clientId}: could not claim ${signup.siteName} (${siteError.message})`);
      }
    }
    await lambdaClient.send(new InvokeCommand({
      FunctionName: settings.setupFunction,
      InvocationType: 'Event',
      Payload: Buffer.from(JSON.stringify({
        username: clientId,
        // The main login's password is set from the welcome email; this
        // one is never shown to anyone.
        clientSecret: crypto.randomBytes(24).toString('base64url'),
        contactName: signup.contactName,
        clientEmail: signup.contactEmail,
        theater_name: signup.venueName,
        sender_email: settings.sender,
        s3_bucket_prefix: settings.bucketPrefix,
        square_access_token: tokens.access_token,
        square_signature_key: appSecret.webhook_signature_key,
        square_webhook_url: appSecret.webhook_url,
        square_location_id: locationId,
        square_oauth: { merchant_id: clientId, expires_at: tokens.expires_at || null },
        settings: {
          STATIC_WEBSITE_URL: siteName ? venueSiteUrl(siteName) : settings.site,
          WEB_HEADER_COMPANY: signup.venueName,
          SENDER_EMAIL: settings.sender
        }
      }))
    }));
    console.log(`Hosted signup: creating venue ${clientId} (Terms accepted ${signup.termsAcceptedAt})`);
    return back({ status: sealToken({ p: 'signup-status', clientId, siteName }, key, SIGNUP_STATUS_TTL) });
  } catch (signupError) {
    console.error('Hosted signup callback failed:', signupError.message);
    return back({ result: 'failed' });
  }
}

app.get('/api/public/signup/status', async (req, res) => {
  const settings = hostedSignupSettings();
  if (!settings) return res.status(404).json({ success: false, message: 'Signup is not open on this site' });
  let key, status;
  try {
    key = signupKey(await readSquareAppSecret(settings.oauth.secretId));
    status = openToken(req.query.token, key, 'signup-status');
  } catch (error) {
    console.error('Hosted signup status: app secret unavailable:', error.message);
    return res.status(500).json({ success: false, message: 'Could not check signup' });
  }
  if (!status) return res.status(400).json({ success: false, message: 'This signup link has expired' });

  let pool;
  try {
    pool = await createClientDbConnection(status.clientId);
    // The first poll that finds the venue sends the welcome email; the
    // conditional update makes sure only one ever does.
    const welcomeFields = { SIGNUP_WELCOME_SENT_AT: new Date().toISOString() };
    if (status.siteName && venueSitesEnabled()) welcomeFields.SITE_SUBDOMAIN = status.siteName;
    const claimed = await pool.query(
      `UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb, "updatedDate" = CURRENT_TIMESTAMP
       WHERE "clientID" = $2 AND NOT ("configuration"::jsonb ? 'SIGNUP_WELCOME_SENT_AT')
       RETURNING "contactName", "clientEmail", "configuration"`,
      [JSON.stringify(welcomeFields), status.clientId]
    );
    if (claimed.rows.length) {
      const row = claimed.rows[0];
      const config = typeof row.configuration === 'string' ? JSON.parse(row.configuration) : row.configuration;
      if (config.SITE_SUBDOMAIN) {
        // Full settings now exist: publish the real legal pages, and let
        // poster uploads work from the shared address too.
        await refreshVenueSite(status.clientId, config);
        await updateVenueBucketOrigins(status.clientId, config, new URL(settings.site).origin, null);
      }
      const site = config.SITE_SUBDOMAIN && config.STATIC_WEBSITE_URL ? String(config.STATIC_WEBSITE_URL).replace(/\/+$/, '') : settings.site;
      await sendSignupWelcome({ clientId: status.clientId, contactName: row.contactName, contactEmail: row.clientEmail, sender: config.SENDER_EMAIL || settings.sender, site, key });
      console.log(`Hosted signup: ${status.clientId} is ready; welcome email sent`);
    }
    return res.json({ success: true, ready: true, clientId: status.clientId });
  } catch {
    // No credentials or database yet: onboarding is still running.
    return res.json({ success: true, ready: false });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
});

app.post('/api/public/signup/set-password', async (req, res) => {
  const settings = hostedSignupSettings();
  if (!settings) return res.status(404).json({ success: false, message: 'Signup is not open on this site' });
  if (signupRateLimited(req, 20)) return res.status(429).json({ success: false, message: 'Too many attempts. Try again in an hour.' });
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (password.length < 10 || password.length > 200) {
    return res.status(400).json({ success: false, message: 'Use a password of at least 10 characters' });
  }
  let target;
  try {
    target = openToken(req.body.token, signupKey(await readSquareAppSecret(settings.oauth.secretId)), 'set-password');
  } catch (error) {
    console.error('Hosted signup set-password: app secret unavailable:', error.message);
    return res.status(500).json({ success: false, message: 'Could not set the password' });
  }
  if (!target) return res.status(400).json({ success: false, message: 'This link has expired. Sign up again with the same Square account to get a new one.' });

  let pool;
  try {
    pool = await createClientDbConnection(target.clientId);
    const hashed = await bcrypt.hash(password, 10);
    const updated = await pool.query(
      `UPDATE "Client" SET "clientSecret" = $1, "configuration" = "configuration"::jsonb || $2::jsonb, "updatedDate" = CURRENT_TIMESTAMP
       WHERE "clientID" = $3 AND NOT ("configuration"::jsonb ? 'SIGNUP_PASSWORD_SET_AT')
       RETURNING "clientID", "configuration"`,
      [hashed, JSON.stringify({ SIGNUP_PASSWORD_SET_AT: new Date().toISOString() }), target.clientId]
    );
    if (!updated.rows.length) {
      return res.status(409).json({ success: false, message: 'The password was already set. Log in, or use Forgot password.' });
    }
    console.log(`Hosted signup: ${target.clientId} set its password`);
    const savedConfig = typeof updated.rows[0].configuration === 'string' ? JSON.parse(updated.rows[0].configuration) : (updated.rows[0].configuration || {});
    const site = savedConfig.SITE_SUBDOMAIN && savedConfig.STATIC_WEBSITE_URL ? String(savedConfig.STATIC_WEBSITE_URL).replace(/\/+$/, '') : settings.site;
    return res.json({ success: true, clientId: target.clientId, loginUrl: `${site}/login.html?client=${target.clientId}` });
  } catch (error) {
    console.error('Hosted signup set-password failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not set the password' });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
});
// ---- END HOSTED SIGNUP ----

// ---- PUBLIC STATUS PAGE ----
// GET /api/public/status powers status.html: one line per part of IndieTix,
// "operational" or "problem", read from this environment's error alarms
// (infrastructure/alarms; STATUS_ALARM_PREFIX is their name prefix, e.g.
// "indietix-prod"). Only the component names below are ever sent, never
// alarm names, reasons or numbers. A component is listed only if at least
// one of its alarms exists here. The "ticket-orders-logged-errors" alarm
// is left out on purpose: one stray error line (a bogus webhook) trips it,
// which is worth an operator email but not a public "problem". Cached for
// a minute so a busy status page can't run up CloudWatch calls.
const STATUS_COMPONENTS = [
  { name: 'Ticket sales and delivery', alarms: ['ticket-orders-crashed', 'ticket-orders-stuck-in-queue', 'square-webhook-receiver-crashed', 'square-webhook-endpoint-errors'] },
  { name: 'Box office pages and door scanning', alarms: ['qrscanner-server-errors', 'qrscanner-crashed'] },
  { name: 'Text messages', alarms: ['inbound-sms-crashed'] },
  { name: 'Square connection', alarms: ['square-token-refresher-crashed'] },
  { name: 'Showtime updates in Square', alarms: ['expire-showtimes-crashed'] },
  { name: 'Nightly box-office reports', alarms: ['daily-box-office-report-crashed'] },
  { name: 'Marketing posts', alarms: ['marquee-engine-crashed'] }
];
const STATUS_CACHE_MS = 60 * 1000;
let statusCache = { prefix: null, at: 0, body: null };
const cloudWatchClient = new CloudWatchClient({});

app.get('/api/public/status', async (req, res) => {
  const prefix = process.env.STATUS_ALARM_PREFIX;
  if (!prefix) return res.json({ enabled: false });
  res.set('Cache-Control', 'public, max-age=30');
  if (statusCache.body && statusCache.prefix === prefix && Date.now() - statusCache.at < STATUS_CACHE_MS) {
    return res.json(statusCache.body);
  }
  try {
    const states = new Map(); // alarm name without the prefix -> state
    let NextToken;
    do {
      const page = await cloudWatchClient.send(new DescribeAlarmsCommand({
        AlarmNamePrefix: `${prefix}-`, AlarmTypes: ['MetricAlarm'], NextToken
      }));
      for (const alarm of page.MetricAlarms || []) {
        states.set(alarm.AlarmName.slice(prefix.length + 1), alarm.StateValue);
      }
      NextToken = page.NextToken;
    } while (NextToken);

    const components = STATUS_COMPONENTS
      .filter(c => c.alarms.some(a => states.has(a)))
      .map(c => ({ name: c.name, status: c.alarms.some(a => states.get(a) === 'ALARM') ? 'problem' : 'operational' }));
    const body = {
      enabled: true,
      checkedAt: new Date().toISOString(),
      overall: components.some(c => c.status === 'problem') ? 'problem' : 'operational',
      components
    };
    statusCache = { prefix, at: Date.now(), body };
    return res.json(body);
  } catch (error) {
    console.error('GET /api/public/status error:', error.message);
    return res.status(503).json({ enabled: true, message: 'Status is unavailable right now' });
  }
});
// ---- END PUBLIC STATUS PAGE ----

// ---- CLIENT UI CONFIG ----
// The handful of non-sensitive Client.configuration keys that operator pages
// (Add Movie, Add Event, Order) need. Those pages used to call the full
// GET /api/client, which returns the whole configuration -- Square tokens,
// FTP credentials, social tokens -- and is client-login-only, so sub-users
// got a 403 and the pages silently fell back to defaults. Same response shape as
// GET /api/client (client.configuration) so callers only change the URL.
// (GET /api/client itself is client-login-only: Client Settings is the
// master account's page.)
const UI_CONFIG_KEYS = ['EVENT_LOCATIONS', 'EVENT_DESCRIPTORS', 'SHOWTIME_BUFFER_MINUTES', 'USERS_NAMES', 'ROOM_CAPACITY'];

app.get('/api/client/ui-config', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  try {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);

    const client = await Client.findOne({
      where: {
        clientID: req.user.username
      }
    });

    if (!client) {
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_no_client',
        message: 'Client not found'
      });
    }

    const config = client.configuration || {};
    const configuration = {};
    for (const key of UI_CONFIG_KEYS) {
      if (config[key] !== undefined) configuration[key] = config[key];
    }

    res.json({
      success: true,
      client: { configuration }
    });
  } catch (error) {
    console.error('Error fetching client UI config:', error);
    res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Internal server error'
    });
  }
});
// ---- END CLIENT UI CONFIG ----

// Lightweight branding endpoint for header components
app.get('/api/client/branding', requireAuth, requirePermission(...PERMS_ANY), async (req, res) => {
  try {
    // Get client-specific models
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { Client } = await initializeClientModel(req.user.dbName, dbCredentials);
    
    const client = await Client.findOne({
      where: {
        clientID: req.user.username
      }
    });
    
    if (!client) {
      return res.status(404).json({ 
        success: false,
        returnStatus: 'failed_no_client',
        message: 'Client not found' 
      });
    }
    
    // Extract only branding-related configuration
    const config = client.configuration || {};
    const brandingData = {
      webHeaderCompany: config.WEB_HEADER_COMPANY || 'IndieTix',
      logoFile: config.LOGO_FILE || 'indieTixLogo.png',
      theaterName: config.THEATER_NAME || '',
      clientID: client.clientID
    };
    
    res.json({
      success: true,
      branding: brandingData
    });
  } catch (error) {
    console.error('Error fetching client branding:', error);
    res.status(500).json({ 
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Internal server error', 
      error: error.message 
    });
  }
});


app.post('/api/checkout', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  const { qrCode } = req.body;
  
  if (!qrCode) {
    return res.status(400).json({ 
      returnStatus: 'failed_invalid_request', 
      message: 'QR code is required' 
    });
  }
  
  let userPool;
  try {
    // Create a connection to the user-specific database using JWT info
    userPool = await createDbConnection(req.user.dbName);
    
    // Check if QR code exists and its status
    const checkResult = await userPool.query(
      'SELECT "ID", "CheckedIn", "ExpirationDate" FROM "QRCodeProduct" WHERE "QRCode" = $1',
      [qrCode]
    );
    
    // QR code not found in database (or hidden by the sub-user's data filter)
    if (checkResult.rows.length === 0 || !(await ticketPassesDataFilter(req, 'QRCode', qrCode))) {
      await userPool.end();
      return res.json({ returnStatus: 'failed_no_QRCode' });
    }
    
    const qrCodeRecord = checkResult.rows[0];
    
    // Check if already checked out (not checked in)
    if (!qrCodeRecord.CheckedIn) {
      await userPool.end();
      return res.json({ returnStatus: 'failed_already_checked_out' });
    }
    
    // Check if expired
    const currentDate = new Date();
    const expirationDate = new Date(qrCodeRecord.ExpirationDate);
    
    if (currentDate > expirationDate) {
      await userPool.end();
      return res.json({ 
        returnStatus: 'failed_expired_qrcode', 
        expirationDate: expirationDate.toISOString() 
      });
    }
    
    // Update the QR code to checked out (CheckedIn = false). Conditional, so
    // two undos racing don't both report success.
    const updated = await userPool.query(
      'UPDATE "QRCodeProduct" SET "CheckedIn" = false, "LastEditedDate" = $1 WHERE "ID" = $2 AND "CheckedIn" = true RETURNING "ID"',
      [currentDate.toISOString(), qrCodeRecord.ID]
    );
    if (updated.rows.length === 0) {
      await userPool.end();
      return res.json({ returnStatus: 'failed_already_checked_out' });
    }
    await logCheckIn(userPool, req, {
      ticketId: qrCodeRecord.ID, action: 'check_out', result: 'successful_checkout',
      source: req.body.source === 'manual' ? 'manual' : 'scanner'
    });
    
    await userPool.end();
    return res.json({ returnStatus: 'successful_checkout' });
    
  } catch (error) {
    console.error('Database error:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ 
      returnStatus: 'failed_server_error',
      message: 'An error occurred while processing your request',
      error: error.message
    });
  }
});

// ---- ORDER REFUND ATTRIBUTION ----
// A refund from the Orders page (POST /api/orders/:orderId/refund) lists the
// tickets it invalidated, by QR code, in its order's OrderMetaData.refund.
// Those tickets show who refunded them and why, and can't be marked valid
// again. Tickets marked invalid by hand ("Mark as Invalid") aren't listed,
// so they can still be toggled back.
// ---- ORDER <-> TICKET LINKS ----
// The Tickets and Orders pages link to each other: a ticket row's order
// number opens order.html?order=<Order.ID>; an order's number opens
// products.html?order=<Order.ID> (all of its tickets). Both list routes take
// ?order= and still apply the caller's data filter, so a link never shows a
// sub-user anything their filter hides.
/** undefined = not asked; a positive integer; false = a bad value. */
function orderIdParam(value) {
  if (value === undefined || value === '') return undefined;
  return /^[1-9][0-9]{0,9}$/.test(String(value)) ? Number(value) : false;
}
/** Map of ticket ID -> { id: Order.ID, number: Order.OrderID (Square's order id) }. */
async function getOrdersForTickets(sequelizeInstance, ticketIds) {
  const orders = new Map();
  if (!ticketIds.length) return orders;
  const rows = await sequelizeInstance.query(
    `SELECT pto."QRCodeProductID" AS "ticketId", o."ID" AS "id", o."OrderID" AS "number"
     FROM "QRCodeProductToOrder" pto JOIN "Order" o ON o."ID" = pto."OrderID"
     WHERE pto."QRCodeProductID" IN (:ticketIds)`,
    { replacements: { ticketIds }, type: Sequelize.QueryTypes.SELECT }
  );
  for (const row of rows) orders.set(Number(row.ticketId), { id: row.id, number: row.number });
  return orders;
}
// ---- END ORDER <-> TICKET LINKS ----

async function getOrderRefundsForTickets(sequelizeInstance, ticketIds) {
  const refunds = new Map();
  if (!ticketIds.length) return refunds;
  const rows = await sequelizeInstance.query(
    `SELECT qp."ID" AS "id", qp."QRCode" AS "qrCode", o."OrderMetaData" AS "meta"
     FROM "QRCodeProduct" qp
     JOIN "QRCodeProductToOrder" pto ON pto."QRCodeProductID" = qp."ID"
     JOIN "Order" o ON o."ID" = pto."OrderID"
     WHERE qp."ID" IN (:ticketIds)`,
    { replacements: { ticketIds }, type: Sequelize.QueryTypes.SELECT }
  );
  for (const row of rows) {
    let meta = row.meta;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta); } catch { meta = null; }
    }
    const refund = meta?.refund;
    if (refund && Array.isArray(refund.refundedTickets) && refund.refundedTickets.includes(row.qrCode)) {
      refunds.set(Number(row.id), {
        refundedBy: refund.refundedBy || '',
        refundReason: refund.refundReason || '',
        refundedAt: refund.refundedAt || null
      });
    }
  }
  return refunds;
}
// ---- END ORDER REFUND ATTRIBUTION ----

// API route to toggle refund status for a product by ID
app.post('/api/products/:id/refund', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  try {
    const { id } = req.params;
    
    // Get client-specific models
	const dbCredentials = await getDatabaseCredentials(req.user.dbName);
	const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    
    const product = await QRCodeProduct.findByPk(id);
    
    if (!product || !(await ticketPassesDataFilter(req, 'ID', id))) {
      return res.status(404).json({ 
        success: false, 
        returnStatus: 'failed_no_product',
        message: 'Product not found' 
      });
    }
    
    // Get current status (default to 'valid' if null/undefined)
    const currentStatus = product.status || 'valid';

    // A ticket invalidated by an order refund stays invalid
    if (currentStatus === 'refunded') {
      const orderRefunds = await getOrderRefundsForTickets(QRCodeProduct.sequelize, [Number(id)]);
      if (orderRefunds.has(Number(id))) {
        return res.status(409).json({
          success: false,
          returnStatus: 'failed_order_refunded',
          message: 'This ticket was refunded with its order and can\'t be marked valid again'
        });
      }
    }
    
    // Toggle the status
    const newStatus = currentStatus === 'valid' ? 'refunded' : 'valid';
    
    // Update the product status
    await product.update({
      status: newStatus,
      lastEditedDate: new Date()
    });

    // ---- NATIVE EVENTS: showings follow ticket changes ----
    let showtimes = [];
    let syncPool;
    try {
      syncPool = await createDbConnection(req.user.dbName);
      showtimes = await syncShowingsAfterTicketChange(syncPool, { ticketIds: [Number(id)] });
    } catch (error) {
      console.error(`SHOWING_SYNC_FAILED: after ticket ${id} changed: ${error.message}`);
    } finally {
      if (syncPool) await syncPool.end().catch(() => {});
    }
    // ---- END NATIVE EVENTS ----
    
    return res.json({ 
      success: true, 
      showtimes,
      returnStatus: 'successful_refund_toggle',
      message: `Product status changed to ${newStatus}`,
      newStatus: newStatus,
      product 
    });
  } catch (error) {
    console.error('Error toggling refund status:', error);
    return res.status(500).json({ 
      success: false,
      returnStatus: 'failed_server_error',
      message: 'An error occurred while processing your request',
      error: error.message
    });
  }
});



// ---- TICKET TRANSFER ----
// Moves a valid, not-yet-checked-in ticket to a new recipient: generates a
// brand new QR code + PDF for them (via the shared ticket-pdf-lib layer --
// the same QR-gen/PDF-overlay logic getSquareOrders uses for original
// tickets, ported fresh rather than touching that pipeline), emails it to
// the recipient, and marks the original ticket 'transferred' so it can
// never be scanned again. bdor_for_date already treats 'transferred' as
// zero-contribution everywhere (see clientSetup-Teardown's
// createDatabaseObjects) -- the new row carries the real sale forward for
// box-office reporting, so nothing double-counts or drops out.
//
// Deliberately email-only for now, no SMS: the recipient is a brand new
// contact who has never gone through the SMS opt-in/consent flow, and
// this isn't the place to invent a second consent-bypass path.
app.post('/api/products/:id/transfer', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
  const { id } = req.params;
  const { recipientFirstName, recipientLastName, recipientEmail, recipientPhone } = req.body;

  if (!recipientEmail || !recipientEmail.includes('@')) {
    return res.status(400).json({
      success: false,
      returnStatus: 'failed_validation',
      message: 'A valid recipient email address is required'
    });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);

    const originalResult = await userPool.query(
      `SELECT qp.*, pto."OrderID" AS "OrderID"
       FROM "QRCodeProduct" qp
       JOIN "QRCodeProductToOrder" pto ON pto."QRCodeProductID" = qp."ID"
       WHERE qp."ID" = $1
       LIMIT 1`,
      [id]
    );

    if (originalResult.rows.length === 0) {
      await userPool.end();
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_no_product',
        message: 'Ticket not found'
      });
    }

    const original = originalResult.rows[0];
    const currentStatus = original.Status || 'valid';

    if (currentStatus !== 'valid') {
      await userPool.end();
      return res.status(409).json({
        success: false,
        returnStatus: 'failed_not_transferable',
        message: `Only valid tickets can be transferred (current status: ${currentStatus})`
      });
    }

    if (original.CheckedIn) {
      await userPool.end();
      return res.status(409).json({
        success: false,
        returnStatus: 'failed_already_checked_in',
        message: 'This ticket has already been checked in and cannot be transferred'
      });
    }

    const normalizedPhone = recipientPhone ? normalizeToE164(recipientPhone) : null;
    const newQrCode = `TRANSFER-${crypto.randomBytes(12).toString('base64url')}`;

    // Render the new ticket PDF before touching the database -- if PDF
    // generation fails, nothing has changed yet and the request just errors.
    const bucketName = globalConfig.S3_BUCKET_PREFIX + req.user.username.toLowerCase();
    const templateKey = globalConfig.TICKET_FILENAME || 'ticket_horizontal.pdf';
    const orientation = globalConfig.TICKET_ORIENTATION || 'horizontal';

    const [qrCodeBuffer, templatePdfBuffer] = await Promise.all([
      generateQRCode(newQrCode),
      s3.getObject({ Bucket: bucketName, Key: templateKey }).promise().then(r => r.Body)
    ]);

    const orderInfo = {
      name: original.ProductName,
      variation: original.ProductSeatCode,
      itemModifierValues: original.ProductDetails
    };
    const newPdfBuffer = await renderTicketPdf(templatePdfBuffer, qrCodeBuffer, orderInfo, orientation);

    const newPdfKey = `tickets-out/QR-Ticket-${newQrCode}.pdf`;
    await s3.putObject({
      Bucket: bucketName,
      Key: newPdfKey,
      Body: newPdfBuffer,
      ContentType: 'application/pdf'
    }).promise();

    // Now the database changes -- both in one transaction so a half-done
    // transfer (new row created but old one not marked, or vice versa)
    // can't happen.
    const client = await userPool.connect();
    let newProductId;
    try {
      await client.query('BEGIN');

      const insertResult = await client.query(
        `INSERT INTO "QRCodeProduct"
          ("QRCode", "CheckedIn", "CreatedDate", "ExpirationDate", "LastEditedDate",
           "ProductMetadata", "ProductDate", "ProductName", "ProductLocation", "ProductType",
           "ProductDetails", "ProductPrice", "ProductID", "EmailAddress", "FirstName", "LastName",
           "PhoneNumber", "Distributor", "ProductVenue", "ProductSeatCode", "Status")
         VALUES
          ($1, false, NOW(), $2, NOW(),
           $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17, 'valid')
         RETURNING "ID"`,
        [
          newQrCode,
          original.ExpirationDate,
          original.ProductMetadata ? JSON.stringify(original.ProductMetadata) : null,
          original.ProductDate,
          original.ProductName,
          original.ProductLocation,
          original.ProductType,
          original.ProductDetails,
          original.ProductPrice,
          original.ProductID,
          recipientEmail,
          recipientFirstName || null,
          recipientLastName || null,
          normalizedPhone,
          original.Distributor,
          original.ProductVenue,
          original.ProductSeatCode
        ]
      );
      newProductId = insertResult.rows[0].ID;

      await client.query(
        `INSERT INTO "QRCodeProductToOrder" ("QRCodeProductID", "OrderID") VALUES ($1, $2)`,
        [newProductId, original.OrderID]
      );

      await client.query(
        `UPDATE "QRCodeProduct" SET "Status" = 'transferred', "LastEditedDate" = NOW() WHERE "ID" = $1`,
        [original.ID]
      );

      await client.query('COMMIT');
    } catch (dbError) {
      await client.query('ROLLBACK');
      throw dbError;
    } finally {
      client.release();
    }

    await userPool.end();
    userPool = null;

    // Email the new ticket to the recipient. A failure here doesn't roll
    // back the transfer -- the ticket is real and valid either way; staff
    // can resend from the order/ticket if the email bounces.
    try {
      const recipientName = `${recipientFirstName || ''} ${recipientLastName || ''}`.trim() || 'there';
      const subject = `Your Transferred Ticket - ${original.ProductName}`;
      const body = `Hi ${recipientName},

A ticket has been transferred to you: ${original.ProductName}.

Please find your new ticket attached as a PDF. Save it to your phone or print it to bring to the event.

Best regards,
${globalConfig.WEB_HEADER_COMPANY || 'IndieTix'}`;

      await sendEmailWithMultipleAttachments(
        globalConfig.SENDER_EMAIL,
        recipientEmail,
        subject,
        body,
        [{ filename: `QR-Ticket-${newQrCode}.pdf`, content: newPdfBuffer, contentType: 'application/pdf' }]
      );
    } catch (emailError) {
      console.error('Transfer succeeded but failed to email the new ticket:', emailError);
      return res.json({
        success: true,
        returnStatus: 'successful_transfer_email_failed',
        message: 'Ticket transferred, but the email to the recipient failed to send',
        newProductId,
        newQrCode
      });
    }

    return res.json({
      success: true,
      returnStatus: 'successful_transfer',
      message: 'Ticket transferred successfully',
      newProductId,
      newQrCode
    });

  } catch (error) {
    console.error('Error transferring ticket:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'An error occurred while transferring the ticket',
      error: error.message
    });
  }
});
// ---- end TICKET TRANSFER ----

// Main application route (authenticated)
app.get('/', requireAuth, requirePermission(...PERMS_DOOR), (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Resend email endpoint
app.post('/api/orders/:orderId/resend-email', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  try {
    const { orderId } = req.params;
    
    if (!orderId) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_order_id',
        message: 'Order ID is required'
      });
    }

    // Get client-specific models
const dbCredentials = await getDatabaseCredentials(req.user.dbName);
const { Order } = await initializeModelForClientOrder(req.user.dbName, dbCredentials);
    
    // Find the order
    const order = await Order.findByPk(orderId);
    
    if (!order) {
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_no_order',
        message: 'Order not found'
      });
    }

    // Query to get QR codes associated with this order
    const userPool = await createDbConnection(req.user.dbName);
    const qrCodeResult = await userPool.query(
      'SELECT cp."QRCode" FROM "Order" as o JOIN "QRCodeProductToOrder" as pto ON o."ID" = pto."OrderID" JOIN "QRCodeProduct" cp ON pto."QRCodeProductID" = cp."ID" WHERE o."ID" = $1',
      [orderId]
    );
    await userPool.end();

    if (qrCodeResult.rows.length === 0) {
      return res.status(404).json({
        success: false,
        returnStatus: 'failed_no_qrcodes',
        message: 'No QR codes found for this order'
      });
    }

    // Extract QR codes from query result
    const qrCodes = qrCodeResult.rows.map(row => row.QRCode);
    console.log('Found QR codes for order:', qrCodes);

    // Validate email address
    const emailAddress = order.emailAddress;
    if (!emailAddress || !emailAddress.includes('@')) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_invalid_email',
        message: 'Invalid email address'
      });
    }

    // Prepare email content
    const customerName = `${order.firstName || ''} ${order.lastName || ''}`.trim() || 'Valued Customer';
    const orderMetaData = order.orderMetaData || {};
    
    console.log('Sending email to:', emailAddress);
    console.log('Customer name:', customerName);

    const subject = `Your QR Code Ticket - Order ${order.orderID}`;
    const emailBody = `Dear ${customerName},

Thank you for your order! Please find your QR code ticket(s) attached.

Order Details:
- Order ID: ${order.orderID}
- Created: ${order.createdDate}
- Customer: ${customerName}
- Email: ${order.emailAddress}
${orderMetaData.eventName ? `- Event: ${orderMetaData.eventName}` : ''}
${orderMetaData.ticketCount ? `- Number of Tickets: ${orderMetaData.ticketCount}` : ''}
${orderMetaData.totalAmount ? `- Total Amount: ${orderMetaData.totalAmount}` : ''}

Please save the attached QR code(s) to your phone or print them out to bring to the event.

Best regards,
Liberty Hall Team`;

    // Generate QR code attachments from S3 using the found QR codes
    const bucketName = globalConfig.S3_BUCKET_PREFIX+req.user.username.toLowerCase();
    const qrAttachments = await generateQRCodeAttachments(order, qrCodes, bucketName);
    
    // Send email
    const sender = globalConfig.SENDER_EMAIL;
    await sendEmailWithMultipleAttachments(sender, emailAddress, subject, emailBody, qrAttachments);

    // Update LastEditedDate
    await order.update({
      lastEditedDate: new Date()
    });

    return res.json({
      success: true,
      returnStatus: 'successful_resend',
      message: 'Email resent successfully',
      emailAddress: emailAddress,
      qrCodesAttached: qrCodes.length
    });

  } catch (error) {
    console.error('Error resending email:', error);
    
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_email_service',
      message: 'Failed to resend email',
      error: error.message
    });
  }
});

async function generateQRCodeAttachments(order, qrCodes, bucketName) {
  const attachments = [];
  
  // Iterate through all QR codes and fetch each from S3
  for (let i = 0; i < qrCodes.length; i++) {
    const qrCode = qrCodes[i];
    
    try {
      const encodedQrCode = "QR-Ticket-" + s3UrlEncode(qrCode);
      const s3Key = `tickets-out/${encodedQrCode}.pdf`;
      
      console.log(`Fetching QR code ${i + 1}/${qrCodes.length}: ${qrCode} from ${s3Key}`);
      
      const fileContent = await getS3FileContent(bucketName, s3Key);
      
      attachments.push({
        filename: `${encodedQrCode}.pdf`,
        content: fileContent,
        contentType: 'application/pdf'
      });
      
      console.log(`Successfully attached QR code: ${qrCode}`);
      
    } catch (s3Error) {
      console.error(`Error fetching QR code ${qrCode} from S3:`, s3Error);
      // Continue with other QR codes even if one fails
    }
  }
  
  if (attachments.length === 0) {
    throw new Error(`No ticket files found in S3 for any of the ${qrCodes.length} QR codes`);
  }
  
  console.log(`Successfully generated ${attachments.length} attachments out of ${qrCodes.length} QR codes`);
  return attachments;
}

// Email sending function using AWS v2. `html` is optional -- when given,
// mailcomposer sends a multipart/alternative message (html + text fallback);
// existing callers that don't pass it are unaffected.
async function sendEmailWithMultipleAttachments(sender, recipient, subject, body, attachments, html) {
  const mail = mailcomposer({
    from: sender,
    to: recipient,
    subject: subject,
    text: body,
    ...(html ? { html } : {}),
    attachments: attachments
  });

  const mimeMessage = await new Promise((resolve, reject) => {
    mail.build((err, message) => {
      if (err) reject(err);
      else resolve(message);
    });
  });

  // Use AWS v2 SES
  const result = await ses.sendRawEmail({
    RawMessage: { Data: mimeMessage }
  }).promise();

  return result;
}

// Helper function to fetch file content from S3
async function getS3FileContent(bucketName, key) {
  const params = {
    Bucket: bucketName,
    Key: key
  };
  
  const response = await s3.getObject(params).promise();
  return response.Body; // AWS v2 returns Buffer directly
}

// Edit order endpoint
app.put('/api/orders/:orderId/edit', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { firstName, lastName, phoneNumber, emailAddress } = req.body;
    
    if (!orderId) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_order_id',
        message: 'Order ID is required'
      });
    }

    // Validate required email field
    if (!emailAddress || !emailAddress.includes('@')) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_validation',
        message: 'Valid email address is required'
      });
    }

    // Phones are always stored E.164 (platform convention) -- SMS consent
    // and Customer lookups match on it. Blank clears the phone; anything
    // else that won't normalize is rejected rather than stored raw.
    let normalizedPhone = null;
    if (phoneNumber && String(phoneNumber).trim() !== '') {
      normalizedPhone = normalizeToE164(String(phoneNumber));
      if (!normalizedPhone) {
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_validation',
          message: 'Phone number is not valid'
        });
      }
    }

    console.log('Updating order:', orderId, 'with data:', { firstName, lastName, phoneNumber: normalizedPhone, emailAddress });

    // Create database connection
    let userPool;
    try {
      userPool = await createDbConnection(req.user.dbName);
      
      // First, verify the order exists
      const orderCheck = await userPool.query(
        'SELECT "ID", "OrderID" FROM "Order" WHERE "ID" = $1 LIMIT 1',
        [orderId]
      );
      
      if (orderCheck.rows.length === 0) {
        await userPool.end();
        return res.status(404).json({
          success: false,
          returnStatus: 'failed_no_order',
          message: 'Order not found'
        });
      }

      console.log('Found order:', orderCheck.rows[0].OrderID);

      // Single SQL statement to update both tables atomically using CTE
      const updateResult = await userPool.query(
        `WITH order_update AS (
           UPDATE "Order" 
           SET "FirstName" = $1, 
               "LastName" = $2, 
               "PhoneNumber" = $3, 
               "EmailAddress" = $4, 
               "LastEditedDate" = $5
           WHERE "ID" = $6
           RETURNING "ID"
         ),
         qrcode_update AS (
           UPDATE "QRCodeProduct" 
           SET "FirstName" = $1, 
               "LastName" = $2, 
               "PhoneNumber" = $3, 
               "EmailAddress" = $4, 
               "LastEditedDate" = $5
           WHERE "ID" IN (
             SELECT pto."QRCodeProductID" 
             FROM "QRCodeProductToOrder" pto, order_update ou
             WHERE pto."OrderID" = ou."ID"
             LIMIT 10
           )
           RETURNING "ID"
         )
         SELECT 
           (SELECT COUNT(*) FROM order_update) as orders_updated,
           (SELECT COUNT(*) FROM qrcode_update) as qrcodes_updated`,
        [firstName, lastName, normalizedPhone, emailAddress, new Date(), orderId]
      );

      await userPool.end();

      const result = updateResult.rows[0];
      console.log('Update completed - Orders:', result.orders_updated, 'QR Codes:', result.qrcodes_updated);

      // Check if the order was actually updated
      if (result.orders_updated === 0) {
        return res.status(404).json({
          success: false,
          returnStatus: 'failed_no_order',
          message: 'Order not found or could not be updated'
        });
      }

      return res.json({
        success: true,
        returnStatus: 'successful_update',
        message: 'Order updated successfully',
        ordersUpdated: parseInt(result.orders_updated),
        qrCodesUpdated: parseInt(result.qrcodes_updated)
      });

    } catch (dbError) {
      console.error('Database error during order update:', dbError);
      
      if (userPool) await userPool.end();
      
      return res.status(500).json({
        success: false,
        returnStatus: 'failed_database_error',
        message: 'Database error occurred during update',
        error: dbError.message
      });
    }

  } catch (error) {
    console.error('Error updating order:', error);
    
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to update order',
      error: error.message
    });
  }
});

// List tickets for an order (used by the refund modal's ticket checklist)
app.get('/api/orders/:orderId/tickets', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  let userPool;
  try {
    const { orderId } = req.params;

    // Sub-users only see orders with a ticket inside their data filter.
    if (!(await orderPassesDataFilter(req, orderId))) {
      return filteredNotFound(res, 'Order not found');
    }


    if (!orderId) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_order_id',
        message: 'Order ID is required'
      });
    }

    userPool = await createDbConnection(req.user.dbName);

    const ticketsResult = await userPool.query(
      `SELECT qcp."ID", qcp."QRCode", qcp."ProductName", qcp."ProductSeatCode",
              qcp."ProductPrice", qcp."Status"
       FROM "QRCodeProduct" qcp
       JOIN "QRCodeProductToOrder" pto ON qcp."ID" = pto."QRCodeProductID"
       WHERE pto."OrderID" = $1
       ORDER BY qcp."ID" ASC`,
      [orderId]
    );

    await userPool.end();

    return res.json({
      success: true,
      returnStatus: 'successful_ticket_list',
      tickets: ticketsResult.rows
    });

  } catch (error) {
    console.error('Error fetching tickets for order:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to fetch tickets for order',
      error: error.message
    });
  }
});

// Refund order endpoint
app.post('/api/orders/:orderId/refund', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  try {
    const { orderId } = req.params;
    const { paymentId, refundedBy, refundReason, refundAmount, ticketIds } = req.body;

    // Sub-users only see orders with a ticket inside their data filter.
    if (!(await orderPassesDataFilter(req, orderId))) {
      return filteredNotFound(res, 'Order not found');
    }


    if (!orderId) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_order_id',
        message: 'Order ID is required'
      });
    }

    if (!paymentId) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_no_payment_id',
        message: 'Payment ID is required'
      });
    }

    if (!refundedBy) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_refunded_by',
        message: 'Refunded by user is required'
      });
    }

    if (!refundReason) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_missing_refund_reason',
        message: 'Refund reason is required'
      });
    }

    // Variable/partial refund amount (cents). Omitted means "full refund" —
    // resolved against the actual Square payment amount further down.
    let requestedAmount = null;
    if (refundAmount !== undefined && refundAmount !== null) {
      requestedAmount = Number(refundAmount);
      if (!Number.isInteger(requestedAmount) || requestedAmount <= 0) {
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_invalid_amount',
          message: 'Refund amount must be a positive integer number of cents'
        });
      }
    }

    if (ticketIds !== undefined && !Array.isArray(ticketIds)) {
      return res.status(400).json({
        success: false,
        returnStatus: 'failed_invalid_ticket_ids',
        message: 'ticketIds must be an array'
      });
    }

    console.log('Processing refund for order:', orderId, 'payment ID:', paymentId);
    console.log('Refunded by:', refundedBy, 'Reason:', refundReason);
    console.log('=== REFUND ENDPOINT START ===');

    // Get Square access token
    const accessToken = globalConfig.SQUARE_ACCESS_TOKEN;
    if (!accessToken) {
      return res.status(500).json({
        success: false,
        returnStatus: 'failed_square_not_configured',
        message: 'Square API not configured'
      });
    }

    let userPool;
    try {
      userPool = await createDbConnection(req.user.dbName);
      
      // Verify order exists and get order details
      const orderCheck = await userPool.query(
        'SELECT "ID", "OrderID", "OrderMetaData" FROM "Order" WHERE "ID" = $1 LIMIT 1',
        [orderId]
      );
      
      if (orderCheck.rows.length === 0) {
        await userPool.end();
        return res.status(404).json({
          success: false,
          returnStatus: 'failed_no_order',
          message: 'Order not found'
        });
      }

      const order = orderCheck.rows[0];
      console.log('Found order:', order.OrderID);

      // Check if already refunded by checking tickets
      console.log('Checking if order already refunded...');
      const ticketStatusCheck = await userPool.query(
        `SELECT COUNT(*) as refunded_count
         FROM "QRCodeProduct" qcp
         JOIN "QRCodeProductToOrder" pto ON qcp."ID" = pto."QRCodeProductID"
         WHERE pto."OrderID" = $1 AND qcp."Status" = 'refunded'`,
        [orderId]
      );

      console.log('Ticket status check result:', ticketStatusCheck.rows[0]);

      if (parseInt(ticketStatusCheck.rows[0].refunded_count) > 0) {
        console.log('Order already refunded, returning error');
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_already_refunded',
          message: 'This order has already been refunded'
        });
      }

      console.log('Order not already refunded, proceeding with refund...');

      // Resolve which tickets this refund should invalidate. Selection is
      // validated against this order's own tickets so a caller can't sneak
      // in IDs belonging to another order.
      const orderTicketsResult = await userPool.query(
        `SELECT qcp."ID", qcp."Status"
         FROM "QRCodeProduct" qcp
         JOIN "QRCodeProductToOrder" pto ON qcp."ID" = pto."QRCodeProductID"
         WHERE pto."OrderID" = $1`,
        [orderId]
      );

      const validTicketIdsOnOrder = new Set(
        orderTicketsResult.rows
          .filter(r => r.Status === 'valid')
          .map(r => r.ID)
      );

      let ticketIdsToRefund;
      if (Array.isArray(ticketIds)) {
        const requestedIds = ticketIds.map(id => Number(id));
        const invalidRequested = requestedIds.filter(id => !validTicketIdsOnOrder.has(id));
        if (invalidRequested.length > 0) {
          await userPool.end();
          return res.status(400).json({
            success: false,
            returnStatus: 'failed_invalid_ticket_ids',
            message: 'One or more selected tickets are not valid tickets on this order',
            invalidTicketIds: invalidRequested
          });
        }
        ticketIdsToRefund = requestedIds;
      } else {
        // No selection provided — default to invalidating every valid ticket on the order
        ticketIdsToRefund = Array.from(validTicketIdsOnOrder);
      }

      console.log('Tickets to invalidate:', ticketIdsToRefund);

      // Call Square Refund API
      const idempotencyKey = `${order.OrderID}-${crypto.randomUUID()}`;
      console.log('Created idempotency key:', idempotencyKey);

      const orderMeta = order.OrderMetaData || {};
      const orderData = orderMeta.order || {};
      const totalMoney = orderData.total_money || {};
      const currency = totalMoney.currency || 'USD';

      console.log('Requested refund amount (cents):', requestedAmount, 'currency:', currency);

      console.log('Fetching original payment from Square to validate refund amount...');
      
      // Fetch the actual payment from Square to verify amount and check for existing refunds
      const paymentResponse = await squareApi.squareFetch(accessToken, `/v2/payments/${paymentId}`, {
        method: 'GET'
      });
      
      if (!paymentResponse.ok) {
        const paymentError = await paymentResponse.json();
        console.error('Square payment lookup failed:', paymentError);
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_payment_lookup',
          message: 'Could not verify original payment with Square',
          squareErrors: paymentError.errors
        });
      }
      
      const paymentData = await paymentResponse.json();
      console.log('Square payment retrieved:', {
        paymentId: paymentData.payment.id,
        status: paymentData.payment.status,
        amount: paymentData.payment.amount_money.amount,
        refundIds: paymentData.payment.refund_ids
      });
      
      if (!paymentData.payment) {
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_payment_not_found',
          message: 'Payment not found in Square'
        });
      }
      
      const originalAmount = paymentData.payment.amount_money.amount;
      const paymentStatus = paymentData.payment.status;
      const existingRefundIds = paymentData.payment.refund_ids || [];
      
      // Check if payment is in refundable state
      if (paymentStatus !== 'COMPLETED' && paymentStatus !== 'APPROVED') {
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_payment_not_refundable',
          message: `Payment status is ${paymentStatus}, cannot refund. Only COMPLETED or APPROVED payments can be refunded.`
        });
      }
      
      // Check for existing partial refunds
      if (existingRefundIds.length > 0) {
        console.log(`WARNING: Payment has ${existingRefundIds.length} existing refund(s):`, existingRefundIds);
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_already_has_refunds',
          message: `This payment has already been refunded (${existingRefundIds.length} refund(s) exist). Cannot process duplicate refund.`,
          existingRefundIds: existingRefundIds
        });
      }
      
      // Default to a full refund of the original payment when no amount was requested
      const amount = requestedAmount !== null ? requestedAmount : originalAmount;

      // CRITICAL: Validate refund amount doesn't exceed the actual amount charged.
      // originalAmount comes straight from Square's payment record, so this is
      // the authoritative cap — the client-supplied amount can never exceed it.
      if (amount > originalAmount) {
        console.error(`Refund amount validation FAILED: Attempting to refund ${amount} but original payment was only ${originalAmount}`);
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_amount_exceeds_payment',
          message: `Refund amount ($${(amount/100).toFixed(2)}) exceeds original payment ($${(originalAmount/100).toFixed(2)})`
        });
      }

      const isPartialRefund = amount < originalAmount;

      console.log('Amount validation passed. Proceeding with refund.', { amount, originalAmount, isPartialRefund });
      
      const refundPayload = {
        idempotency_key: idempotencyKey,
        payment_id: paymentId,
        amount_money: {
          amount: amount,
          currency: currency
        },
        reason: 'Customer requested refund'
      };

      console.log('Calling Square Refund API with payload:', refundPayload);

      const squareResponse = await squareApi.squareFetch(accessToken, '/v2/refunds', {
        method: 'POST',
        body: JSON.stringify(refundPayload)
      });

      const squareData = await squareResponse.json();
      
      if (!squareResponse.ok || squareData.errors) {
        console.error('Square API refund error:', squareData);
        await userPool.end();
        return res.status(400).json({
          success: false,
          returnStatus: 'failed_square_api',
          message: squareData.errors ? squareData.errors[0].detail : 'Square refund failed',
          squareErrors: squareData.errors
        });
      }

      console.log('Square refund successful:', squareData.refund);

      // Invalidate only the tickets selected for this refund (defaults to all
      // valid tickets on the order, resolved above)
      const refundTime = new Date();
      const updateTicketsResult = await userPool.query(
        `UPDATE "QRCodeProduct"
         SET "Status" = 'refunded',
             "ExpirationDate" = $1,
             "LastEditedDate" = $1
         WHERE "ID" = ANY($2::int[])
         RETURNING "ID", "QRCode"`,
        [refundTime, ticketIdsToRefund]
      );

      const ticketsInvalidated = updateTicketsResult.rows.length;
      console.log('Tickets invalidated:', ticketsInvalidated, 'QR codes:', updateTicketsResult.rows.map(r => r.QRCode));

      // Update OrderMetaData with refund information
      // Parse if string, otherwise use object, then create mutable copy
      let orderMetaData;
      if (typeof order.OrderMetaData === 'string') {
        orderMetaData = JSON.parse(order.OrderMetaData);
      } else {
        // Create a mutable copy of the object
        orderMetaData = JSON.parse(JSON.stringify(order.OrderMetaData || {}));
      }
      
      orderMetaData.refund = {
        refundedAt: refundTime.toISOString(),
        refundedBy: refundedBy,
        refundedByAccount: actorFromToken(req), // verified identity; refundedBy is UI-supplied
        refundReason: refundReason,
        refundId: squareData.refund.id,
        refundStatus: squareData.refund.status,
        amount: amount,
        orderTotal: originalAmount,
        currency: currency,
        partial: isPartialRefund,
        ticketsInvalidated: ticketsInvalidated,
        refundedTickets: updateTicketsResult.rows.map(r => r.QRCode)
      };

      // Update Order table with refund metadata and status
      await userPool.query(
        `UPDATE "Order" 
         SET "OrderMetaData" = $1,
             "LastEditedDate" = $2,
             "Status" = 'Refunded'
         WHERE "ID" = $3`,
        [JSON.stringify(orderMetaData), refundTime, orderId]
      );

      console.log('OrderMetaData updated with refund information and Status set to Refunded');

      // ---- NATIVE EVENTS: showings follow ticket changes ----
      const showtimes = await syncShowingsAfterTicketChange(userPool, { ticketIds: updateTicketsResult.rows.map(r => r.ID) });

      await userPool.end();

      const successResponse = {
        success: true,
        returnStatus: 'successful_refund',
        message: 'Order refunded successfully',
        refundId: squareData.refund.id,
        refundStatus: squareData.refund.status,
        amount: amount,
        orderTotal: originalAmount,
        partial: isPartialRefund,
        ticketsInvalidated: ticketsInvalidated,
        refundedTickets: updateTicketsResult.rows.map(r => r.QRCode),
        showtimes
      };

      console.log('Sending success response:', JSON.stringify(successResponse));
      console.log('=== REFUND ENDPOINT SUCCESS - RETURNING 200 ===');

      return res.status(200).json(successResponse);

    } catch (dbError) {
      console.error('Database error during refund:', dbError);
      
      if (userPool) await userPool.end();
      
      return res.status(500).json({
        success: false,
        returnStatus: 'failed_database_error',
        message: 'Database error occurred during refund',
        error: dbError.message
      });
    }

  } catch (error) {
    console.error('Error processing refund:', error);
    
    return res.status(500).json({
      success: false,
      returnStatus: 'failed_server_error',
      message: 'Failed to process refund',
      error: error.message
    });
  }
});

// Cancel Order endpoint
app.post('/api/orders/:orderId/cancel', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  const { orderId } = req.params;
  const { cancelledBy, cancelReason } = req.body;
  
  try {
    // Sub-users only see orders with a ticket inside their data filter.
    if (!(await orderPassesDataFilter(req, orderId))) {
      return filteredNotFound(res, 'Order not found');
    }

    // Validate required fields
    if (!cancelledBy) {
      return res.status(400).json({
        success: false,
        message: 'cancelledBy is required'
      });
    }
    
    if (!cancelReason) {
      return res.status(400).json({
        success: false,
        message: 'cancelReason is required'
      });
    }
    
    console.log(`Processing cancel for order ID: ${orderId}`);
    console.log('Cancelled by:', cancelledBy, 'Reason:', cancelReason);
    
    let userPool;
    try {
      userPool = await createDbConnection(req.user.dbName);
      
      // Check if order exists and is Valid — also fetch OrderMetaData for audit trail
      const orderCheck = await userPool.query(
        'SELECT "ID", "OrderID", "Status", "OrderMetaData" FROM "Order" WHERE "ID" = $1 LIMIT 1',
        [orderId]
      );
      
      if (orderCheck.rows.length === 0) {
        await userPool.end();
        return res.status(404).json({
          success: false,
          message: 'Order not found'
        });
      }
      
      const order = orderCheck.rows[0];
      
      if (order.Status !== 'Valid') {
        await userPool.end();
        return res.status(400).json({
          success: false,
          message: `Cannot cancel order with status: ${order.Status}`
        });
      }
      
      // Build updated OrderMetaData with cancel audit info
      const cancelTime = new Date();
      let orderMetaData;
      if (typeof order.OrderMetaData === 'string') {
        orderMetaData = JSON.parse(order.OrderMetaData);
      } else {
        orderMetaData = JSON.parse(JSON.stringify(order.OrderMetaData || {}));
      }
      
      orderMetaData.cancel = {
        cancelledAt: cancelTime.toISOString(),
        cancelledBy: cancelledBy,
        cancelledByAccount: actorFromToken(req), // verified identity; cancelledBy is UI-supplied
        cancelReason: cancelReason
      };
      
      // Update order status to Cancelled and save audit trail
      await userPool.query(
        `UPDATE "Order" 
         SET "Status" = 'Cancelled',
             "OrderMetaData" = $1,
             "LastEditedDate" = $2
         WHERE "ID" = $3`,
        [JSON.stringify(orderMetaData), cancelTime, orderId]
      );
      
      // Invalidate associated tickets
      await userPool.query(
        `UPDATE "QRCodeProduct" 
         SET "Status" = 'cancelled',
             "ExpirationDate" = NOW()
         WHERE "ID" IN (
           SELECT "QRCodeProductID" 
           FROM "QRCodeProductToOrder" 
           WHERE "OrderID" = $1
         )`,
        [orderId]
      );

      // ---- NATIVE EVENTS: showings follow ticket changes ----
      const showtimes = await syncShowingsAfterTicketChange(userPool, { orderId });
      
      await userPool.end();
      
      return res.status(200).json({
        success: true,
        showtimes,
        message: 'Order cancelled successfully',
        orderId: order.OrderID
      });
      
    } catch (dbError) {
      console.error('Database error during cancel:', dbError);
      if (userPool) await userPool.end();
      
      return res.status(500).json({
        success: false,
        message: 'Database error occurred during cancel',
        error: dbError.message
      });
    }
    
  } catch (error) {
    console.error('Error cancelling order:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to cancel order',
      error: error.message
    });
  }
});

// Delete Order endpoint
app.post('/api/orders/:orderId/delete', requireAuth, requirePermission(...PERMS_ORDERS), async (req, res) => {
  const { orderId } = req.params;
  const { deletedBy, deleteReason } = req.body;
  
  try {
    // Sub-users only see orders with a ticket inside their data filter.
    if (!(await orderPassesDataFilter(req, orderId))) {
      return filteredNotFound(res, 'Order not found');
    }

    // Validate required fields
    if (!deletedBy) {
      return res.status(400).json({
        success: false,
        message: 'deletedBy is required'
      });
    }
    
    if (!deleteReason) {
      return res.status(400).json({
        success: false,
        message: 'deleteReason is required'
      });
    }
    
    console.log(`Processing delete for order ID: ${orderId}`);
    console.log('Deleted by:', deletedBy, 'Reason:', deleteReason);
    
    let userPool;
    try {
      userPool = await createDbConnection(req.user.dbName);
      
      // Check if order exists and is Valid — also fetch OrderMetaData for audit trail
      const orderCheck = await userPool.query(
        'SELECT "ID", "OrderID", "Status", "OrderMetaData" FROM "Order" WHERE "ID" = $1 LIMIT 1',
        [orderId]
      );
      
      if (orderCheck.rows.length === 0) {
        await userPool.end();
        return res.status(404).json({
          success: false,
          message: 'Order not found'
        });
      }
      
      const order = orderCheck.rows[0];
      
      if (order.Status !== 'Valid') {
        await userPool.end();
        return res.status(400).json({
          success: false,
          message: `Cannot delete order with status: ${order.Status}`
        });
      }
      
      // Build updated OrderMetaData with delete audit info
      const deleteTime = new Date();
      let orderMetaData;
      if (typeof order.OrderMetaData === 'string') {
        orderMetaData = JSON.parse(order.OrderMetaData);
      } else {
        orderMetaData = JSON.parse(JSON.stringify(order.OrderMetaData || {}));
      }
      
      orderMetaData.delete = {
        deletedAt: deleteTime.toISOString(),
        deletedBy: deletedBy,
        deletedByAccount: actorFromToken(req), // verified identity; deletedBy is UI-supplied
        deleteReason: deleteReason
      };
      
      // Update order status to Deleted and save audit trail
      await userPool.query(
        `UPDATE "Order" 
         SET "Status" = 'Deleted',
             "OrderMetaData" = $1,
             "LastEditedDate" = $2
         WHERE "ID" = $3`,
        [JSON.stringify(orderMetaData), deleteTime, orderId]
      );
      
      // Invalidate associated tickets
      await userPool.query(
        `UPDATE "QRCodeProduct" 
         SET "Status" = 'deleted',
             "ExpirationDate" = NOW()
         WHERE "ID" IN (
           SELECT "QRCodeProductID" 
           FROM "QRCodeProductToOrder" 
           WHERE "OrderID" = $1
         )`,
        [orderId]
      );

      // ---- NATIVE EVENTS: showings follow ticket changes ----
      const showtimes = await syncShowingsAfterTicketChange(userPool, { orderId });
      
      await userPool.end();
      
      return res.status(200).json({
        success: true,
        showtimes,
        message: 'Order deleted successfully',
        orderId: order.OrderID
      });
      
    } catch (dbError) {
      console.error('Database error during delete:', dbError);
      if (userPool) await userPool.end();
      
      return res.status(500).json({
        success: false,
        message: 'Database error occurred during delete',
        error: dbError.message
      });
    }
    
  } catch (error) {
    console.error('Error deleting order:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete order',
      error: error.message
    });
  }
});


// ---- SQUARE CATEGORY FIND-OR-CREATE ----
// Add Movie / Add Event file items under the "Cinema" / "Events" reporting
// category. A brand-new venue (hosted signup) has neither, so create the
// category the first time it's needed instead of failing. Walks every page
// of the category list (the list endpoint is paginated) and matches the
// name exactly, same as before.
async function findOrCreateSquareCategory(accessToken, name) {
  let cursor;
  do {
    const url = '/v2/catalog/list?types=CATEGORY' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const response = await squareApi.squareFetch(accessToken, url, { method: 'GET' });
    const data = await response.json();
    for (const cat of data.objects || []) {
      if (cat.category_data?.name === name) {
        console.log(`Found ${name} category: ${cat.id}`);
        return cat.id;
      }
    }
    cursor = data.cursor;
  } while (cursor);

  const createResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/object', {
    method: 'POST',
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      object: { type: 'CATEGORY', id: '#new_category', category_data: { name } }
    })
  });
  if (!createResponse.ok) {
    console.error(`Failed to create ${name} category: ${await createResponse.text()}`);
    return null;
  }
  const created = await createResponse.json();
  console.log(`Created ${name} category: ${created.catalog_object?.id}`);
  return created.catalog_object?.id || null;
}
// ---- END SQUARE CATEGORY FIND-OR-CREATE ----

// ---- SQUARE TICKET ITEM SETUP ----
// What Add Movie / Add Event put on a Square item, per venue:
// - The four catalog custom attributes getSquareOrders and the reports read
//   (UseQRCode is the switch: an item without it never makes tickets). A new
//   venue's Square account has none of them, so missing ones are created the
//   first time they're needed, with Movie/Live and this venue's distributors
//   as the choices. An existing definition is never changed; a missing choice
//   on one comes back as a warning so staff can set it by hand. Names follow
//   the venue's USE_QR_CODE / EVENT_TYPE / DISTRIBUTOR_NAME, like
//   getSquareOrders.
// - The ticket types (variations) and prices: MOVIE_TICKET_TYPES /
//   EVENT_TICKET_TYPES (Client Settings, JSON [{"name","price"}]), else the
//   defaults below.
// - The Distributor choice: MOVIE_DISTRIBUTOR / EVENT_DISTRIBUTOR, else the
//   venue's name.
// Items no longer send `channels`: Square documents it as read-only, and the
// IDs that were here belonged to one venue's account.
const DEFAULT_TICKET_TYPES = {
  movie: [{ name: 'Child', price: '10.00' }, { name: 'Adult', price: '12.50' }, { name: 'Senior', price: '11.00' }],
  event: [{ name: 'Regular', price: '0.00' }]
};
const TICKET_EVENT_TYPE_CHOICES = { movie: 'Movie', event: 'Live' };
const TICKET_PRICE_PATTERN = /^\d{1,5}(\.\d{1,2})?$/;

// A list of {name, price} (price in dollars, as text), or null if the value
// isn't a usable list.
function parseTicketTypes(value) {
  let list = value;
  if (typeof list === 'string') {
    if (!list.trim()) return null;
    try { list = JSON.parse(list); } catch { return null; }
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > 20) return null;
  const seen = new Set();
  const types = [];
  for (const entry of list) {
    const name = String(entry?.name ?? '').trim();
    const price = String(entry?.price ?? '').trim();
    if (!name || name.length > 255 || seen.has(name.toLowerCase()) || !TICKET_PRICE_PATTERN.test(price)) return null;
    seen.add(name.toLowerCase());
    types.push({ name, price });
  }
  return types;
}

function ticketItemSettings(config, kind) {
  const venueName = String(config.WEB_HEADER_COMPANY || '').trim() || 'IndieTix';
  const movieDistributor = String(config.MOVIE_DISTRIBUTOR || '').trim() || venueName;
  const eventDistributor = String(config.EVENT_DISTRIBUTOR || '').trim() || venueName;
  return {
    names: {
      useQRCode: config.USE_QR_CODE || 'UseQRCode',
      onlineDisplayName: 'Online Display Name',
      eventType: config.EVENT_TYPE || 'EventType',
      distributor: config.DISTRIBUTOR_NAME || 'Distributor'
    },
    eventTypeChoice: TICKET_EVENT_TYPE_CHOICES[kind],
    distributorChoice: kind === 'movie' ? movieDistributor : eventDistributor,
    distributorChoices: [...new Set([movieDistributor, eventDistributor])],
    ticketTypes: parseTicketTypes(config[kind === 'movie' ? 'MOVIE_TICKET_TYPES' : 'EVENT_TICKET_TYPES']) || DEFAULT_TICKET_TYPES[kind]
  };
}

function ticketVariations(itemId, ticketTypes, locationId) {
  return ticketTypes.map((ticketType, index) => ({
    type: 'ITEM_VARIATION',
    id: `#ticket_variation_${index}`,
    item_variation_data: {
      item_id: itemId,
      name: ticketType.name,
      pricing_type: 'FIXED_PRICING',
      price_money: { amount: Math.round(Number(ticketType.price) * 100), currency: 'USD' },
      track_inventory: true,
      inventory_alert_type: 'LOW_QUANTITY',
      location_overrides: [{ location_id: locationId, track_inventory: true, inventory_alert_type: 'LOW_QUANTITY' }]
    }
  }));
}

// Returns { useQRCodeKey, onlineDisplayNameKey, eventTypeKey,
// eventTypeSelectionUid, distributorKey, distributorSelectionUid, warnings },
// or { error } when UseQRCode itself can't be found or created (an item
// without it would sell but never make tickets, so don't create one).
async function ensureTicketAttributes(accessToken, settings) {
  const definitions = [];
  let cursor;
  do {
    const url = '/v2/catalog/list?types=CUSTOM_ATTRIBUTE_DEFINITION' + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
    const response = await squareApi.squareFetch(accessToken, url, { method: 'GET' });
    if (!response.ok) {
      console.error(`Failed to list Square custom attributes: ${response.status}`);
      return { error: 'Could not read the custom attributes from Square' };
    }
    const data = await response.json();
    definitions.push(...(data.objects || []));
    cursor = data.cursor;
  } while (cursor);

  const specs = [
    { role: 'useQRCode', type: 'BOOLEAN', key: 'indietix_use_qr_code' },
    { role: 'onlineDisplayName', type: 'STRING', key: 'indietix_online_display_name' },
    { role: 'eventType', type: 'SELECTION', key: 'indietix_event_type', choices: Object.values(TICKET_EVENT_TYPE_CHOICES), wanted: settings.eventTypeChoice },
    { role: 'distributor', type: 'SELECTION', key: 'indietix_distributor', choices: settings.distributorChoices, wanted: settings.distributorChoice }
  ];
  const result = { warnings: [] };
  for (const spec of specs) {
    const name = settings.names[spec.role];
    let definition = definitions.find(d => d.custom_attribute_definition_data?.name === name);
    if (!definition) {
      definition = await createTicketAttribute(accessToken, name, spec);
      if (!definition) {
        if (spec.role === 'useQRCode') return { error: `Could not create the ${name} custom attribute in Square` };
        result.warnings.push(`The ${name} custom attribute couldn't be created in Square, so it isn't set on this item.`);
        continue;
      }
    }
    const data = definition.custom_attribute_definition_data;
    result[`${spec.role}Key`] = data.key;
    if (spec.choices) {
      const selection = (data.selection_config?.allowed_selections || []).find(s => s.name === spec.wanted);
      if (selection) {
        result[`${spec.role}SelectionUid`] = selection.uid;
      } else {
        result.warnings.push(`"${spec.wanted}" isn't a choice on the ${name} attribute in Square, so it isn't set on this item. Add the choice in Square and set it on the item.`);
      }
    }
  }
  return result;
}

async function createTicketAttribute(accessToken, name, spec) {
  const definitionData = {
    name,
    type: spec.type,
    key: spec.key,
    allowed_object_types: ['ITEM', 'ITEM_VARIATION'],
    seller_visibility: 'SELLER_VISIBILITY_READ_WRITE_VALUES',
    app_visibility: 'APP_VISIBILITY_READ_WRITE_VALUES'
  };
  if (spec.type === 'SELECTION') {
    definitionData.selection_config = {
      max_allowed_selections: 1,
      allowed_selections: spec.choices.map((choice, index) => ({ uid: `#choice_${index}`, name: choice }))
    };
  }
  const response = await squareApi.squareFetch(accessToken, '/v2/catalog/object', {
    method: 'POST',
    body: JSON.stringify({
      idempotency_key: crypto.randomUUID(),
      object: { type: 'CUSTOM_ATTRIBUTE_DEFINITION', id: `#${spec.key}`, custom_attribute_definition_data: definitionData }
    })
  });
  if (!response.ok) {
    console.error(`Failed to create the ${name} custom attribute: ${await response.text()}`);
    return null;
  }
  const created = await response.json();
  console.log(`Created the ${name} custom attribute: ${created.catalog_object?.id}`);
  return created.catalog_object?.custom_attribute_definition_data ? created.catalog_object : null;
}
// ---- END SQUARE TICKET ITEM SETUP ----

// ---- CREATE TICKET ITEM (Movie Info Lookup / Event Info Entry) ----
// One handler for both pages (they were two ~500-line copies until
// 2026-11-22; the movie one was taken as the reference). What differs by kind
// is in TICKET_ITEM_KINDS; everything else is the same for movies and events.
//
// POST /api/square/create-movie-item  { movieData, createCalendarEvents, userTimezone }
// POST /api/square/create-event-item  { eventData, createCalendarEvents, userTimezone }
//   data: { title, description, posterUrl?, imdbID? (movies), runtime? (movies),
//           showtimes: ["Sun 01-18-2026 7:00 PM (Spacement)", ...],
//           showtimeSeats?: [{ capacity, heldSeats }, ...] }
const TICKET_ITEM_KINDS = {
  movie: { bodyKey: 'movieData', category: 'Cinema', calendarConfigKey: 'CINEMA_CALENDAR_ID', kitchenNames: false },
  // Events' showtimes carry Square's "Kitchen Name" (the time), as Add Event always set.
  event: { bodyKey: 'eventData', category: 'Events', calendarConfigKey: 'EVENT_CALENDAR_ID', kitchenNames: true }
};

async function createTicketItem(req, res, kind) {
  const spec = TICKET_ITEM_KINDS[kind];
  let clientPool;
  // NATIVE EVENTS: IndieTix's own copy, saved as a draft before Square is touched
  let nativePool = null;
  let nativeDraft = null;
  let nativePublished = false;
  // A draft whose Square item was never made is removed BEFORE the response
  // goes out (every early `return res...json()` below passes through here),
  // so nobody sees a half-made event.
  let nativeCleanup = null;
  const sendJson = res.json.bind(res);
  res.json = (body) => {
    if (nativeDraft && !nativePublished && !nativeCleanup) {
      nativeCleanup = discardDraftEvent(nativePool, nativeDraft);
      nativeCleanup.finally(() => sendJson(body));
      return res;
    }
    return sendJson(body);
  };
  
  try {
    let data = req.body[spec.bodyKey];
    if (!data || typeof data !== 'object') return res.status(400).json({ error: `${spec.bodyKey} is required` });
    // Events never get a "Genre:" line in their Square or calendar text
    // (user, 2026-12-09); movies keep OMDb's genre.
    if (kind === 'event') { const { genre, ...rest } = data; data = rest; }
    // EDITABLE ITEM TEXT: the page's final description box, checked before anything is made.
    const itemTextProblem = itemDescriptionProblem(data.itemDescription);
    if (itemTextProblem) return res.status(400).json({ error: itemTextProblem });
    // Square idempotency keys / temporary ids: the IMDb id for a movie, else the title.
    const idempotencyBase = data.imdbID || String(data.title || kind).replace(/[^A-Za-z0-9]+/g, '-').slice(0, 60);
    
    console.log(`Creating Square item for ${kind}: ${data.title}`);
    console.log(`Showtimes: ${data.showtimes?.length || 0}`);
    
    // Get client configuration
    clientPool = await createClientDbConnection(req.user.dbName);
    await getClientConfiguration(clientPool, req.user.dbName);
    await clientPool.end();
    
    const accessToken = globalConfig.SQUARE_ACCESS_TOKEN;
    const locationId = globalConfig.SQUARE_LOCATION_ID;
    
    if (!accessToken) {
      return res.status(500).json({ error: 'Square API not configured' });
    }
    
    if (!locationId) {
      return res.status(500).json({ error: 'Square Location ID not configured' });
    }
    
    // Validate showtimes
    if (!data.showtimes || data.showtimes.length === 0) {
      return res.status(400).json({ 
        error: 'At least one showtime is required',
        details: 'Please add showtimes before creating the item'
      });
    }

    // ---- NATIVE EVENTS: every showtime must be readable ----
    const parsedShowings = data.showtimes.map(parseShowtimeLabel);
    const unreadableShowtimes = data.showtimes.filter((label, i) => !parsedShowings[i]);
    if (unreadableShowtimes.length > 0) {
      return res.status(400).json({
        error: 'A showtime could not be read',
        details: `Expected the form "Sun 01-18-2026 7:00 PM (Main Theater)": ${unreadableShowtimes.join('; ')}`
      });
    }
    // Seats typed per showtime on the shared showtime form (optional).
    let showtimeSeats;
    try {
      showtimeSeats = readShowtimeSeats(data.showtimeSeats, data.showtimes);
    } catch (error) {
      if (error instanceof ShowtimeError) return res.status(400).json({ error: 'Seats not understood', details: error.message });
      throw error;
    }
    
    // 1. Check if item already exists
    const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
      method: 'POST',
      body: JSON.stringify({
        object_types: ['ITEM'],
        query: {
          exact_query: {
            attribute_name: 'name',
            attribute_value: data.title
          }
        }
      })
    });
    
    const searchData = await searchResponse.json();
    
    if (searchData.objects && searchData.objects.length > 0) {
      return res.status(409).json({ 
        error: 'An item with this name already exists in Square.'
      });
    }
    
    // 2. Find (or create) the kind's category (Cinema / Events)
    const categoryId = await findOrCreateSquareCategory(accessToken, spec.category);
    if (!categoryId) {
      return res.status(500).json({ error: `Could not find or create the ${spec.category} category in Square` });
    }
   
    // 3. Find (or create) the ticket custom attributes -- see SQUARE TICKET ITEM SETUP
    const ticketSettings = ticketItemSettings(globalConfig, kind);
    const ticketAttributes = await ensureTicketAttributes(accessToken, ticketSettings);
    if (ticketAttributes.error) {
      return res.status(500).json({ error: ticketAttributes.error });
    }
    const { useQRCodeKey, onlineDisplayNameKey, eventTypeKey, distributorKey, distributorSelectionUid } = ticketAttributes;
    const eventTypeSelectionUid = ticketAttributes.eventTypeSelectionUid;
    const ticketWarnings = ticketAttributes.warnings.length ? ' ' + ticketAttributes.warnings.join(' ') : '';
    
    // ---- NATIVE EVENTS: save the draft (IndieTix first, then Square) ----
    nativePool = await createClientDbConnection(req.user.dbName);
    nativeDraft = await createDraftEvent(nativePool, {
      kind,
      title: data.title,
      // What the tickets will record: left off when Square has no such choice.
      eventType: eventTypeSelectionUid ? ticketSettings.eventTypeChoice : null,
      distributor: distributorSelectionUid ? ticketSettings.distributorChoice : null,
      imdbID: data.imdbID,
      // The text the Square item gets (with a movie's rating, genre, cast), so
      // the nightly drift check compares like with like.
      description: itemDescriptionFor(data),
      posterUrl: data.posterUrl,
      createdBy: req.user.username,
      ticketTypes: ticketSettings.ticketTypes,
      showings: parsedShowings,
      seats: showtimeSeats,
      roomCapacities: globalConfig.ROOM_CAPACITY
    });
    // ---- END NATIVE EVENTS draft ----

    // 4. Create modifier list with all showtimes
    // Each showtime becomes a modifier option in the list
    const modifiers = data.showtimes.map((showtime, index) => {
      const modifier = {
        type: 'MODIFIER',
        id: `#showtime_${index}`,
        modifier_data: {
          name: showtime, // "Sun 01-18-2026 7:00 PM (Spacement)"
          price_money: { amount: 0, currency: 'USD' },
          ordinal: index + 1
        }
      };
      if (spec.kitchenNames) {
        // Square's "Kitchen Name": the time alone (same as the Showtimes page's abbreviationFor)
        const timeMatch = showtime.match(/(\d{1,2}:\d{2}\s+(?:AM|PM))/);
        modifier.modifier_data.abbreviation = timeMatch ? timeMatch[1] : `T${index + 1}`;
      }
      return modifier;
    });
    
    const modifierListObject = {
      type: 'MODIFIER_LIST',
      id: `#${kind}_times_modifier`,
      modifier_list_data: {
        internal_name: `Show Time (${data.title})`,
        name: globalConfig.MODIFIER_NAME_FILTER || 'Show Time', // Display name
        ordinal: 0,
        selection_type: 'SINGLE',
        modifiers: modifiers
      },
      present_at_location_ids: [locationId]
    };
    
    const createModifierResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/object', {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: `${idempotencyBase}-modifier-${Date.now()}`,
        object: modifierListObject
      })
    });
    
    if (!createModifierResponse.ok) {
      const errorText = await createModifierResponse.text();
      return res.status(500).json({ error: 'Failed to create modifier list', details: errorText });
    }
    
    const modifierData = await createModifierResponse.json();
    const modifierListId = modifierData.catalog_object.id;
    
    console.log(`Created modifier list with ${modifiers.length} showtimes: ${modifierListId}`);
    
    // 5. Upload image (optional, don't fail if it doesn't work)
    let imageId = null;
    const tempImageId = `#image_${idempotencyBase}_${Date.now()}`;
    if (data.posterUrl || data.imdbID) {
      try {
        const posterUrl = data.posterUrl || omdbPosterUrl(data.imdbID);
        if (!posterUrl) throw new Error('No poster URL: set OMDB_API_KEY in Client Settings');

        // Normalize to a real square JPEG regardless of the source's actual
        // format (webp, png, ...) -- see normalizePosterImage().
        let posterBuffer = null;
        let posterFetchOk = true;
        try {
          const normalized = await normalizePosterImage(
            posterUrl.startsWith('data:image/') ? { dataUrl: posterUrl } : { url: posterUrl },
            { square: true }
          );
          posterBuffer = normalized.buffer;
        } catch (normalizeError) {
          console.log(`Poster fetch/normalize failed, skipping image upload: ${normalizeError.message}`);
          posterFetchOk = false;
        }

        if (posterFetchOk && posterBuffer) {
          // Create safer filename
          const safeFilename = data.title
            .replace(/[^a-z0-9]/gi, '_')
            .replace(/_+/g, '_')
            .toLowerCase()
            .substring(0, 100);

          console.log(`Safe filename: ${safeFilename}_poster.jpg`);

          const requestMetadata = {
            idempotency_key: `${idempotencyBase}-image-${Date.now()}`,
            image: {
              id: tempImageId,
              type: 'IMAGE',
              image_data: {
                caption: data.title
              }
            }
          };
          
          console.log('Uploading image to Square...');
          console.log('Request metadata:', JSON.stringify(requestMetadata, null, 2));

          // Multipart upload via the shared square-api-lib (was a
          // form-data .submit() copy here and in create-event-item).
          const imageResponse = await squareApi.uploadCatalogImage(accessToken, {
            imageBuffer: posterBuffer,
            filename: `${safeFilename}_poster.jpg`,
            contentType: 'image/jpeg',
            request: requestMetadata
          });
          
          const imageResponseText = await imageResponse.text();
          console.log('Image upload response status:', imageResponse.status);
          
          if (imageResponse.ok) {
            const imageData = JSON.parse(imageResponseText);
            imageId = imageData.image?.id;
            console.log(`✅ Image uploaded successfully: ${imageId}`);
          } else {
            console.error('❌ Image upload failed:', imageResponseText);
          }
        }
      } catch (err) {
        console.error('❌ Image upload exception:', err.message);
      }
    }
    
    // 6. Create the item with modifier list
    const itemObject = {
      type: 'ITEM',
      id: `#${kind}_item`,
      item_data: {        
        name: data.title,
        description: itemDescriptionFor(data),
        product_type: 'REGULAR',
        skip_modifier_screen: false,
        available_online: true,
        available_for_pickup: false,
        available_electronically: false,
        reporting_category: { id: categoryId },
        is_taxable: false,
        //tax_ids: [],
        modifier_list_info: [{
          modifier_list_id: modifierListId,
          min_selected_modifiers: 1,
          max_selected_modifiers: 1,
          enabled: true
        }],
        variations: ticketVariations(`#${kind}_item`, ticketSettings.ticketTypes, locationId)
      },
      present_at_location_ids: [locationId]
    };
    
    if (imageId) {
      itemObject.item_data.image_ids = [imageId];
    }
    
    // Build custom attributes at itemObject level (NOT in item_data)
// Use keys from attribute definitions, not IDs
itemObject.custom_attribute_values = {};

if (useQRCodeKey) {
  itemObject.custom_attribute_values[useQRCodeKey] = {
    boolean_value: true
  };
}

if (onlineDisplayNameKey) {
  itemObject.custom_attribute_values[onlineDisplayNameKey] = {
    string_value: data.title
  };
}

if (eventTypeKey && eventTypeSelectionUid) {
  itemObject.custom_attribute_values[eventTypeKey] = {
    selection_uid_values: [eventTypeSelectionUid]
  };
}

if (distributorKey && distributorSelectionUid) {
  itemObject.custom_attribute_values[distributorKey] = {
    selection_uid_values: [distributorSelectionUid]
  };
}

console.log('Creating item...');
console.log('=== CUSTOM ATTRIBUTES BEING SENT ===');
console.log(JSON.stringify(itemObject.custom_attribute_values, null, 2));
console.log('=== END CUSTOM ATTRIBUTES ===');

const createItemResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/object', {
  method: 'POST',
  body: JSON.stringify({
    idempotency_key: `${idempotencyBase}-${Date.now()}`,
    object: itemObject
  })
});

    if (!createItemResponse.ok) {
      const errorText = await createItemResponse.text();
      console.error('CREATE FAILED:', errorText);
      return res.status(500).json({ 
        error: 'Failed to create item in Square',
        details: errorText
      });
    }
    
    const createItemData = await createItemResponse.json();

    // ---- NATIVE EVENTS: link the draft to what Square created ----
    let nativeNote = '';
    if (nativeDraft) {
      try {
        await publishEventLinks(nativePool, nativeDraft, {
          itemId: createItemData.catalog_object.id,
          modifierListId,
          imageId,
          modifiers: modifierData.catalog_object.modifier_list_data?.modifiers,
          variations: createItemData.catalog_object.item_data?.variations
        });
        nativePublished = true;
        // A new show gets its public event pages (if the venue has them on).
        await refreshEventPages(null, { pool: nativePool });
      } catch (nativeError) {
        console.error(`NATIVE_EVENT_LINK_FAILED: "${data.title}" was created in Square (${createItemData.catalog_object.id}) but IndieTix could not save its copy:`, nativeError.message);
        nativeNote = ' IndieTix could not save its own copy of this item (it still sells and makes tickets).';
      }
    }
    // ---- END NATIVE EVENTS link ----
    console.log('=== SQUARE RESPONSE ===');
console.log(JSON.stringify(createItemData, null, 2));
console.log('=== END RESPONSE ===');
    console.log(`✅ Item created: ${createItemData.catalog_object.id}`);
    
    // 7. Set inventory
    const variationIds = createItemData.catalog_object.item_data.variations.map(v => v.id);
    
    const inventoryChanges = variationIds.map(varId => ({
      type: 'ADJUSTMENT',
      adjustment: {
        catalog_object_id: varId,
        from_state: 'NONE',
        to_state: 'IN_STOCK',
        location_id: locationId,
        quantity: '500',
        occurred_at: new Date().toISOString()
      }
    }));
    
    await squareApi.squareFetch(accessToken, '/v2/inventory/changes/batch-create', {
      method: 'POST',
      body: JSON.stringify({
        idempotency_key: `inventory-${idempotencyBase}-${Date.now()}`,
        changes: inventoryChanges
      })
    });
    
    // After successful Square creation, conditionally create calendar events
const shouldCreateCalendarEvents = req.body.createCalendarEvents !== false; // Default true if not specified
// What actually happened with the calendar, for the response message --
// it used to say "Calendar events created." whenever the box was checked.
let calendarNote = '';

if (shouldCreateCalendarEvents && !isCalendarConfigured(globalConfig[spec.calendarConfigKey])) {
  calendarNote = ' Calendar events were not created: Google Calendar is not set up in Client Settings.';
  console.log('Skipping calendar event creation (Google Calendar not configured)');
} else if (shouldCreateCalendarEvents) {
  try {
    let squareItemUrl = null;
    try {
      const itemId = createItemData.catalog_object.id;
      const itemDetailsResponse = await squareApi.squareFetch(accessToken, `/v2/catalog/object/${itemId}?include_related_objects=true`, {
        method: 'GET'
      });
      
      // No store address set yet: the calendar event gets no ticket link
      if (itemDetailsResponse.ok && globalConfig.ECOMMERCE_SITE_URL) {
        const itemDetails = await itemDetailsResponse.json();
        squareItemUrl = squareApi.squareOnlineItemUrl(globalConfig.ECOMMERCE_SITE_URL, data.title, itemId);
        console.log(`Square item URL: ${squareItemUrl}`);
      }
    } catch (urlError) {
      console.warn('Could not fetch Square item URL:', urlError);
    }
    
    // Runtime (movies; Event Info Entry sends none, so 2 hours)
    let runtimeMinutes = 120;
    if (data.runtime && data.runtime !== '--') {
      const runtimeMatch = data.runtime.match(/(\d+)/);
      if (runtimeMatch) {
        runtimeMinutes = parseInt(runtimeMatch[1]);
        console.log(`Using movie runtime: ${runtimeMinutes} minutes`);
      }
    }
    
    // Parse showtime strings
    const parseShowtimeString = (showtimeStr) => {
      const parenthesesMatch = showtimeStr.match(/\(([^)]+)\)/);
      let location = 'Main Theater';
      let descriptors = [];
      
      if (parenthesesMatch) {
        const parts = parenthesesMatch[1].split(',').map(s => s.trim());
        location = parts[0];
        descriptors = parts.slice(1);
      }
      
      const dateTimeMatch = showtimeStr.match(/([A-Za-z]+)\s+(\d{2})-(\d{2})-(\d{4})\s+(\d{1,2}):(\d{2})\s+(AM|PM)/);
      
      if (!dateTimeMatch) {
        console.error(`Unable to parse showtime: ${showtimeStr}`);
        throw new Error(`Invalid showtime format: ${showtimeStr}`);
      }
      
      const [, dayOfWeek, month, day, year, hour, minute, ampm] = dateTimeMatch;
      
      let hour24 = parseInt(hour);
      if (ampm === 'PM' && hour24 !== 12) {
        hour24 += 12;
      } else if (ampm === 'AM' && hour24 === 12) {
        hour24 = 0;
      }
      
      const startDate = new Date(
        parseInt(year),
        parseInt(month) - 1,
        parseInt(day),
        hour24,
        parseInt(minute),
        0,
        0
      );
      
      const totalMinutes = runtimeMinutes;
      const endDate = new Date(startDate.getTime() + totalMinutes * 60 * 1000);
      
      // Format as local datetime without timezone indicator (no 'Z')
      // Google Calendar will interpret this with the timeZone field we provide
      const formatLocalDateTime = (date) => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        const seconds = String(date.getSeconds()).padStart(2, '0');
        return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
      };
      
      return {
        location: location,
        descriptors: descriptors,
        startDateTime: formatLocalDateTime(startDate),
        endDateTime: formatLocalDateTime(endDate),
        originalString: showtimeStr
      };
    };
    
    const parsedShowtimes = data.showtimes.map(showtimeStr => 
      parseShowtimeString(showtimeStr)
    );
    
    console.log(`Parsed ${parsedShowtimes.length} showtimes for calendar`);
    
    const calendarResponse = await createCalendarEvents(
      data,
      parsedShowtimes,
      globalConfig[spec.calendarConfigKey],
      squareItemUrl,
      req.user.username,
      req.body.userTimezone
    );
    
    if (!calendarResponse.success) {
      console.warn('Calendar events creation failed:', calendarResponse.error);
      calendarNote = ' Calendar events could not be created (see the server log).';
    } else {
      console.log(`✅ Created ${calendarResponse.eventsCreated} calendar events`);
      calendarNote = ' Calendar events created.';
    }
  } catch (calendarError) {
    console.error('Calendar integration error:', calendarError);
    calendarNote = ' Calendar events could not be created (see the server log).';
    // Don't fail the whole request if calendar fails
  }
} else {
  console.log('Skipping calendar event creation (checkbox not checked)');
}

res.json({
  success: true,
  itemId: createItemData.catalog_object.id,
  eventId: nativePublished ? nativeDraft.eventId : null,
  message: `Successfully created "${data.title}" in Square with ${data.showtimes.length} showtimes.${calendarNote}${ticketWarnings}${nativeNote}`,
  squareUrl: SQUARE_ITEM_LIBRARY_URL+`/${createItemData.catalog_object.id}`
});
    
  } catch (error) {
    console.error('Error:', error);
    if (clientPool) await clientPool.end();
    res.status(500).json({ error: 'Failed to create item', details: error.message });
  } finally {
    // ---- NATIVE EVENTS: a draft whose Square item was never made is removed ----
    if (nativeDraft && !nativePublished && !nativeCleanup) nativeCleanup = discardDraftEvent(nativePool, nativeDraft);
    if (nativeCleanup) await nativeCleanup;
    if (nativePool) await nativePool.end().catch(() => {});
  }
}

app.post('/api/square/create-movie-item', requireAuth, requirePermission('edit'), (req, res) => createTicketItem(req, res, 'movie'));
app.post('/api/square/create-event-item', requireAuth, requirePermission('edit'), (req, res) => createTicketItem(req, res, 'event'));
// ---- END CREATE TICKET ITEM ----

// ---- SHOWTIME MANAGEMENT ROUTES ----
// The Showtimes page (showtimes.html). Logic and rules live in
// utils/native-events.mjs (SHOWTIME MANAGEMENT); these only open the venue's
// database, load its settings and map errors. Same permission as Add Movie.
// ---- NATIVE EVENTS: showings follow ticket changes ----
// After a refund, cancel or delete frees seats (or an un-refund takes one),
// put a sold-out showtime back on sale or sell out a full one. Reads the
// venue's own config from its database (not globalConfig, which another
// request may have just replaced). Never throws: the ticket change stands.
async function syncShowingsAfterTicketChange(pool, { ticketIds, orderId }) {
  try {
    let ids = ticketIds;
    if (!ids) {
      ids = (await pool.query(`SELECT "QRCodeProductID" FROM "QRCodeProductToOrder" WHERE "OrderID" = $1`, [orderId])).rows.map((r) => r.QRCodeProductID);
    }
    const showings = await showingsForTickets(pool, ids);
    if (showings.length === 0) return [];
    const config = (await pool.query(`SELECT "configuration" FROM "Client" WHERE "configuration" IS NOT NULL LIMIT 1`)).rows[0]?.configuration || {};
    const synced = await syncShowingSales(pool, showings, {
      accessToken: config.SQUARE_ACCESS_TOKEN,
      enforceCapacity: config.ENFORCE_CAPACITY === true || config.ENFORCE_CAPACITY === 'true'
    });
    // Sold out / back on sale shows on the public event pages.
    await refreshEventPages(null, { pool, config });
    return synced;
  } catch (error) {
    if (error.code !== '42P01') console.error(`SHOWING_SYNC_FAILED: after a ticket change: ${error.message}`);
    return [];
  }
}
// ---- END NATIVE EVENTS: showings follow ticket changes ----

async function withShowtimePool(req, res, work) {
  let pool;
  try {
    pool = await createClientDbConnection(req.user.dbName);
    await getClientConfiguration(pool, req.user.dbName);
    const result = await work(pool, globalConfig);
    // Any change on the Showtimes page can change the public event pages.
    if (req.method !== 'GET' && !(result && result.dryRun)) await refreshEventPages(req.user.dbName, { pool });
    res.json(result);
  } catch (error) {
    if (error instanceof ShowtimeError) return res.status(error.status).json({ ...(error.extra || {}), error: error.message });
    console.error('Showtime management error:', error);
    res.status(500).json({ error: 'Could not update the showtime', details: error.message });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}
function showtimeIds(req) {
  const eventId = Number(req.params.eventId);
  const showingId = req.params.showingId === undefined ? undefined : Number(req.params.showingId);
  if (!Number.isInteger(eventId) || eventId < 1 || (showingId !== undefined && (!Number.isInteger(showingId) || showingId < 1))) {
    throw new ShowtimeError(404, 'Not found');
  }
  return { eventId, showingId };
}
function requireSquareToken(config) {
  if (!config.SQUARE_ACCESS_TOKEN) throw new ShowtimeError(500, 'Square API not configured');
  return config.SQUARE_ACCESS_TOKEN;
}

app.get('/api/events', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool) => ({ events: await listEvents(pool, { includeArchived: req.query.archived === '1' }) })));

app.get('/api/events/:eventId', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool) => ({ event: await getEventWithShowings(pool, showtimeIds(req).eventId) })));

app.post('/api/events/:eventId/showings', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId } = showtimeIds(req);
    const { label, capacity, heldSeats } = req.body || {};
    const added = await addShowing(pool, requireSquareToken(config), eventId, { label, capacity, heldSeats }, { roomCapacities: config.ROOM_CAPACITY });
    return { success: true, ...added, event: await getEventWithShowings(pool, eventId) };
  }));

app.put('/api/events/:eventId/showings/:showingId', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId, showingId } = showtimeIds(req);
    const edited = await editShowing(pool, requireSquareToken(config), eventId, showingId, { label: req.body?.label, ticketsSoldConfirmed: req.body?.ticketsSoldConfirmed === true });
    // Logins limited to some events see how many buyers, not who they are.
    if (hasDataFilter(req)) edited.contacts = [];
    return { success: true, ...edited, event: await getEventWithShowings(pool, eventId) };
  }));

app.put('/api/events/:eventId/showings/:showingId/seats', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId, showingId } = showtimeIds(req);
    const seats = await setShowingSeats(pool, eventId, showingId, { capacity: req.body?.capacity, heldSeats: req.body?.heldSeats });
    // More seats can put a sold-out showtime back on sale; fewer can fill it.
    const [sync] = await syncShowingSales(pool, [{ showingId, eventId }], {
      accessToken: config.SQUARE_ACCESS_TOKEN,
      enforceCapacity: config.ENFORCE_CAPACITY === true || config.ENFORCE_CAPACITY === 'true'
    });
    return { success: true, ...seats, sync: sync || { action: 'none' }, event: await getEventWithShowings(pool, eventId) };
  }));

app.post('/api/events/:eventId/showings/:showingId/cancel', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId, showingId } = showtimeIds(req);
    const cancelled = await cancelShowing(pool, requireSquareToken(config), eventId, showingId);
    return { success: true, ...cancelled, event: await getEventWithShowings(pool, eventId) };
  }));
// ---- EVENT DETAILS ROUTES ----
// Name, description and poster (changed here and in Square together), and
// Delete event: deleted outright if no ticket was ever made for it, else
// ended (upcoming showtimes cancelled, item archived, nothing refunded).
app.get('/api/events/:eventId/details', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => ({
    details: await getEventDetails(pool, requireSquareToken(config), showtimeIds(req).eventId)
  })));

// PUT { title?, description?, posterDataUrl? } -- a new poster is an uploaded
// image (data: URL), made into the same square JPEG Add Movie/Event uses.
app.put('/api/events/:eventId', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId } = showtimeIds(req);
    const { title, description, posterDataUrl } = req.body || {};
    let poster;
    if (posterDataUrl !== undefined && posterDataUrl !== null && posterDataUrl !== '') {
      if (typeof posterDataUrl !== 'string' || !posterDataUrl.startsWith('data:image/')) throw new ShowtimeError(400, 'The poster must be an image file');
      try {
        poster = { buffer: (await normalizePosterImage({ dataUrl: posterDataUrl }, { square: true })).buffer, sourceUrl: null };
      } catch (error) {
        throw new ShowtimeError(400, 'That image couldn\'t be read; try a JPEG or PNG');
      }
    }
    const edited = await editEventDetails(pool, requireSquareToken(config), eventId, { title, description, poster });
    return { success: true, ...edited, event: await getEventWithShowings(pool, eventId) };
  }));

app.delete('/api/events/:eventId', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => {
    const { eventId } = showtimeIds(req);
    const result = await deleteEvent(pool, requireSquareToken(config), eventId);
    return { success: true, ...result, event: result.action === 'ended' ? await getEventWithShowings(pool, eventId) : null };
  }));
// Remove from IndieTix only; Square is left as it is (no tickets only).
app.post('/api/events/:eventId/remove-from-indietix', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool) => {
    const { eventId } = showtimeIds(req);
    return { success: true, ...(await removeEventFromIndieTix(pool, eventId)) };
  }));
// ---- END EVENT DETAILS ROUTES ----

// Bring the venue's existing Square ticket items into IndieTix (native
// events step 4). { dryRun: true } (the default) only reports.
app.post('/api/events/import-from-square', requireAuth, requirePermission('edit'), (req, res) =>
  withShowtimePool(req, res, async (pool, config) => ({
    success: true,
    ...(await importFromSquare(pool, requireSquareToken(config), config, { dryRun: req.body?.dryRun !== false }))
  })));
// ---- END SHOWTIME MANAGEMENT ROUTES ----

// app_mjs_insights_endpoint.js
// Add this endpoint to your app.mjs file


// ---- INSIGHTS DATABASE CONTEXT ----
// What the Insights SQL-writing step knows about a venue's database. Kept
// in step with the real schema (clientSetup-Teardown's
// createDatabaseObjects); venue details come from its own settings, never
// from code. Tables the guard below refuses are deliberately left out.
// The venue's Insights login: same database server as the venue's own
// login (from its secret), but the insights_<venue> role and password saved
// in its configuration by clientSetup / migrations.sql.
async function openInsightsReader(clientId, venueConfig) {
  const credentials = await getDatabaseCredentials(clientId);
  const reader = new pkg.Client({
    host: credentials.host,
    port: parseInt(credentials.port || '5432'),
    database: clientId,
    user: venueConfig.INSIGHTS_DB_USER,
    password: venueConfig.INSIGHTS_DB_PASSWORD,
    ssl: credentials.ssl === 'true' ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 20000
  });
  await reader.connect();
  return reader;
}

const INSIGHTS_BLOCKED_PATTERN = /\b(users|client|apikey|apiidempotency|skeletonkey|memberpass|optintoken|unsubscribetoken)\b/i;

function insightsList(value) {
  let list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = list.split(','); }
  }
  return Array.isArray(list) ? list.map(item => String(item).trim()).filter(Boolean).slice(0, 20) : [];
}

function buildInsightsContext(config = {}) {
  const venueName = config.WEB_HEADER_COMPANY || config.THEATER_NAME || config.LEGAL_SHORT_NAME || 'the venue';
  const address = config.LEGAL_ADDRESS ? ` at ${config.LEGAL_ADDRESS}` : '';
  const rooms = insightsList(config.EVENT_LOCATIONS);
  const roomsLine = rooms.length
    ? `- Rooms (ProductVenue) currently in use: ${rooms.map(room => `"${room}"`).join(', ')}. Older tickets may spell rooms differently, so match rooms with ILIKE '%name%'.`
    : `- Match rooms (ProductVenue) with ILIKE '%name%', since spellings vary.`;
  return `
You are writing PostgreSQL for the ticketing database of ${venueName}${address}, a cinema and live event venue.

**BUSINESS CONTEXT:**
- "QRCodeProduct" rows are TICKETS: one row per ticket for a movie showing or event.
- Customers place Orders; an Order holds one or more tickets, linked through "QRCodeProductToOrder".
- ProductType: 'Movie' (cinema), 'Live' (anything with a live performer: concerts, speakers, podcasts, fundraisers) and occasionally 'repertory'. A few old rows hold other text; ignore them unless asked.
- ProductName is the film or event title, e.g. "The Godfather (1972)", "Trivia Night".
- ProductSeatCode is the ticket TYPE (e.g. 'Adult', 'Senior', 'Child', 'Regular'), not a seat.
- Ticket types 'Member' and 'Member guest' are member-pass admissions: "ProductPrice" 0 (no money taken at the door), "ReportedValue" = the amount reported to distributors. Leave them out of revenue; count them for attendance.
${roomsLine}
- ProductLocation is a Square location ID, not a room. Don't use it for rooms.
- Distributor is the film's distributor (e.g. 'A24', 'Focus Features').

**TIMES (important):**
- "ProductDate" (showtime) is local wall-clock time in America/Chicago, stored without a time zone.
- "CreatedDate" columns (when something was bought or created) are UTC. For local days and months, convert first:
  ("CreatedDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago')
  and compare with (now() AT TIME ZONE 'America/Chicago')::date, not CURRENT_DATE.

**STATUS (important):**
- Ticket "Status": 'valid', 'refunded', 'cancelled', 'deleted', 'transferred'. Sales, attendance and revenue count only "Status" = 'valid' unless the question is about refunds, cancellations or transfers.
- "CheckedIn" (boolean) means the ticket was scanned at the door.
- Order "Status": 'Valid', 'Refunded', 'Cancelled', 'Deleted' (capitalized).

**TABLES** (all names are case-sensitive and must be double-quoted):

"QRCodeProduct" (tickets): "ID", "QRCode", "ProductName", "ProductType", "ProductDate", "ProductVenue", "ProductSeatCode", "ProductPrice" (numeric dollars, tax included), "Status", "CheckedIn", "CreatedDate", "Distributor", "ProductDetails", "ProductID" (Square item), "CustomerID", "FirstName", "LastName", "EmailAddress", "PhoneNumber", "ExpirationDate", "LastEditedDate"

"Order": "ID" (integer), "OrderID" (Square's order ID, text), "CreatedDate", "Status", "FirstName", "LastName", "EmailAddress", "PhoneNumber", "CustomerID", "OrderMetaData" (jsonb), "LastEditedDate"

"QRCodeProductToOrder": "QRCodeProductID" -> "QRCodeProduct"."ID", "OrderID" (INTEGER) -> "Order"."ID" (not "Order"."OrderID")

"Customer" (one row per phone number): "ID", "PhoneNumber", "Email", "FirstName", "LastName", "CreatedDate"

"SmsConsent" (text-message opt-ins; append-only history): "ID", "CustomerID", "PhoneNumber", "Status" ('active' or 'revoked'), "OptInMethod", "ConsentTimestamp", "RevokedAt", "CreatedDate". Current subscribers = rows with "Status" = 'active'.

"SmsOutboundLog" (ticket texts sent): "ID", "PhoneNumber", "SentAt" (UTC)

"MarketingPost": "ID", "SquareItemID", "Channel" ('email', 'facebook', 'instagram', 'tiktok'), "PostType", "ScheduledFor", "Status", "CreatedDate"
"MarketingSchedule": "ID", "SquareItemID", "Channel", "Enabled"
"MarketingEmailContact" (email list): "ID", "Email", "Status", "CreatedDate"

"MembershipPlan" (membership plans): "ID", "Name", "Covers" ('movie', 'event', 'both'), "AllowanceCount", "AllowancePeriod" ('day', 'week', 'month', 'year', 'term'), "GuestsAllowed", "Active"
"PassUse" (one row per member admission): "ID", "MemberPassID" (one member), "QRCodeProductID" -> "QRCodeProduct"."ID", "ShowingID", "ShowDate", "Guest", "UsedAt" (UTC), "VoidedAt" (undone when set; leave those out). Members are counted by distinct "MemberPassID"; member names are not available here.

**JOIN PATTERN:**
FROM "Order" o
JOIN "QRCodeProductToOrder" pto ON pto."OrderID" = o."ID"
JOIN "QRCodeProduct" t ON t."ID" = pto."QRCodeProductID"

**EXAMPLES:**
-- Movie tickets sold this month (local time):
SELECT COUNT(*) FROM "QRCodeProduct"
WHERE "ProductType" = 'Movie' AND "Status" = 'valid'
AND ("CreatedDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') >= date_trunc('month', now() AT TIME ZONE 'America/Chicago');

-- Top 5 films by tickets sold:
SELECT "ProductName", COUNT(*) AS tickets_sold FROM "QRCodeProduct"
WHERE "ProductType" = 'Movie' AND "Status" = 'valid'
GROUP BY "ProductName" ORDER BY tickets_sold DESC LIMIT 5;

-- Tonight's showings by room, with attendance so far:
SELECT "ProductVenue", "ProductName", "ProductDate", COUNT(*) AS sold, COUNT(*) FILTER (WHERE "CheckedIn") AS checked_in
FROM "QRCodeProduct"
WHERE "Status" = 'valid' AND "ProductDate"::date = (now() AT TIME ZONE 'America/Chicago')::date
GROUP BY 1, 2, 3 ORDER BY 3;

-- Senior tickets last month:
SELECT COUNT(*) FROM "QRCodeProduct"
WHERE "ProductSeatCode" ILIKE 'senior%' AND "Status" = 'valid'
AND ("CreatedDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') >= date_trunc('month', now() AT TIME ZONE 'America/Chicago') - interval '1 month'
AND ("CreatedDate" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Chicago') < date_trunc('month', now() AT TIME ZONE 'America/Chicago');

**NEVER** query "Users", "Client", "ApiKey", "ApiIdempotency" or "SkeletonKey", or the "OptInToken" and "UnsubscribeToken" columns. Such queries are refused.
`;
}
// ---- END INSIGHTS DATABASE CONTEXT ----

// Insights endpoint - Text-to-SQL with Claude API
// The SQL-writing reply: either just the query, or a "NOTE:" (or a few plain
// sentences) about what the data can't answer, followed by the closest query.
// Returns { note, sql }; sql is null when there's no query in the reply.
function splitInsightsReply(text) {
  const lines = String(text || '').split('\n');
  const start = lines.findIndex(line => /^\s*(SELECT|WITH)\b/i.test(line));
  const before = (start === -1 ? lines : lines.slice(0, start)).join('\n').trim();
  const sql = start === -1 ? null : lines.slice(start).join('\n').trim();
  const isNote = /^NOTE:/i.test(before);
  // Plain text before a query is a note too; text with no query is only a
  // note when it says so (anything else, e.g. a DELETE, is refused below).
  const note = isNote ? before.replace(/^NOTE:\s*/i, '').trim() : (sql && before ? before : null);
  return { note: note || null, sql };
}

app.post('/api/insights/query', requireAuth, requirePermission('admin'), async (req, res) => {
  const clientId = req.user.clientId;
  const { question } = req.body;
  
  console.log(`[Insights] Client ${clientId || req.user.dbName} asking: ${question}`);
  
  if (!question || typeof question !== 'string') {
      return res.status(400).json({ error: 'Question is required' });
  }
  
  let clientPool;
  
  try {
      // Get client database connection
      clientPool = await createClientDbConnection(req.user.dbName);
      
      // Database context for the SQL-writing step, with this venue's own
      // name, address, rooms and ticket types from its settings.
      const venueConfigResult = await clientPool.query(`SELECT "configuration" FROM "Client" LIMIT 1`);
      const venueConfig = venueConfigResult.rows[0]?.configuration || {};
      await clientPool.end(); // only needed for the settings above
      clientPool = null;
      const schemaContext = buildInsightsContext(venueConfig);
      // Where the venue is, for the answer step's web searches (weather, local events).
      const venueLocation = [venueConfig.WEB_HEADER_COMPANY || venueConfig.THEATER_NAME, venueConfig.LEGAL_ADDRESS].filter(Boolean).join(', ');
      // Generated SQL runs only as the venue's insights_<venue> login (INSIGHTS
      // READ-ONLY LOGIN); without it, no question is answered at all.
      if (!venueConfig.INSIGHTS_DB_USER || !venueConfig.INSIGHTS_DB_PASSWORD) {
          console.error(`INSIGHTS_NO_READER: ${req.user.dbName} has no Insights read-only login (run migrations.sql's 2026-12-18 step)`);
          return res.status(503).json({ error: "Insights isn't set up for this venue yet. Please contact support." });
      }

      // Step 1: Call Claude API to generate SQL
      console.log('[Insights] Calling Claude API to generate SQL...');
      
      const sqlGenerationResponse = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
              'Content-Type': 'application/json',
              'x-api-key': globalConfig.ANTHROPIC_API_KEY,
              'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify({
              model: 'claude-sonnet-5',
              max_tokens: 8000, // room for the model's own thinking (on by default) plus the reply
              messages: [{
                  role: 'user',
                  content: `${schemaContext}

User question: "${question}"

Generate a PostgreSQL query to answer this question: a single read-only SELECT (it may start with WITH). Reply with ONLY the SQL, no explanation or markdown formatting.

The answer step after you can search the web. So when the question mixes sales with facts from outside this database (moon phases, weather, holidays, sports schedules, school calendars, film release dates, local events), don't explain that they're missing: write the query that returns the sales those facts will be matched against, usually tickets and revenue per show date (include the date), and the outside facts are looked up and joined in the next step.

Only if the question needs something neither this data nor a web search can give (for example a movie's genre, which isn't stored), reply instead with one line starting "NOTE:" that says plainly what's missing and what you'll show instead, then the SQL for the closest question the data can answer. If nothing related can be answered, reply with only the NOTE: line.`
              }]
          })
      });
      
      if (!sqlGenerationResponse.ok) {
          throw new Error(`Claude API error: ${sqlGenerationResponse.status}`);
      }
      
      const sqlData = await sqlGenerationResponse.json();
      // The model thinks first by default, so the reply can open with a
      // thinking block: read the text from every text block, not content[0].
      let generatedSQL = (sqlData.content || []).filter(block => typeof block.text === 'string').map(block => block.text).join('').trim();
      if (!generatedSQL) {
          console.error('[Insights] No text in the SQL reply:', JSON.stringify({ stop_reason: sqlData.stop_reason, blocks: (sqlData.content || []).map(block => block.type) }));
          return res.status(502).json({ error: 'Insights couldn\'t work out a query for that question. Try rephrasing it.' });
      }
      
      // Clean up SQL (remove markdown code blocks if present)
      generatedSQL = generatedSQL.replace(/```sql\n?/g, '').replace(/```\n?/g, '').trim();
      
      console.log('[Insights] Generated SQL:', generatedSQL);

      // A question the data can't answer exactly comes back as a "NOTE:" line
      // (or, sometimes, plain sentences) before the closest query: keep that
      // text to pass on, and take the query from where it starts.
      const { note, sql: extractedSQL } = splitInsightsReply(generatedSQL);
      if (!extractedSQL && note) {
          return res.json({ answer: note, sql: null, rowCount: 0 });
      }
      if (extractedSQL) generatedSQL = extractedSQL;
      
      // Security check: Ensure it's a read-only query (SELECT, or WITH ... SELECT)
      const sqlUpper = generatedSQL.toUpperCase().trim();
      if (!sqlUpper.startsWith('SELECT') && !sqlUpper.startsWith('WITH')) {
          return res.status(400).json({ 
              error: 'Only SELECT queries are allowed for safety',
              sql: generatedSQL 
          });
      }
      
      // Check for dangerous operations
      const dangerousKeywords = ['DROP ', 'DELETE ', 'UPDATE ', 'INSERT ', 'ALTER ', 'CREATE ', 'TRUNCATE '];
      for (const keyword of dangerousKeywords) {
          if (sqlUpper.includes(keyword)) {
              return res.status(400).json({ 
                  error: `Query contains forbidden operation: ${keyword}`,
                  sql: generatedSQL 
              });
          }
      }
      
      // ---- INSIGHTS SQL HARDENING ----
      // The keyword checks above are a first pass only -- easy to slip past
      // (a newline instead of a space, a CTE, a crafted question). The real
      // guarantees come from the database itself:
      //   1. exactly one statement (no "SELECT 1; COMMIT; DELETE ..." to
      //      escape the read-only transaction),
      //   2. never the credential tables ("Users" password hashes,
      //      "Client".clientSecret + configuration secrets, API keys,
      //      skeleton-key codes) or the opt-in/unsubscribe link tokens
      //      (INSIGHTS_BLOCKED_PATTERN),
      //   3. a READ ONLY transaction with a statement timeout, so Postgres
      //      rejects any write and kills runaway queries.
      const singleStatement = generatedSQL.replace(/;\s*$/, '');
      if (singleStatement.includes(';')) {
          return res.status(400).json({ 
              error: 'Only a single SELECT statement is allowed',
              sql: generatedSQL 
          });
      }
      if (INSIGHTS_BLOCKED_PATTERN.test(singleStatement)) {
          return res.status(400).json({ 
              error: 'That question needs account or configuration data, which Insights cannot access',
              sql: generatedSQL 
          });
      }
      
      // Step 2: Execute the SQL query
      console.log('[Insights] Executing SQL query (read-only)...');
      
      // As the venue's insights_<venue> login: Postgres lets it read only the
      // report tables, so even SQL that slips past the checks above (e.g.
      // query_to_xml with a built-up table name) can't reach "Users",
      // "Client" or the link tokens (security review 2026-12, finding 3).
      const roClient = await openInsightsReader(req.user.dbName, venueConfig);
      let result;
      try {
          await roClient.query('BEGIN READ ONLY');
          await roClient.query("SET LOCAL statement_timeout = '10s'");
          result = await roClient.query(singleStatement);
      } catch (queryError) {
          if (queryError.code === '42501') {
              return res.status(400).json({ error: 'That question needs data Insights cannot access', sql: generatedSQL });
          }
          throw queryError;
      } finally {
          await roClient.query('ROLLBACK').catch(() => {});
          await roClient.end().catch(() => {});
      }
      // ---- END INSIGHTS SQL HARDENING ----
      console.log(`[Insights] Query returned ${result.rows.length} rows`);
      
      // Step 3: Call Claude API to format the results into a natural language answer
console.log('[Insights] Calling Claude API to format results...');

// The answer step must finish inside QRScanner's 40 s limit (a Lambda that
// runs out of time is a 502): stop it at 35 s and say so instead.
const answerAbort = new AbortController();
const answerTimer = setTimeout(() => answerAbort.abort(), Number(process.env.INSIGHTS_ANSWER_TIMEOUT_MS) || 35000);
let formattingResponse;
try {
formattingResponse = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: answerAbort.signal,
    headers: {
        'Content-Type': 'application/json',
        'x-api-key': globalConfig.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 8000, // room for the model's own thinking (on by default) plus the reply
        messages: [{
            role: 'user',
            content: `Original question: "${question}"
${venueLocation ? `\nThe venue is ${venueLocation}; use that location when searching the web for weather, local events and the like.\n` : ''}${note ? `\nNote from the query writer: ${note}\nIf that note says the data can't answer the question exactly, start the answer by saying so plainly and what's shown instead.\n` : ''}
SQL query executed: ${generatedSQL}

Query results (${result.rows.length} rows):
${JSON.stringify(result.rows, null, 2)}

Please provide a clear, concise answer to the user's question based on these database results AND any additional information from the web if needed. You have web search available (a few searches at most) for things like sports schedules, weather history, movie releases and local events. Work out anything predictable yourself instead of searching for each date: moon phases, for example, repeat every 29.53 days (a full moon fell on January 13, 2025 at 22:27 UTC), and weekdays and holidays follow the calendar.

Format the answer in a friendly, conversational way. If showing numbers, format them nicely (add $ for prices, commas for large numbers, etc.). If there are multiple results, present them in an organized way.`
        }],
        output_config: { effort: 'low' }, // a quick answer: the heavy lifting is the query above
        tools: [{
            type: 'web_search_20260209',
            name: 'web_search',
            max_uses: 3,
            user_location: { type: 'approximate', country: 'US', timezone: globalConfig.VENUE_TIMEZONE || 'America/Chicago' }
        }]
    })
});
} catch (fetchError) {
    if (fetchError.name === 'AbortError') {
        console.warn('[Insights] Answer step took more than 35 s; stopped it');
        return res.status(504).json({ error: 'That question took too long to answer. Try a shorter date range or a simpler question.', sql: generatedSQL });
    }
    throw fetchError;
} finally {
    clearTimeout(answerTimer);
}

if (!formattingResponse.ok) {
    console.error('[Insights] Formatting API error:', formattingResponse.status);
    throw new Error(`Claude API error during formatting: ${formattingResponse.status}`);
}

const formattingData = await formattingResponse.json();

// Log the full response for debugging
console.log('[Insights] Formatting response:', JSON.stringify(formattingData, null, 2));

// Extract text from response - handle different response structures
let answer = ''; // Initialize as empty string
try {
    if (formattingData && formattingData.content && Array.isArray(formattingData.content)) {
        for (const content of formattingData.content) {
            if (content && content.type === 'text' && content.text) {
                answer += content.text;
            }
        }
    } else {
        console.error('[Insights] Unexpected response structure:', formattingData);
        answer = "I received an unexpected response format. Please try again.";
    }
} catch (parseError) {
    console.error('[Insights] Error parsing response:', parseError);
    answer = "I encountered an error processing the response. Please try again.";
}

// Fallback if no answer was generated
if (!answer || answer.length === 0) {
    answer = "I wasn't able to generate an answer. Please try rephrasing your question.";
}

// Safe trim
answer = typeof answer === 'string' ? answer.trim() : String(answer).trim();

console.log('[Insights] Answer generated successfully');

// Return the formatted answer
res.json({
    answer: answer,
    sql: generatedSQL,
    rowCount: result.rows.length
});
      
  } catch (error) {
      console.error('[Insights] Error:', error);
      res.status(500).json({ 
          error: 'Failed to generate insights: ' + error.message 
      });
  } finally {
      // Always close the pool connection
      if (clientPool) {
          await clientPool.end();
      }
  }
});

async function createCalendarEvents(movieData, showtimes, calendarId, squareItemUrl, clientId, userTimezone = 'America/Chicago') {
  try {
    console.log(`[Calendar] Starting calendar event creation for ${movieData.title}`);
    console.log(`[Calendar] Calendar ID: ${calendarId}`);
    console.log(`[Calendar] Number of showtimes: ${showtimes.length}`);
    
    const auth = await getGoogleAuth();
    const calendarClient = calendar({ version: 'v3', auth });
    
    // Upload poster to S3 (if available) using the new uploadPosterToS3 function
    let posterS3Url = null;
    if (movieData.posterUrl || movieData.imdbID) {
      try {
        const posterUrl = movieData.posterUrl || omdbPosterUrl(movieData.imdbID);
        if (!posterUrl) throw new Error('No poster URL: set OMDB_API_KEY in Client Settings');
        const filename = movieData.title || `poster_${Date.now()}`;
        
        console.log(`[Calendar] Uploading poster for calendar events...`);
        posterS3Url = await uploadPosterToS3({
          ...(posterUrl.startsWith('data:image/') ? { dataUrl: posterUrl } : { url: posterUrl }),
          filename: filename,
          square: true // matches the Square catalog item's poster treatment
        }, clientId);
        console.log(`[Calendar] Poster uploaded successfully: ${posterS3Url}`);
        
      } catch (s3Error) {
        console.warn('[Calendar] Could not upload poster to S3:', s3Error.message);
        console.warn('[Calendar] Continuing with calendar creation without poster...');
      }
    } else {
      console.log('[Calendar] No poster URL or IMDB ID provided, skipping poster upload');
    }
    
    const createdEvents = [];
    console.log(`[Calendar] Creating ${showtimes.length} calendar events...`);
    
    
    for (const showtime of showtimes) {
      console.log(`[Calendar] Creating event for: ${showtime.startDateTime}`);
      let eventTitle = movieData.title;
  if (showtime.descriptors && showtime.descriptors.length > 0) {
    const descriptorStr = showtime.descriptors.join(' • ');
    eventTitle = `${movieData.title}   [${descriptorStr}]`;
  }

  const event = {
    summary: eventTitle,
        location: showtime.location,
        description: buildEventDescription(movieData, showtime, squareItemUrl, posterS3Url),
        start: {
          dateTime: showtime.startDateTime,
          timeZone: userTimezone,
        },
        end: {
          dateTime: showtime.endDateTime,
          timeZone: userTimezone,
        },
        colorId: '9',
      };
      
      console.log(`[Calendar] Event object:`, JSON.stringify(event, null, 2));
      
      const response = await calendarClient.events.insert({
        calendarId: calendarId,
        requestBody: event
      });
      
      console.log(`[Calendar] ✅ Event created: ${response.data.id}`);
      console.log(`[Calendar] Event link: ${response.data.htmlLink}`);
      
      createdEvents.push({
        eventId: response.data.id,
        eventLink: response.data.htmlLink,
        showtime: showtime.startDateTime
      });
    }
    
    console.log(`[Calendar] Successfully created ${createdEvents.length} calendar events`);
    
    return {
      success: true,
      eventsCreated: createdEvents.length,
      events: createdEvents
    };
    
  } catch (error) {
    console.error('[Calendar] ERROR creating calendar events:', error);
    console.error('[Calendar] Error stack:', error.stack);
    return {
      success: false,
      error: error.message
    };
  }
}

// ---- MARKETING ENGINE: richer Square item description ----
// Square's own item_data.description was previously just the bare
// OMDB plot (movieData.description). Marketing content (captions, the
// weekly digest) reads from this field, so it's enriched with the same
// rating/genre/runtime/director/cast fields buildEventDescription()
// already assembles for the calendar -- minus the per-showtime location
// and purchase-link button, which don't apply to a single catalog-wide
// description field. Purely additive: same string field, richer text,
// gracefully falls back to just the plot/description if the other
// fields aren't present (movies from OMDB vs. free-form events).
function buildItemDescription(data) {
  let description = '';
  if (data.performer) description += `Performer: ${data.performer}\n`;
  if (data.rated) description += `Rating: ${data.rated}\n`;
  if (data.genre) description += `Genre: ${data.genre}\n`;
  if (data.runtime) description += `Runtime: ${data.runtime}\n`;

  const body = data.plot || data.description || '';
  if (body) description += `\n${body}\n`;

  if (data.director) description += `\nDirector: ${data.director}`;
  if (data.actors) description += `\nCast: ${data.actors}`;

  return description.trim();
}
// ---- end MARKETING ENGINE: richer Square item description ----

// ---- EDITABLE ITEM TEXT ----
// Add Movie / Add Event show the final description (built from the fields
// above it by the same rules as buildItemDescription) in an editable box and
// send it as `itemDescription`. That text, when given, is the Square item's
// description, IndieTix's Event.Description and the body of every calendar
// event (which still adds its own ticket link, location, extras and poster).
// Missing or blank = built from the fields, as before.
const ITEM_DESCRIPTION_MAX = 4096; // Square's limit for item_data.description

function cleanItemDescription(value) {
  return typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
}

function itemDescriptionProblem(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return 'The description must be text.';
  if (cleanItemDescription(value).length > ITEM_DESCRIPTION_MAX) {
    return `The description is too long for Square (${ITEM_DESCRIPTION_MAX} characters at most).`;
  }
  return null;
}

function itemDescriptionFor(data) {
  return cleanItemDescription(data.itemDescription) || buildItemDescription(data);
}
// ---- END EDITABLE ITEM TEXT ----

export function buildEventDescription(movieData, showtime, squareItemUrl, posterUrl) {
  let description = '';

  if (squareItemUrl) {
    description += `\n<a href="${squareItemUrl}">Purchase Tickets</a>: \n\n${squareItemUrl}\n\n`;
    description += `
      [button]
        text=Get Tickets
        link=${squareItemUrl}
        target=_blank
      [/button]
    `;
  }

  // EDITABLE ITEM TEXT: the staff's own text replaces the built details.
  const customText = cleanItemDescription(movieData.itemDescription);
  if (customText) {
    description += `${customText}\n\nLocation: ${showtime.location}`;
    if (showtime.descriptors && showtime.descriptors.length > 0) {
      description += `\n${showtime.descriptors.join(' • ')}`;
    }
    if (posterUrl) description += `\n\nPoster: ${posterUrl}`;
    return description.trim();
  }

  description += `${movieData.title} 
${movieData.rated ? `Rating: ${movieData.rated}` : ''}
${movieData.genre ? `Genre: ${movieData.genre}` : ''}
${movieData.runtime ? `Runtime: ${movieData.runtime}` : ''}

${movieData.plot || movieData.description || ''}

Location: ${showtime.location}`;

  // Add descriptors if they exist
  if (showtime.descriptors && showtime.descriptors.length > 0) {
    description += `\n${showtime.descriptors.join(' • ')}`;
  }


  // Add Square purchase link

  if (movieData.director) {
    description += `\n\nDirector: ${movieData.director}`;
  }
  
  if (movieData.actors) {
    description += `\nCast: ${movieData.actors}`;
  }

    // Add poster link
  if (posterUrl) {
    description += `\n\nPoster: ${posterUrl}`;
  }
  
  return description.trim();
}

async function getGoogleAuth() {
  let credentials = globalConfig.GOOGLE_SERVICE_ACCOUNT_KEY;
  
  if (typeof credentials === 'string') {
    try {
      credentials = JSON.parse(credentials);
    } catch (err) {
      throw new Error('Invalid Google Service Account Key JSON');
    }
  }
  
  const auth = new GoogleAuth({
    credentials: credentials,
    scopes: [
      'https://www.googleapis.com/auth/calendar',
      'https://www.googleapis.com/auth/drive.file' // Added Drive scope
    ],
  });
  
  return auth;
}


// ---- MARKETING ENGINE ROUTES ----
// Admin UI backing routes for the Marquee Engine schedule editor / status
// page (marketing.html). All requireAuth only, gated client-side by the
// new "marketing" Users.Permissions flag via header-loader.js's
// PAGE_ACCESS map -- same convention as every other permission-gated page
// in this app (there's no server-side per-permission middleware here yet).
// Actual post generation/sending happens in the separate marketingEngine
// Lambda; these routes only read/write MarketingSchedule, MarketingPost,
// and the DIGEST_* Client.configuration keys.

const MARKETING_CHANNELS = ['email', 'facebook', 'instagram', 'tiktok'];

// Square Catalog Search for UseQRCode items, scoped to the configured
// target categories. Deliberately self-contained rather than reusing
// marketingEngine's copy of the same logic -- that Lambda is a separate
// deployable, and app.mjs already does its own inline Square Catalog
// Search calls elsewhere (e.g. create-movie-item) rather than sharing a
// helper, so this matches this file's own existing convention.
async function searchMarketingCatalogItems(accessToken, targetCategories) {
  const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
    method: 'POST',
    body: JSON.stringify({
      object_types: ['ITEM'],
      include_related_objects: false
    })
  });

  if (!searchResponse.ok) {
    const errorText = await searchResponse.text();
    throw new Error(`Square catalog search failed: ${searchResponse.status} ${errorText}`);
  }

  const searchData = await searchResponse.json();
  const items = (searchData.objects || []).filter(obj => obj.type === 'ITEM');

  return items
    .filter(item => {
      // Archiving (item_data.is_archived) just hides an item from the
      // online store/POS -- it's not the same as deletion, so Square's
      // search API still returns it. expireQRCodeSquareModifiers archives
      // old/completed showtimes this way, so without this check every
      // archived item kept showing up as eligible for a marketing post.
      if (item.item_data?.is_archived === true) {
        return false;
      }
      const categoryName = item.item_data?.reporting_category?.name;
      if (targetCategories.length > 0 && categoryName && !targetCategories.some(c => c.toLowerCase() === categoryName.toLowerCase())) {
        return false;
      }
      const attrs = item.custom_attribute_values ? Object.values(item.custom_attribute_values) : [];
      return attrs.some(attr => attr.name === 'UseQRCode' && attr.boolean_value === true);
    })
    .map(item => ({
      squareItemId: item.id,
      name: item.item_data?.name || '(untitled)',
      description: item.item_data?.description || ''
    }));
}

// List active USE_QR_CODE Square items eligible for a marketing schedule.
app.get('/api/marketing/items', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);

    const scheduledResult = await userPool.query(`SELECT DISTINCT "SquareItemID" FROM "MarketingSchedule"`);
    const itemsWithSchedules = new Set(scheduledResult.rows.map(r => r.SquareItemID));
    await userPool.end();

    if (!globalConfig.SQUARE_ACCESS_TOKEN) {
      return res.status(500).json({ success: false, message: 'Square API not configured' });
    }

    const targetCategories = globalConfig.TARGET_CATEGORIES
      ? globalConfig.TARGET_CATEGORIES.split(',').map(c => c.trim())
      : ['Cinema', 'Events'];

    const items = await searchMarketingCatalogItems(globalConfig.SQUARE_ACCESS_TOKEN, targetCategories);
    items.forEach(item => { item.hasSchedule = itemsWithSchedules.has(item.squareItemId); });
    return res.json({ success: true, items });
  } catch (error) {
    console.error('Error fetching marketing items:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching marketing items' });
  }
});

// ---- SCHEDULE PRESET DATE PREVIEW ----
// Returns the earliest/latest showtime calendar dates for one item, parsed
// from its modifier list (same showtime-string format as parseShowtimeString
// elsewhere in this file). Lets the schedule editor show staff real calendar
// dates next to each day-offset instead of only the abstract "-28 days" --
// matches the Marquee Engine design doc's "generated preview" decision.
async function getItemShowtimeWindow(accessToken, squareItemId) {
  const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
    method: 'POST',
    body: JSON.stringify({ object_types: ['ITEM'], include_related_objects: true })
  });

  if (!searchResponse.ok) {
    const errorText = await searchResponse.text();
    throw new Error(`Square catalog search failed: ${searchResponse.status} ${errorText}`);
  }

  const searchData = await searchResponse.json();
  const item = (searchData.objects || []).find(obj => obj.type === 'ITEM' && obj.id === squareItemId);
  if (!item) return null;

  const modifierListMap = {};
  (searchData.related_objects || [])
    .filter(obj => obj.type === 'MODIFIER_LIST')
    .forEach(m => { modifierListMap[m.id] = m; });

  const dates = [];
  for (const modListInfo of (item.item_data?.modifier_list_info || [])) {
    const modifierList = modifierListMap[modListInfo.modifier_list_id];
    if (!modifierList) continue;
    for (const modifier of (modifierList.modifier_list_data?.modifiers || [])) {
      const parsed = parseShowtimeString(modifier.modifier_data?.name || '');
      if (!parsed) continue;
      dates.push(`${parsed.year}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`);
    }
  }
  if (dates.length === 0) return null;

  dates.sort();
  return { anchorDate: dates[0], lastShowtimeDate: dates[dates.length - 1] };
}

app.get('/api/marketing/items/:squareItemId/window', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    await userPool.end();

    if (!globalConfig.SQUARE_ACCESS_TOKEN) {
      return res.status(500).json({ success: false, message: 'Square API not configured' });
    }

    const window = await getItemShowtimeWindow(globalConfig.SQUARE_ACCESS_TOKEN, req.params.squareItemId);
    return res.json({ success: true, window });
  } catch (error) {
    console.error('Error fetching item showtime window:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching item showtime window' });
  }
});
// ---- end SCHEDULE PRESET DATE PREVIEW ----

// Read every channel's schedule for one item.
app.get('/api/marketing/schedules/:squareItemId', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `SELECT "Channel", "PhaseConfig", "Enabled", "UseAiCaptions", "UpdatedDate"
       FROM "MarketingSchedule" WHERE "SquareItemID" = $1 ORDER BY "Channel"`,
      [req.params.squareItemId]
    );
    await userPool.end();
    return res.json({ success: true, schedules: result.rows });
  } catch (error) {
    console.error('Error fetching marketing schedules:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching marketing schedules' });
  }
});

// Create or update one (item, channel) schedule.
app.put('/api/marketing/schedules/:squareItemId/:channel', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { squareItemId, channel } = req.params;
  const { phaseConfig, enabled, useAiCaptions } = req.body;

  if (!MARKETING_CHANNELS.includes(channel)) {
    return res.status(400).json({ success: false, message: `Channel must be one of: ${MARKETING_CHANNELS.join(', ')}` });
  }
  if (!phaseConfig || !Array.isArray(phaseConfig.offsets)) {
    return res.status(400).json({ success: false, message: 'phaseConfig.offsets array is required' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await userPool.query(
      `INSERT INTO "MarketingSchedule" ("SquareItemID", "Channel", "PhaseConfig", "Enabled", "UseAiCaptions")
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("SquareItemID", "Channel") DO UPDATE
       SET "PhaseConfig" = $3, "Enabled" = $4, "UseAiCaptions" = $5, "UpdatedDate" = CURRENT_TIMESTAMP`,
      [squareItemId, channel, JSON.stringify(phaseConfig), enabled !== false, useAiCaptions === true]
    );
    await userPool.end();
    return res.json({ success: true });
  } catch (error) {
    console.error('Error saving marketing schedule:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error saving marketing schedule' });
  }
});

// Remove one (item, channel) schedule. Does not touch already-generated
// MarketingPost rows -- those stay for the status page's history.
app.delete('/api/marketing/schedules/:squareItemId/:channel', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await userPool.query(
      `DELETE FROM "MarketingSchedule" WHERE "SquareItemID" = $1 AND "Channel" = $2`,
      [req.params.squareItemId, req.params.channel]
    );
    await userPool.end();
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting marketing schedule:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error deleting marketing schedule' });
  }
});

// Remove every channel's schedule for one item in one shot -- the
// item-card-level "Delete Schedule" button, as opposed to the modal's
// per-channel "Remove" buttons. Does not touch already-generated
// MarketingPost rows -- those stay for the status page's history.
app.delete('/api/marketing/schedules/:squareItemId', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await userPool.query(
      `DELETE FROM "MarketingSchedule" WHERE "SquareItemID" = $1`,
      [req.params.squareItemId]
    );
    await userPool.end();
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting all marketing schedules for item:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error deleting marketing schedules' });
  }
});

// Status/history view -- same MarketingPost table the poller writes to,
// filtered by status and/or item. Powers both the "pending" and "sent
// history" views on the same admin page.
app.get('/api/marketing/status', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { status, squareItemId, limit } = req.query;
  const conditions = [];
  const values = [];

  if (status) {
    values.push(status);
    conditions.push(`"Status" = $${values.length}`);
  }
  if (squareItemId) {
    values.push(squareItemId);
    conditions.push(`"SquareItemID" = $${values.length}`);
  }
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rowLimit = Math.min(parseInt(limit) || 200, 1000);

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `SELECT * FROM "MarketingPost" ${whereClause} ORDER BY "ScheduledFor" DESC LIMIT ${rowLimit}`,
      values
    );
    await userPool.end();
    return res.json({ success: true, posts: result.rows });
  } catch (error) {
    console.error('Error fetching marketing status:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching marketing status' });
  }
});

const DIGEST_CONFIG_KEYS = [
  'DIGEST_ENABLED', 'DIGEST_DAY_OF_WEEK', 'DIGEST_TIME', 'DIGEST_CHANNELS',
  'DIGEST_BACKGROUND_IMAGE_URL', 'DIGEST_TEXT_BOUNDS',
  'DIGEST_DATE_FONT_SIZE', 'DIGEST_DATE_BOLD',
  'DIGEST_EVENT_FONT_SIZE', 'DIGEST_EVENT_BOLD',
  'DIGEST_TIME_FONT_SIZE', 'DIGEST_TIME_BOLD',
  'DIGEST_HEADER_TEXT', 'DIGEST_HEADER_FONT_SIZE', 'DIGEST_HEADER_BOLD',
  'DIGEST_HEADER_IN_IMAGE', 'DIGEST_HEADER_IN_CAPTION',
  'DIGEST_FOOTER_TEXT', 'DIGEST_FOOTER_FONT_SIZE', 'DIGEST_FOOTER_BOLD',
  'DIGEST_FOOTER_IN_IMAGE', 'DIGEST_FOOTER_IN_CAPTION'
];

app.get('/api/marketing/digest-settings', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    await userPool.end();

    const settings = {};
    DIGEST_CONFIG_KEYS.forEach(key => { settings[key] = globalConfig[key]; });
    return res.json({ success: true, settings });
  } catch (error) {
    console.error('Error fetching digest settings:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching digest settings' });
  }
});

// On-demand AI caption regeneration for one specific draft post -- the
// "regenerate with AI" touch-up action, distinct from a schedule's
// UseAiCaptions batch opt-in (marketingEngine Lambda). Only ever runs when
// a human clicks it here; never called automatically.
app.post('/api/marketing/posts/:postId/regenerate-caption', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);

    const postResult = await userPool.query(
      `SELECT * FROM "MarketingPost" WHERE "ID" = $1`,
      [req.params.postId]
    );
    if (postResult.rows.length === 0) {
      await userPool.end();
      return res.status(404).json({ success: false, message: 'Post not found' });
    }
    const post = postResult.rows[0];
    if (post.Status !== 'draft') {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'Only draft posts can be regenerated' });
    }
    if (post.PostType === 'digest') {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'AI regeneration is for single-item campaign posts -- edit a digest\'s text directly instead.' });
    }

    if (!globalConfig.ANTHROPIC_API_KEY) {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'ANTHROPIC_API_KEY is not configured for this client' });
    }
    if (!globalConfig.SQUARE_ACCESS_TOKEN) {
      await userPool.end();
      return res.status(500).json({ success: false, message: 'Square API not configured' });
    }

    const itemResponse = await squareApi.squareFetch(globalConfig.SQUARE_ACCESS_TOKEN, `/v2/catalog/object/${post.SquareItemID}`);
    if (!itemResponse.ok) {
      await userPool.end();
      return res.status(502).json({ success: false, message: 'Could not fetch the Square item' });
    }
    const itemData = await itemResponse.json();
    const item = itemData.object;

    const linkChannels = ['email', 'facebook'];
    const purchaseUrl = squareApi.squareOnlineItemUrl(globalConfig.ECOMMERCE_SITE_URL, item.item_data?.name, item.id);
    const linkInstruction = linkChannels.includes(post.Channel)
      ? `Include this purchase link naturally: ${purchaseUrl || '(no link available)'}`
      : `Do not include a raw URL -- this platform doesn't support clickable links in captions. End with something like "link in bio" instead.`;

    const prompt = `Write a single short promotional social media caption for ${post.Channel} announcing a movie/event screening.

Title: ${item.item_data?.name || ''}
Venue: ${globalConfig.WEB_HEADER_COMPANY || ''}
Scheduled for: ${new Date(post.ScheduledFor).toLocaleDateString()}
${item.item_data?.description ? `Details: ${item.item_data.description.slice(0, 500)}` : ''}
${linkInstruction}

Write like a real person at the venue dashing off a quick post, not polished ad copy:
- No rhetorical questions, and skip stock phrases like "don't miss out," "unforgettable experience," or "calling all movie lovers."
- At most one exclamation point total -- plain periods are fine and often better.
- Skip em dashes; use a comma or start a new sentence instead.
- Be concrete (the actual title, venue, date, price) rather than leaning on generic hype words like "incredible" or "amazing."
- Keep it a little understated. It should read like something a person typed, not something generated.

Return ONLY the caption text, no explanation, no markdown, no quotes around it.`;

    const aiResponse = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': globalConfig.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!aiResponse.ok) {
      await userPool.end();
      return res.status(502).json({ success: false, message: `Claude API error: ${aiResponse.status}` });
    }
    const aiData = await aiResponse.json();
    const caption = aiData.content?.[0]?.text?.trim();
    if (!caption) {
      await userPool.end();
      return res.status(502).json({ success: false, message: 'Claude returned an empty response' });
    }

    const newContent = { ...(post.PostContent || {}), caption, aiRegenerated: true };
    await userPool.query(
      `UPDATE "MarketingPost" SET "PostContent" = $2, "UpdatedDate" = CURRENT_TIMESTAMP WHERE "ID" = $1`,
      [post.ID, JSON.stringify(newContent)]
    );
    await userPool.end();
    return res.json({ success: true, caption });
  } catch (error) {
    console.error('Error regenerating caption:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error regenerating caption' });
  }
});

// Resolves a Square item's existing catalog image (the same poster used
// everywhere else) to a URL, so marketing posts get an image automatically
// without the admin having to attach one by hand. Returns null on any
// failure -- a missing image shouldn't break caption generation or sending.
async function resolveItemImageUrl(accessToken, item) {
  const imageId = item.item_data?.image_ids?.[0];
  if (!imageId) return null;
  try {
    const response = await squareApi.squareFetch(accessToken, `/v2/catalog/object/${imageId}`);
    if (!response.ok) return null;
    const data = await response.json();
    return data.object?.image_data?.url || null;
  } catch (error) {
    console.error('Error resolving item image:', error);
    return null;
  }
}

// ---- MARKETING POST IMAGES ----
// A post can carry up to 10 images (Marketing Posts -> Edit, 2026-12-11):
// PostContent.imageUrls in order, with imageUrl kept = the first so every
// older reader keeps working. Same rule as marketingEngine's postImageUrls.
const MAX_MARKETING_POST_IMAGES = 10;
function marketingPostImageUrls(content) {
  const list = Array.isArray(content?.imageUrls)
    ? content.imageUrls.filter(url => typeof url === 'string' && url)
    : [];
  if (list.length) return list.slice(0, MAX_MARKETING_POST_IMAGES);
  return content?.imageUrl ? [content.imageUrl] : [];
}

// Where this post's uploaded images live: uploadPosterToS3 names them
// movie-posters/marketing_post_<ID>_<time>_<n>_poster.<ext> in the venue's
// bucket. An edit may only keep the post's current images or use ones
// uploaded for this post, so nobody can point a post at any other address.
function marketingPostUploadPrefix(clientId, postId) {
  const bucketName = globalConfig.S3_BUCKET_PREFIX + clientId.toLowerCase();
  return `https://${bucketName}.s3.${globalConfig.AWS_REGION}.amazonaws.com/movie-posters/marketing_post_${postId}_`;
}

async function loadEditableMarketingPost(userPool, postId) {
  const postResult = await userPool.query(`SELECT * FROM "MarketingPost" WHERE "ID" = $1`, [postId]);
  if (postResult.rows.length === 0) return { status: 404, message: 'Post not found' };
  const post = postResult.rows[0];
  if (post.Status !== 'draft' && post.Status !== 'approved') {
    return { status: 400, message: 'Only draft or approved posts can be edited' };
  }
  return { post };
}

// Uploads one image for a post (the Edit box sends them one at a time, each
// well under Lambda's 6 MB request limit) and returns its address; nothing
// changes on the post until the edit is saved with it in imageUrls.
app.post('/api/marketing/posts/:postId/images', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { imageDataUrl } = req.body || {};
  if (typeof imageDataUrl !== 'string' || !/^data:image\/[\w.+-]+;base64,/.test(imageDataUrl)) {
    return res.status(400).json({ success: false, message: 'Choose an image file.' });
  }
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const loaded = await loadEditableMarketingPost(userPool, req.params.postId);
    await userPool.end();
    userPool = null;
    if (!loaded.post) return res.status(loaded.status).json({ success: false, message: loaded.message });
    const imageUrl = await uploadPosterToS3(
      { dataUrl: imageDataUrl, filename: `marketing-post-${loaded.post.ID}-${Date.now()}-${crypto.randomInt(1000, 10000)}`, square: false },
      req.user.dbName
    );
    return res.json({ success: true, imageUrl });
  } catch (error) {
    console.error('Error uploading marketing post image:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: "Couldn't upload that image. Try a JPEG or PNG." });
  }
});
// ---- END MARKETING POST IMAGES ----

// ---- MARKETING POST VIDEO ----
// One video per post (Marketing Posts -> Edit, 2026-12-11). Videos are far
// over Lambda's 6 MB request limit, so the browser uploads straight to the
// venue bucket with a presigned POST that S3 itself holds to the type and
// size; the file lands in the public movie-posters/ folder (Meta and TikTok
// fetch it from there) as movie-posters/marketing_post_<ID>_<time>_<n>_video.<ext>.
// Nothing changes on the post until the edit is saved with its videoUrl.
// 300 MB is Instagram's Reel limit, the smallest of the three platforms.
// PostContent: videoUrl, videoStillUrl (a frame the browser grabbed,
// uploaded through the images route; email shows it), videoPosition (place
// among the images), videoDurationSec/videoWidth/videoHeight (for the page).
// Facebook and TikTok posts hold images OR the video, never both.
const MARKETING_VIDEO_MAX_BYTES = 300 * 1024 * 1024;
const MARKETING_VIDEO_TYPES = { 'video/mp4': 'mp4', 'video/quicktime': 'mov' };
const MARKETING_VIDEO_ONE_KIND_CHANNELS = new Set(['facebook', 'tiktok']);

function marketingPostVideoPattern(clientId, postId) {
  const prefix = marketingPostUploadPrefix(clientId, postId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${prefix}\\d+_\\d+_video\\.(mp4|mov)$`);
}

function createPresignedPostAsync(params) {
  return new Promise((resolve, reject) => {
    s3.createPresignedPost(params, (error, data) => (error ? reject(error) : resolve(data)));
  });
}

app.post('/api/marketing/posts/:postId/video-upload', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { contentType, size } = req.body || {};
  const extension = MARKETING_VIDEO_TYPES[contentType];
  if (!extension) {
    return res.status(400).json({ success: false, message: 'Choose an MP4 or MOV video.' });
  }
  if (!Number.isInteger(size) || size <= 0 || size > MARKETING_VIDEO_MAX_BYTES) {
    return res.status(400).json({ success: false, message: 'A video can be up to 300 MB.' });
  }
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const loaded = await loadEditableMarketingPost(userPool, req.params.postId);
    await userPool.end();
    userPool = null;
    if (!loaded.post) return res.status(loaded.status).json({ success: false, message: loaded.message });
    const bucketName = globalConfig.S3_BUCKET_PREFIX + req.user.dbName.toLowerCase();
    const key = `movie-posters/marketing_post_${loaded.post.ID}_${Date.now()}_${crypto.randomInt(1000, 10000)}_video.${extension}`;
    const presigned = await createPresignedPostAsync({
      Bucket: bucketName,
      Fields: { key, 'Content-Type': contentType },
      Conditions: [['content-length-range', 1, MARKETING_VIDEO_MAX_BYTES], ['eq', '$Content-Type', contentType]],
      Expires: 900
    });
    return res.json({
      success: true,
      upload: { url: presigned.url, fields: presigned.fields },
      videoUrl: `https://${bucketName}.s3.${globalConfig.AWS_REGION}.amazonaws.com/${key}`
    });
  } catch (error) {
    console.error('Error preparing marketing post video upload:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: "Couldn't start the video upload. Try again." });
  }
});

// Applies the video fields of an edit to newContent. Returns an error
// message for a 400, or null.
async function applyMarketingPostVideoEdit(newContent, post, body, clientId) {
  const { videoUrl, videoStillUrl, videoPosition, videoDurationSec, videoWidth, videoHeight } = body;
  if (videoUrl === undefined) return null;
  const VIDEO_KEYS = ['videoUrl', 'videoStillUrl', 'videoPosition', 'videoDurationSec', 'videoWidth', 'videoHeight'];
  if (videoUrl === null || videoUrl === '') {
    for (const key of VIDEO_KEYS) delete newContent[key];
    return null;
  }
  if (typeof videoUrl !== 'string') return 'That video is not part of this post. Add it again.';
  const current = post.PostContent || {};
  if (videoUrl !== current.videoUrl) {
    if (!marketingPostVideoPattern(clientId, post.ID).test(videoUrl)) return 'That video is not part of this post. Add it again.';
    const bucketName = globalConfig.S3_BUCKET_PREFIX + clientId.toLowerCase();
    const key = decodeURIComponent(new URL(videoUrl).pathname.slice(1));
    try {
      const head = await s3.headObject({ Bucket: bucketName, Key: key }).promise();
      if (!head.ContentLength || head.ContentLength > MARKETING_VIDEO_MAX_BYTES) return "The video didn't finish uploading. Add it again.";
    } catch (error) {
      return "The video didn't finish uploading. Add it again.";
    }
  }
  let still = null;
  if (typeof videoStillUrl === 'string' && videoStillUrl) {
    if (videoStillUrl !== current.videoStillUrl && !videoStillUrl.startsWith(marketingPostUploadPrefix(clientId, post.ID))) {
      return 'That video picture is not part of this post. Add the video again.';
    }
    still = videoStillUrl;
  } else if (videoUrl === current.videoUrl && videoStillUrl === undefined) {
    still = current.videoStillUrl || null;
  }
  for (const key of VIDEO_KEYS) delete newContent[key];
  newContent.videoUrl = videoUrl;
  if (still) newContent.videoStillUrl = still;
  const imageCount = marketingPostImageUrls(newContent).length;
  const position = Number.isInteger(videoPosition) ? videoPosition : (Number.isInteger(current.videoPosition) ? current.videoPosition : 0);
  newContent.videoPosition = Math.min(Math.max(position, 0), imageCount);
  const keep = (value, prior) => {
    const n = value === undefined ? prior : value;
    return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : undefined;
  };
  const sameVideo = videoUrl === current.videoUrl;
  const duration = keep(videoDurationSec, sameVideo ? current.videoDurationSec : undefined);
  const width = keep(videoWidth, sameVideo ? current.videoWidth : undefined);
  const height = keep(videoHeight, sameVideo ? current.videoHeight : undefined);
  if (duration) newContent.videoDurationSec = duration;
  if (width) newContent.videoWidth = Math.round(width);
  if (height) newContent.videoHeight = Math.round(height);
  return null;
}

// The rules every saved post must meet once images and video are combined.
function marketingPostMediaProblem(content, channel) {
  const images = marketingPostImageUrls(content).length;
  const hasVideo = typeof content.videoUrl === 'string' && !!content.videoUrl;
  if (hasVideo && images && MARKETING_VIDEO_ONE_KIND_CHANNELS.has(channel)) {
    const name = channel === 'tiktok' ? 'TikTok' : 'Facebook';
    return `${name} posts can have images or one video, not both. Remove the images or the video.`;
  }
  if (images + (hasVideo ? 1 : 0) > MAX_MARKETING_POST_IMAGES) {
    return `A post can have up to ${MAX_MARKETING_POST_IMAGES} images and videos together.`;
  }
  return null;
}

// The post's images and video in order, and how email shows them (a video
// = its still linked to the file, plus a Watch button). Mirrors
// marketingEngine's postMedia / emailMediaHtml; keep them in step.
function marketingPostMedia(content) {
  const media = marketingPostImageUrls(content).map(url => ({ type: 'image', url }));
  if (typeof content?.videoUrl === 'string' && content.videoUrl) {
    const wanted = Number.isInteger(content.videoPosition) ? content.videoPosition : 0;
    media.splice(Math.min(Math.max(wanted, 0), media.length), 0, {
      type: 'video', url: content.videoUrl, stillUrl: typeof content.videoStillUrl === 'string' && content.videoStillUrl ? content.videoStillUrl : null
    });
  }
  return media.slice(0, MAX_MARKETING_POST_IMAGES);
}

function marketingEmailMediaHtml(media) {
  const attr = (str) => String(str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return media.map(entry => {
    if (entry.type !== 'video') {
      return `<img src="${attr(entry.url)}" alt="" style="display:block;max-width:100%;border-radius:8px;margin-bottom:16px;">`;
    }
    const still = entry.stillUrl
      ? `<a href="${attr(entry.url)}"><img src="${attr(entry.stillUrl)}" alt="Watch the video" style="display:block;max-width:100%;border-radius:8px;margin-bottom:8px;"></a>`
      : '';
    return `${still}<p style="margin:0 0 16px;"><a href="${attr(entry.url)}" style="display:inline-block;padding:8px 16px;border-radius:6px;background:#222;color:#fff;text-decoration:none;">&#9654; Watch the video</a></p>`;
  }).join('');
}
// ---- END MARKETING POST VIDEO ----

// Edit a post's caption and/or image before it's sent. Restricted to
// draft/approved -- editing something already sent doesn't make sense.
// imageDataUrl (base64, from a file input) is optional; when provided it's
// normalized + uploaded the same way movie posters are elsewhere
// (uploadPosterToS3 -> normalizePosterImage), replacing PostContent.imageUrl.
// imageUrls (array, in order, max 10) replaces the post's images; each must
// be one the post already has or one uploaded for it through
// POST /api/marketing/posts/:postId/images. An empty list removes them all.
app.put('/api/marketing/posts/:postId', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { caption, imageDataUrl, imageUrls } = req.body;
  const videoEdit = ['videoUrl', 'videoStillUrl', 'videoPosition'].some(key => req.body[key] !== undefined);

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);

    const postResult = await userPool.query(`SELECT * FROM "MarketingPost" WHERE "ID" = $1`, [req.params.postId]);
    if (postResult.rows.length === 0) {
      await userPool.end();
      return res.status(404).json({ success: false, message: 'Post not found' });
    }
    const post = postResult.rows[0];
    if (post.Status !== 'draft' && post.Status !== 'approved') {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'Only draft or approved posts can be edited' });
    }
    // Instagram/TikTok already has this post's video and is processing it
    // (marketingEngine's two-phase send); changing it now would be lost.
    if (post.PostContent?.instagramPending || post.PostContent?.tiktokPending) {
      await userPool.end();
      return res.status(409).json({ success: false, message: `${post.Channel === 'tiktok' ? 'TikTok' : 'Instagram'} is processing this post's video right now, so it can't be changed. It posts within the hour, or shows under Problems if it can't.` });
    }

    const newContent = { ...(post.PostContent || {}) };
    if (typeof caption === 'string' && caption.trim()) {
      newContent.caption = caption.trim();
    }
    if (imageUrls !== undefined) {
      if (!Array.isArray(imageUrls) || imageUrls.length > MAX_MARKETING_POST_IMAGES || imageUrls.some(url => typeof url !== 'string')) {
        await userPool.end();
        return res.status(400).json({ success: false, message: `A post can have up to ${MAX_MARKETING_POST_IMAGES} images.` });
      }
      const current = new Set(marketingPostImageUrls(post.PostContent));
      const uploadPrefix = marketingPostUploadPrefix(req.user.dbName, post.ID);
      if (imageUrls.some(url => !current.has(url) && !url.startsWith(uploadPrefix))) {
        await userPool.end();
        return res.status(400).json({ success: false, message: 'One of those images is not part of this post. Upload it again.' });
      }
      const unique = [...new Set(imageUrls)];
      if (unique.length) {
        newContent.imageUrls = unique;
        newContent.imageUrl = unique[0];
      } else {
        delete newContent.imageUrls;
        delete newContent.imageUrl;
      }
    } else if (imageDataUrl) {
      newContent.imageUrl = await uploadPosterToS3(
        { dataUrl: imageDataUrl, filename: `marketing-post-${post.ID}`, square: false },
        req.user.dbName
      );
      delete newContent.imageUrls;
    }

    if (videoEdit) {
      const videoProblem = req.body.videoUrl === undefined
        ? 'Send the videoUrl with the other video details.'
        : await applyMarketingPostVideoEdit(newContent, post, req.body, req.user.dbName);
      if (videoProblem) {
        await userPool.end();
        return res.status(400).json({ success: false, message: videoProblem });
      }
    } else if (newContent.videoUrl) {
      // Images changed around a kept video: keep its place in range.
      const imageCount = marketingPostImageUrls(newContent).length;
      newContent.videoPosition = Math.min(Math.max(Number.isInteger(newContent.videoPosition) ? newContent.videoPosition : 0, 0), imageCount);
    }
    const mediaProblem = marketingPostMediaProblem(newContent, post.Channel);
    if (mediaProblem) {
      await userPool.end();
      return res.status(400).json({ success: false, message: mediaProblem });
    }

    await userPool.query(
      `UPDATE "MarketingPost" SET "PostContent" = $2, "UpdatedDate" = CURRENT_TIMESTAMP WHERE "ID" = $1`,
      [post.ID, JSON.stringify(newContent)]
    );
    await userPool.end();
    return res.json({ success: true, postContent: newContent });
  } catch (error) {
    console.error('Error editing marketing post:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error editing marketing post' });
  }
});

// Sent posts are permanent history and can't be deleted; anything else
// (draft/approved/failed/skipped) can be cleaned up.
app.delete('/api/marketing/posts/:postId', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);

    const postResult = await userPool.query(`SELECT "Status" FROM "MarketingPost" WHERE "ID" = $1`, [req.params.postId]);
    if (postResult.rows.length === 0) {
      await userPool.end();
      return res.status(404).json({ success: false, message: 'Post not found' });
    }
    if (postResult.rows[0].Status === 'sent') {
      await userPool.end();
      return res.status(400).json({ success: false, message: "Sent posts can't be deleted -- they're kept as history" });
    }

    await userPool.query(`DELETE FROM "MarketingPost" WHERE "ID" = $1`, [req.params.postId]);
    await userPool.end();
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting marketing post:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error deleting marketing post' });
  }
});

// Human-review gate the design doc always called for but was never built --
// a draft post can't be sent until a person approves it here first.
app.put('/api/marketing/posts/:postId/approve', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `UPDATE "MarketingPost" SET "Status" = 'approved', "UpdatedDate" = CURRENT_TIMESTAMP
       WHERE "ID" = $1 AND "Status" = 'draft' RETURNING "ID"`,
      [req.params.postId]
    );
    await userPool.end();
    if (result.rows.length === 0) {
      return res.status(400).json({ success: false, message: 'Post not found or not in draft status' });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('Error approving marketing post:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error approving marketing post' });
  }
});

// ---- BOX OFFICE REPORTS ----
// Box Office Reports page (box-office-reports.html): the nightly RTS (BDOR)
// CSV and FRG (EBOR) XML for any date or range, built on the spot from the
// same report functions DailyPgQueryAndSftp uses, so staff can send them to a
// distributor who doesn't get the FTP feeds. Nothing is uploaded anywhere;
// the files come back as a .zip (base64 in JSON, like the OMDB poster, so it
// works through the Function URL without binary-response setup). Built live,
// so a refund made after the nightly run shows here but not in the file the
// feeds got that night.
const BOX_OFFICE_MAX_DAYS = 62;

function isReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function reportDatesBetween(from, to) {
  const dates = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

// Builds the RTS CSV (+ FRG XML when EBOR_THEATRE_NO is set) for every
// date from..to with the venue's own report functions. Shared by the page's
// route and the API's /v1/box-office-reports. Needs the venue's config in
// globalConfig (getClientConfiguration). Returns { error: { status, code,
// message } } for a request it can't build, else { from, to, theaterId,
// eborTheatreNo, days, files }.
async function buildBoxOfficeReports(pool, fromValue, toValue) {
  const from = String(fromValue || '');
  const to = String(toValue || from);
  if (!isReportDate(from) || !isReportDate(to)) {
    return { error: { status: 400, code: 'invalid_date', message: 'Pick a start date (and an end date for a range).' } };
  }
  if (to < from) {
    return { error: { status: 400, code: 'invalid_date', message: 'The end date is before the start date.' } };
  }
  const dates = reportDatesBetween(from, to);
  if (dates.length > BOX_OFFICE_MAX_DAYS) {
    return { error: { status: 400, code: 'range_too_long', message: `Pick ${BOX_OFFICE_MAX_DAYS} days or fewer at a time.` } };
  }
  // Same defaults and query as the nightly job.
  const theaterId = globalConfig.THEATER_ID || '00000';
  const theaterName = globalConfig.THEATER_NAME || 'Unknown Theater';
  const eborTheatreNo = globalConfig.EBOR_THEATRE_NO || '';
  const sqlQuery = globalConfig.SQL_QUERY || 'SELECT * FROM get_bdor_grouped_for_date($1, $2, $3)';
  if (!sqlQuery.includes('get_bdor_grouped_for_date')) {
    return { error: { status: 409, code: 'custom_report_query', message: 'This venue’s nightly report uses a custom query, so it can’t be built here.' } };
  }

  const files = [];
  const days = [];
  for (const date of dates) {
    const names = boxOfficeFileNames(date, theaterId, eborTheatreNo);
    const rts = await pool.query(sqlQuery, [theaterId, theaterName, date]);
    files.push({ name: names.rts, content: buildRtsCsv(rts.rows) });
    const day = {
      date,
      rtsFile: names.rts,
      rows: rts.rows.length,
      showtimes: new Set(rts.rows.map(r => `${r['Title']}|${r['Showtime']}|${r['Screen']}`)).size,
      tickets: rts.rows.reduce((sum, r) => sum + Number(r.Sold || 0), 0),
      gross: Number(rts.rows.reduce((sum, r) => sum + Number(r.Gross || 0), 0).toFixed(2)),
      frgFile: null,
      titles: 0
    };
    if (eborTheatreNo) {
      const ebor = await pool.query('SELECT * FROM public.get_ebor_engagements_for_date($1, $2)', [eborTheatreNo, date]);
      files.push({ name: names.frg, content: buildEborXml(ebor.rows, date, eborTheatreNo) });
      day.frgFile = names.frg;
      day.titles = ebor.rows.length;
    }
    days.push(day);
  }
  return { from, to, theaterId, eborTheatreNo, days, files };
}

const boxOfficeZipName = (from, to) => (from === to ? `box-office-${from}.zip` : `box-office-${from}-to-${to}.zip`);

app.get('/api/box-office-reports', requireAuth, requirePermission('edit'), async (req, res) => {
  // Venue-wide totals: a sub-user limited to some events doesn't get them.
  if (hasDataFilter(req)) {
    return res.status(403).json({ success: false, returnStatus: 'failed_forbidden', message: 'Box office reports cover every show, so they aren’t available to logins limited to some events.' });
  }
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    const report = await buildBoxOfficeReports(userPool, req.query.from, req.query.to);
    await userPool.end();
    if (report.error) return res.status(report.error.status).json({ success: false, message: report.error.message });
    const { from, to, theaterId, eborTheatreNo, days, files } = report;
    return res.json({
      success: true, from, to, theaterId, eborTheatreNo: eborTheatreNo || null,
      days, fileName: boxOfficeZipName(from, to), zip: buildZip(files).toString('base64')
    });
  } catch (error) {
    console.error('Error building box office reports:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Couldn’t build the box office reports' });
  }
});
// ---- END BOX OFFICE REPORTS ----

// ---- MARKETING POSTS PAGE ----
// The Posts page (marketing-posts.html): every post, paged, in four tabs --
// drafts to review and approved posts soonest first, sent history and
// problems newest first -- plus approving many drafts at once. Same
// 'marketing' permission as the Marketing page.
const MARKETING_POST_TABS = {
  review:    { statuses: ['draft'],              order: 'ASC' },
  scheduled: { statuses: ['approved'],           order: 'ASC' },
  sent:      { statuses: ['sent'],               order: 'DESC' },
  problems:  { statuses: ['failed', 'skipped'],  order: 'DESC' }
};
const MARKETING_BULK_APPROVE_MAX = 500;
const MARKETING_POST_CHANNELS = ['email', 'facebook', 'instagram', 'tiktok'];

/**
 * Show names for a list of post item IDs: { id: name }. Square first (it
 * still knows archived and deleted items, so old history keeps its names),
 * then the venue's own tickets (venues without Square, like the demo), and
 * the digest gets its own label. IDs found nowhere are left out.
 */
async function marketingItemNames(pool, itemIds) {
  const names = {};
  const ids = [...new Set(itemIds.filter(Boolean))];
  if (ids.includes('digest')) names.digest = 'Weekly Digest';
  let remaining = ids.filter(id => id !== 'digest');

  if (remaining.length && globalConfig.SQUARE_ACCESS_TOKEN) {
    try {
      for (let i = 0; i < remaining.length; i += 1000) {
        const response = await squareApi.squareFetch(globalConfig.SQUARE_ACCESS_TOKEN, '/v2/catalog/batch-retrieve', {
          method: 'POST',
          body: JSON.stringify({ object_ids: remaining.slice(i, i + 1000), include_deleted_objects: true })
        });
        if (!response.ok) throw new Error(`Square catalog batch-retrieve failed: ${response.status}`);
        const data = await response.json();
        for (const obj of data.objects || []) {
          if (obj.item_data?.name) names[obj.id] = obj.item_data.name;
        }
      }
    } catch (error) {
      console.error('Error looking up marketing item names in Square:', error.message);
    }
    remaining = remaining.filter(id => !names[id]);
  }

  if (remaining.length) {
    const result = await pool.query(
      `SELECT "ProductID", max("ProductName") AS "Name" FROM "QRCodeProduct" WHERE "ProductID" = ANY($1) GROUP BY "ProductID"`,
      [remaining]
    );
    for (const row of result.rows) if (row.Name) names[row.ProductID] = row.Name;
  }
  return names;
}

app.get('/api/marketing/posts', requireAuth, requirePermission('marketing'), async (req, res) => {
  const tabName = MARKETING_POST_TABS[req.query.tab] ? req.query.tab : 'review';
  const tab = MARKETING_POST_TABS[tabName];
  const paging = listPaging({ page: req.query.page || 1, pageSize: req.query.pageSize });
  const { item, channel, from, to, search } = req.query;
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');

  const values = [tab.statuses];
  const conditions = [`"Status" = ANY($1)`];
  if (item) { values.push(item); conditions.push(`"SquareItemID" = $${values.length}`); }
  if (MARKETING_POST_CHANNELS.includes(channel)) { values.push(channel); conditions.push(`"Channel" = $${values.length}`); }
  if (isDate(from)) { values.push(from); conditions.push(`"ScheduledFor" >= $${values.length}::date`); }
  if (isDate(to)) { values.push(to); conditions.push(`"ScheduledFor" < $${values.length}::date + 1`); }
  if (typeof search === 'string' && search.trim()) {
    values.push(`%${search.trim().replace(/[\\%_]/g, '\\$&')}%`);
    conditions.push(`"PostContent"->>'caption' ILIKE $${values.length}`);
  }
  const where = `WHERE ${conditions.join(' AND ')}`;

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);

    const totalResult = await userPool.query(`SELECT count(*)::int AS "Total" FROM "MarketingPost" ${where}`, values);
    const postsResult = await userPool.query(
      `SELECT * FROM "MarketingPost" ${where}
       ORDER BY "ScheduledFor" ${tab.order}, "ID" ${tab.order}
       LIMIT ${paging.pageSize} OFFSET ${paging.offset}`,
      values
    );
    const posts = postsResult.rows;

    const statusResult = await userPool.query(`SELECT "Status", count(*)::int AS "Count" FROM "MarketingPost" GROUP BY "Status"`);
    const byStatus = Object.fromEntries(statusResult.rows.map(r => [r.Status, r.Count]));
    const counts = Object.fromEntries(Object.entries(MARKETING_POST_TABS)
      .map(([name, t]) => [name, t.statuses.reduce((sum, s) => sum + (byStatus[s] || 0), 0)]));

    // Every draft for each show on this page, whatever the filters, so the
    // "Approve all drafts for this show" button can say exactly what it does.
    const itemIds = [...new Set(posts.map(p => p.SquareItemID))];
    const draftCounts = {};
    if (itemIds.length) {
      const draftResult = await userPool.query(
        `SELECT "SquareItemID", "Channel", count(*)::int AS "Count" FROM "MarketingPost"
         WHERE "Status" = 'draft' AND "SquareItemID" = ANY($1) GROUP BY "SquareItemID", "Channel"`,
        [itemIds]
      );
      for (const row of draftResult.rows) {
        const entry = draftCounts[row.SquareItemID] || (draftCounts[row.SquareItemID] = { total: 0, byChannel: {} });
        entry.total += row.Count;
        entry.byChannel[row.Channel] = row.Count;
      }
    }

    const itemNames = await marketingItemNames(userPool, itemIds);
    await userPool.end();
    return res.json({
      success: true, tab: tabName, posts,
      total: totalResult.rows[0].Total, page: paging.page, pageSize: paging.pageSize,
      counts, draftCounts, itemNames
    });
  } catch (error) {
    console.error('Error listing marketing posts:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error listing marketing posts' });
  }
});

// The shows that have posts, for the page's show filter.
app.get('/api/marketing/posts/items', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    const result = await userPool.query(
      `SELECT "SquareItemID", count(*)::int AS "Posts" FROM "MarketingPost" GROUP BY "SquareItemID"`
    );
    const names = await marketingItemNames(userPool, result.rows.map(r => r.SquareItemID));
    await userPool.end();
    const items = result.rows
      .map(r => ({ id: r.SquareItemID, name: names[r.SquareItemID] || r.SquareItemID, posts: r.Posts }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return res.json({ success: true, items });
  } catch (error) {
    console.error('Error listing marketing post items:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error listing marketing post items' });
  }
});

// Approve many drafts at once: { postIds: [...] } or { squareItemId } (every
// draft for that show). Only drafts change, exactly as the one-post approve.
app.post('/api/marketing/posts/approve', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { postIds, squareItemId } = req.body || {};
  let condition, value;
  if (Array.isArray(postIds)) {
    const ids = [...new Set(postIds.map(Number))];
    if (!ids.length || ids.length > MARKETING_BULK_APPROVE_MAX || !ids.every(id => Number.isInteger(id) && id > 0)) {
      return res.status(400).json({ success: false, message: `Choose between 1 and ${MARKETING_BULK_APPROVE_MAX} posts to approve.` });
    }
    condition = `"ID" = ANY($1)`;
    value = ids;
  } else if (typeof squareItemId === 'string' && squareItemId.trim()) {
    condition = `"SquareItemID" = $1`;
    value = squareItemId.trim();
  } else {
    return res.status(400).json({ success: false, message: 'Send postIds or squareItemId.' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `UPDATE "MarketingPost" SET "Status" = 'approved', "UpdatedDate" = CURRENT_TIMESTAMP
       WHERE ${condition} AND "Status" = 'draft' RETURNING "ID"`,
      [value]
    );
    await userPool.end();
    return res.json({ success: true, approved: result.rows.length, ids: result.rows.map(r => r.ID) });
  } catch (error) {
    console.error('Error bulk-approving marketing posts:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error approving marketing posts' });
  }
});
// ---- END MARKETING POSTS PAGE ----

// Manual, on-demand real send for one approved post -- email only for now
// (Facebook/Instagram/TikTok real sending is Phase 6, not built). Reuses
// sendEmailWithMultipleAttachments (AWS SES v2 + mailcomposer), the exact
// function that already sends real ticket-confirmation emails, so no new
// dependency or Lambda layer change is needed. One email per active
// MarketingEmailContact, each with its own working unsubscribe link.
app.post('/api/marketing/posts/:postId/send-now', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const clientConfig = await getClientConfiguration(userPool, req.user.dbName);

    const postResult = await userPool.query(`SELECT * FROM "MarketingPost" WHERE "ID" = $1`, [req.params.postId]);
    if (postResult.rows.length === 0) {
      await userPool.end();
      return res.status(404).json({ success: false, message: 'Post not found' });
    }
    const post = postResult.rows[0];

    if (post.Channel !== 'email') {
      await userPool.end();
      return res.status(400).json({ success: false, message: `Sending for ${post.Channel} isn't built yet -- only email is wired up so far.` });
    }
    if (post.Status !== 'approved') {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'Only approved posts can be sent. Approve it first.' });
    }
    // Digest posts round up every active item, not just one -- there's no
    // single Square item to re-check or name here, unlike a campaign post.
    const isDigest = post.PostType === 'digest';
    let item = null;

    if (!isDigest) {
      if (!clientConfig.SQUARE_ACCESS_TOKEN) {
        await userPool.end();
        return res.status(500).json({ success: false, message: 'Square API not configured' });
      }

      // Re-check the source item is still active before firing, same safety
      // net the automatic poller uses (marketingEngine/src/index.mjs
      // sendDuePosts) -- a schedule can outlive the showtime it was built for.
      const itemResponse = await squareApi.squareFetch(clientConfig.SQUARE_ACCESS_TOKEN, `/v2/catalog/object/${post.SquareItemID}`);
      if (!itemResponse.ok) {
        await userPool.end();
        return res.status(502).json({ success: false, message: 'Could not fetch the Square item' });
      }
      const itemData = await itemResponse.json();
      item = itemData.object;
      if (!item || item.is_deleted || item.item_data?.is_archived) {
        await userPool.query(
          `UPDATE "MarketingPost" SET "Status" = 'skipped', "FailureReason" = $2, "UpdatedDate" = CURRENT_TIMESTAMP WHERE "ID" = $1`,
          [post.ID, 'Source item no longer active in Square']
        );
        await userPool.end();
        return res.status(400).json({ success: false, message: 'This item is no longer active in Square -- post marked skipped.' });
      }
    }

    const contactsResult = await userPool.query(
      `SELECT "Email", "UnsubscribeToken" FROM "MarketingEmailContact" WHERE "Status" = 'active'`
    );
    const contacts = contactsResult.rows;
    if (contacts.length === 0) {
      await userPool.end();
      return res.status(400).json({ success: false, message: 'No active email contacts to send to.' });
    }

    const caption = post.PostContent?.caption || '';
    const venueName = clientConfig.WEB_HEADER_COMPANY || 'IndieTix';
    const subject = isDigest ? `This week at ${venueName}` : `${item.item_data?.name || '(untitled)'} at ${venueName}`;
    const sender = clientConfig.SENDER_EMAIL;
    const baseUrl = clientConfig.STATIC_WEBSITE_URL;

    // PostContent.imageUrl wins if the admin attached/edited one (always
    // true for a digest -- the composed background+text image is set at
    // generation time); otherwise fall back to the Square item's own
    // catalog image automatically.
    const storedMedia = marketingPostMedia(post.PostContent);
    const fallbackImage = storedMedia.length ? null : (item ? await resolveItemImageUrl(clientConfig.SQUARE_ACCESS_TOKEN, item) : null);
    const media = storedMedia.length ? storedMedia : (fallbackImage ? [{ type: 'image', url: fallbackImage }] : []);
    const imageUrl = media.find(entry => entry.type === 'image')?.url || null;
    const video = media.find(entry => entry.type === 'video');
    const escapeForHtml = (str) => (str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    let successCount = 0;
    const failures = [];
    for (const contact of contacts) {
      try {
        const unsubscribeUrl = baseUrl
          ? `${baseUrl}/email-unsubscribe.html?token=${contact.UnsubscribeToken}&client=${req.user.dbName}`
          : null;
        const body = `${caption}${video ? `\n\nWatch the video: ${video.url}` : ''}${unsubscribeUrl ? `\n\n---\nDon't want these emails? Unsubscribe: ${unsubscribeUrl}` : ''}`;
        const html = `
          ${marketingEmailMediaHtml(media)}
          <p style="font-size:16px;line-height:1.5;white-space:pre-wrap;">${escapeForHtml(caption)}</p>
          ${unsubscribeUrl ? `<hr style="margin:24px 0;border:none;border-top:1px solid #ddd;"><p style="font-size:12px;color:#888;"><a href="${unsubscribeUrl}">Unsubscribe</a> from these emails.</p>` : ''}
        `;
        await sendEmailWithMultipleAttachments(sender, contact.Email, subject, body, [], html);
        successCount++;
      } catch (sendError) {
        console.error(`Error sending marketing email to ${contact.Email}:`, sendError);
        failures.push(contact.Email);
      }
    }

    const sentContent = {
      ...(post.PostContent || {}),
      imageUrl,
      sentAt: new Date().toISOString(),
      recipientCount: successCount,
      failedRecipients: failures
    };
    const finalStatus = successCount > 0 ? 'sent' : 'failed';
    await userPool.query(
      `UPDATE "MarketingPost" SET "Status" = $2, "PostContent" = $3, "FailureReason" = $4, "UpdatedDate" = CURRENT_TIMESTAMP WHERE "ID" = $1`,
      [post.ID, finalStatus, JSON.stringify(sentContent), failures.length > 0 ? `Failed for: ${failures.join(', ')}` : null]
    );

    await userPool.end();
    return res.json({ success: true, sent: successCount, failed: failures.length });
  } catch (error) {
    console.error('Error sending marketing post:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error sending marketing post' });
  }
});

app.put('/api/marketing/digest-settings', requireAuth, requirePermission('marketing'), async (req, res) => {
  const patch = {};
  DIGEST_CONFIG_KEYS.forEach(key => {
    if (req.body[key] !== undefined) patch[key] = req.body[key];
  });
  if (Object.keys(patch).length === 0 && !req.body.backgroundImageDataUrl) {
    return res.status(400).json({ success: false, message: 'No recognized digest settings provided' });
  }

  let userPool;
  try {
    // backgroundImageDataUrl is handled separately from the rest of the
    // patch -- it needs the sharp normalize/upload round-trip, not a
    // straight JSON merge.
    if (req.body.backgroundImageDataUrl) {
      patch.DIGEST_BACKGROUND_IMAGE_URL = await uploadDigestBackgroundToS3(
        { dataUrl: req.body.backgroundImageDataUrl },
        req.user.dbName
      );
    }

    userPool = await createDbConnection(req.user.dbName);
    await userPool.query(
      `UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb, "updatedDate" = CURRENT_TIMESTAMP`,
      [JSON.stringify(patch)]
    );
    await userPool.end();
    return res.json({ success: true, backgroundImageUrl: patch.DIGEST_BACKGROUND_IMAGE_URL });
  } catch (error) {
    console.error('Error saving digest settings:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error saving digest settings' });
  }
});

// ---- CUSTOM SCHEDULE PRESETS ----
// Staff-defined, reusable across every item/channel for this client.
// Stored the same way Digest Settings are -- one JSON key in
// Client.configuration, not a new table -- so no schema/migration is
// needed. Complements the hardcoded built-in presets in marketing.js
// (Standard 4-week ramp, etc.); together they cover the Marquee Engine
// design doc's "Phase builder + presets" decision.
function isValidPresetOffsets(offsets) {
  return Array.isArray(offsets) && offsets.length > 0 && offsets.every(o =>
    o && typeof o.daysFromAnchor === 'number' && typeof o.time === 'string' && /^\d{2}:\d{2}$/.test(o.time)
  );
}

app.get('/api/marketing/custom-presets', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);
    await userPool.end();
    return res.json({
      success: true,
      presets: Array.isArray(globalConfig.MARKETING_SCHEDULE_PRESETS) ? globalConfig.MARKETING_SCHEDULE_PRESETS : []
    });
  } catch (error) {
    console.error('Error fetching custom schedule presets:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching custom schedule presets' });
  }
});

app.post('/api/marketing/custom-presets', requireAuth, requirePermission('marketing'), async (req, res) => {
  const name = (req.body.name || '').trim();
  const offsets = req.body.offsets;

  if (!name || name.length > 60) {
    return res.status(400).json({ success: false, message: 'Preset name is required (max 60 characters)' });
  }
  if (!isValidPresetOffsets(offsets)) {
    return res.status(400).json({ success: false, message: 'offsets must be a non-empty array of { daysFromAnchor: number, time: "HH:MM" }' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);

    const existing = Array.isArray(globalConfig.MARKETING_SCHEDULE_PRESETS) ? globalConfig.MARKETING_SCHEDULE_PRESETS : [];
    // Upsert by name (case-insensitive) so re-saving under the same name
    // overwrites rather than duplicating.
    const updated = [
      ...existing.filter(p => (p.name || '').toLowerCase() !== name.toLowerCase()),
      { name, offsets }
    ].sort((a, b) => a.name.localeCompare(b.name));

    await userPool.query(
      `UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb, "updatedDate" = CURRENT_TIMESTAMP`,
      [JSON.stringify({ MARKETING_SCHEDULE_PRESETS: updated })]
    );
    await userPool.end();
    return res.json({ success: true, presets: updated });
  } catch (error) {
    console.error('Error saving custom schedule preset:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error saving custom schedule preset' });
  }
});

// Name passed as a query param (not a route param) so preset names with
// slashes or other path-unfriendly characters don't need special routing.
app.delete('/api/marketing/custom-presets', requireAuth, requirePermission('marketing'), async (req, res) => {
  const name = (req.query.name || '').trim();
  if (!name) {
    return res.status(400).json({ success: false, message: 'name query parameter is required' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await getClientConfiguration(userPool, req.user.dbName);

    const existing = Array.isArray(globalConfig.MARKETING_SCHEDULE_PRESETS) ? globalConfig.MARKETING_SCHEDULE_PRESETS : [];
    const updated = existing.filter(p => (p.name || '').toLowerCase() !== name.toLowerCase());

    await userPool.query(
      `UPDATE "Client" SET "configuration" = "configuration"::jsonb || $1::jsonb, "updatedDate" = CURRENT_TIMESTAMP`,
      [JSON.stringify({ MARKETING_SCHEDULE_PRESETS: updated })]
    );
    await userPool.end();
    return res.json({ success: true, presets: updated });
  } catch (error) {
    console.error('Error deleting custom schedule preset:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error deleting custom schedule preset' });
  }
});
// ---- end CUSTOM SCHEDULE PRESETS ----

// ---- ADMIN EMAIL CONTACT LIST ----
// Staff-facing counterpart to the public self-signup/unsubscribe routes
// below (email-signup.html / email-unsubscribe.html) -- same
// MarketingEmailContact table, but authenticated and with a hard delete
// available, since this table is deliberately not audit/append-only
// shaped (see its CREATE TABLE comment in clientSetup-Teardown).
app.get('/api/marketing/email-contacts', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `SELECT "ID", "Email", "Status", "CreatedDate" FROM "MarketingEmailContact" ORDER BY "CreatedDate" DESC`
    );
    await userPool.end();
    return res.json({ success: true, contacts: result.rows });
  } catch (error) {
    console.error('Error fetching email contacts:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error fetching email contacts' });
  }
});

// Admin-entered equivalent of /api/public/email-signup -- same
// upsert-or-reactivate semantics, just authenticated and without needing
// a ?client= param (the JWT already carries dbName).
app.post('/api/marketing/email-contacts', requireAuth, requirePermission('marketing'), async (req, res) => {
  const normalizedEmail = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ success: false, message: 'A valid email address is required' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);

    const existing = await userPool.query(
      `SELECT "ID" FROM "MarketingEmailContact" WHERE "Email" = $1`,
      [normalizedEmail]
    );

    let contact;
    if (existing.rows.length > 0) {
      const result = await userPool.query(
        `UPDATE "MarketingEmailContact" SET "Status" = 'active' WHERE "ID" = $1
         RETURNING "ID", "Email", "Status", "CreatedDate"`,
        [existing.rows[0].ID]
      );
      contact = result.rows[0];
    } else {
      const unsubscribeToken = crypto.randomBytes(16).toString('base64url');
      const result = await userPool.query(
        `INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken")
         VALUES ($1, 'active', $2)
         RETURNING "ID", "Email", "Status", "CreatedDate"`,
        [normalizedEmail, unsubscribeToken]
      );
      contact = result.rows[0];
    }

    await userPool.end();
    return res.json({ success: true, contact });
  } catch (error) {
    console.error('Error adding email contact:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error adding email contact' });
  }
});

app.put('/api/marketing/email-contacts/:id/status', requireAuth, requirePermission('marketing'), async (req, res) => {
  const { status } = req.body;
  if (status !== 'active' && status !== 'unsubscribed') {
    return res.status(400).json({ success: false, message: 'status must be "active" or "unsubscribed"' });
  }

  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    const result = await userPool.query(
      `UPDATE "MarketingEmailContact" SET "Status" = $1 WHERE "ID" = $2 RETURNING "ID"`,
      [status, req.params.id]
    );
    await userPool.end();
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Contact not found' });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('Error updating email contact status:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error updating email contact status' });
  }
});

app.delete('/api/marketing/email-contacts/:id', requireAuth, requirePermission('marketing'), async (req, res) => {
  let userPool;
  try {
    userPool = await createDbConnection(req.user.dbName);
    await userPool.query(`DELETE FROM "MarketingEmailContact" WHERE "ID" = $1`, [req.params.id]);
    await userPool.end();
    return res.json({ success: true });
  } catch (error) {
    console.error('Error deleting email contact:', error);
    if (userPool) await userPool.end();
    return res.status(500).json({ success: false, message: 'Error deleting email contact' });
  }
});
// ---- end ADMIN EMAIL CONTACT LIST ----
// ---- end MARKETING ENGINE ROUTES ----

// ---- LEGAL PAGES ----
// GET /legal/terms?client=<id> and /legal/privacy?client=<id>: that venue's
// Terms of Service / Privacy Policy, as finished HTML from the shared
// templates (utils/legal.mjs) and the venue's LEGAL_* settings. Public and
// read-only; nothing but those settings reaches the page. deploy.sh
// static-push-legal fetches these with ?links=static (relative links and
// stylesheet, as the static site needs) to publish the plain privacy.html /
// terms.html a 10DLC campaign registers.
app.get('/legal/:page', async (req, res) => {
  const page = String(req.params.page || '').replace(/\.html$/, '');
  if (!LEGAL_PAGES.includes(page)) {
    return res.status(404).type('text/plain').send('Not found');
  }
  const clientId = String(req.query.client || '');
  if (!/^[A-Za-z0-9]+$/.test(clientId)) {
    return res.status(400).type('text/plain').send('Missing or invalid client');
  }
  let clientPool;
  try {
    clientPool = await createClientDbConnection(clientId);
    const config = await getClientConfiguration(clientPool, clientId);
    const query = `?client=${encodeURIComponent(clientId)}`;
    const site = String(config.STATIC_WEBSITE_URL || '').replace(/\/+$/, '');
    const html = req.query.links === 'static'
      ? renderLegalPage(page, config)
      : renderLegalPage(page, config, {
          privacyLink: `privacy${query}`,
          termsLink: `terms${query}`,
          assetBase: site ? `${site}/` : ''
        });
    res.set('Cache-Control', 'public, max-age=300').type('html').send(html);
  } catch (error) {
    console.error(`Legal page ${page} for client ${clientId} failed:`, error.message);
    res.status(404).type('text/plain').send('Unknown venue');
  } finally {
    if (clientPool) await clientPool.end().catch(() => {});
  }
});
// ---- END LEGAL PAGES ----

// ---- PRIVACY REQUESTS ----
// A customer asks what the venue has about them (export) or to be erased
// (redact). Client login only (privacy-requests.html). Redacting replaces
// the personal details and keeps every record, so sales, refunds and
// reports stay correct; see utils/privacy-requests.mjs for what changes
// where. Every export and redaction is logged in "PrivacyRequest" with a
// fingerprint of the person, never their email or phone. The venue is
// the data controller: staff verify who's asking before acting.
async function withPrivacyRequest(req, res, handler) {
  const subject = normalizeSubject(req.body || {});
  if (subject.error) return res.status(400).json({ success: false, message: subject.error });
  let pool;
  try {
    pool = await createClientDbConnection(req.user.dbName);
    return await handler(pool, subject);
  } catch (error) {
    console.error('Privacy request failed:', error.message);
    return res.status(500).json({ success: false, message: 'The privacy request could not be completed' });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
}

function privacyRequestDetails(body = {}) {
  const verification = String(body.verification || '').trim();
  if (verification.length < 5 || verification.length > 500) {
    return { error: 'Say how you confirmed this request came from the person (5 to 500 characters)' };
  }
  const received = String(body.receivedDate || '').trim();
  if (received && !/^\d{4}-\d{2}-\d{2}$/.test(received)) return { error: 'The received date should look like 2026-11-06' };
  return { verification, receivedDate: received || null };
}

async function logPrivacyRequest(db, req, type, subject, details, matches) {
  const result = await db.query(
    `INSERT INTO "PrivacyRequest" ("RequestType", "SubjectFingerprint", "Verification", "RequestedBy", "ReceivedDate", "Matches")
     VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING "ID", "CreatedDate"`,
    [type, subjectFingerprint(req.user.username, subject), details.verification, req.user.username, details.receivedDate, JSON.stringify(matches)]
  );
  return result.rows[0];
}

app.post('/api/privacy/search', requireAuth, requireClientAuth, (req, res) =>
  withPrivacyRequest(req, res, async (pool, subject) => {
    const records = await findSubjectRecords(pool, subject);
    return res.json({ success: true, ...previewRecords(records) });
  })
);

app.post('/api/privacy/export', requireAuth, requireClientAuth, (req, res) => {
  const details = privacyRequestDetails(req.body);
  if (details.error) return res.status(400).json({ success: false, message: details.error });
  return withPrivacyRequest(req, res, async (pool, subject) => {
    const records = await findSubjectRecords(pool, subject);
    const logged = await logPrivacyRequest(pool, req, 'export', subject, details, summarizeRecords(records));
    console.log(`Privacy export #${logged.ID} for ${req.user.username}`);
    return res.json({ success: true, requestId: logged.ID, exportedAt: logged.CreatedDate, data: exportRecords(records) });
  });
});

app.post('/api/privacy/redact', requireAuth, requireClientAuth, (req, res) => {
  const details = privacyRequestDetails(req.body);
  if (details.error) return res.status(400).json({ success: false, message: details.error });
  if (req.body.confirm !== true) return res.status(400).json({ success: false, message: 'Confirm the redaction first' });
  return withPrivacyRequest(req, res, async (pool, subject) => {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const records = await findSubjectRecords(db, subject);
      if (!Object.values(records).some(rows => rows.length)) {
        await db.query('ROLLBACK');
        return res.status(404).json({ success: false, message: 'Nothing matches that email or phone' });
      }
      const result = await redactRecords(db, req.user.username, subject, records);
      const logged = await logPrivacyRequest(db, req, 'redact', subject, details, result);
      await db.query('COMMIT');
      console.log(`Privacy redaction #${logged.ID} for ${req.user.username}: ${JSON.stringify(result)}`);
      return res.json({ success: true, requestId: logged.ID, redacted: result });
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      db.release();
    }
  });
});

app.get('/api/privacy/requests', requireAuth, requireClientAuth, async (req, res) => {
  let pool;
  try {
    pool = await createClientDbConnection(req.user.dbName);
    const result = await pool.query(
      `SELECT "ID", "RequestType", "Verification", "RequestedBy", "ReceivedDate"::text AS "ReceivedDate", "Matches", "CreatedDate"
       FROM "PrivacyRequest" ORDER BY "ID" DESC LIMIT 200`
    );
    return res.json({ success: true, requests: result.rows });
  } catch (error) {
    console.error('Privacy request log failed:', error.message);
    return res.status(500).json({ success: false, message: 'Could not load the privacy request log' });
  } finally {
    if (pool) await pool.end().catch(() => {});
  }
});
// ---- END PRIVACY REQUESTS ----

// ---- PUBLIC EMAIL SIGNUP / UNSUBSCRIBE ROUTES ----
// Same shape as the existing /api/public/opt-in routes above: no JWT,
// client resolved from a ?client= query param via createClientDbConnection
// + getClientConfiguration, same validation regexes. Feeds
// MarketingEmailContact, the admin-curated email list managed from the
// Email List section of marketing.html (see the authenticated
// /api/marketing/email-contacts routes above) and this public signup page.

function isValidClientId(clientId) {
  return typeof clientId === 'string' && /^[A-Za-z0-9]+$/.test(clientId) && !isReservedClientId(clientId);
}

// ---- EMAIL LIST CONFIRMATION ----
// A patron scans a QR code at the box office -> lands on email-signup.html
// -> POSTs here. Nobody is added (or re-added after unsubscribing) until they
// click the link emailed to that address: anyone can type any address, and a
// person who unsubscribed must not be put back by someone else. The link is a
// sealed token (venue + email, 7 days); clicking it again is harmless.
const EMAIL_SIGNUP_PURPOSE = 'email-signup';
const EMAIL_SIGNUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function emailSignupKey(config) {
  const secret = config.PASSWORD_RESET_SECRET || config.JWT_SECRET;
  if (!secret) throw new Error('venue has no PASSWORD_RESET_SECRET or JWT_SECRET');
  return crypto.createHash('sha256').update(`indietix-email-signup:${secret}`).digest();
}

app.post('/api/public/email-signup', async (req, res) => {
  const { client: clientId, email } = req.body;

  if (!isValidClientId(clientId)) {
    return res.status(400).json({ success: false, message: 'Invalid client' });
  }
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalizedEmail || normalizedEmail.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ success: false, message: 'A valid email address is required' });
  }

  let clientPool;
  try {
    clientPool = await createClientDbConnection(clientId);
    const clientConfig = await getClientConfiguration(clientPool, clientId);
    const venueName = clientConfig.WEB_HEADER_COMPANY || null;

    const existing = await clientPool.query(
      `SELECT "Status" FROM "MarketingEmailContact" WHERE "Email" = $1`,
      [normalizedEmail]
    );
    await clientPool.end();
    clientPool = null;

    // Already on the list: nothing to confirm. Same answer either way, so
    // the page doesn't reveal who is on the list.
    if (existing.rows[0]?.Status !== 'active') {
      const token = sealToken({ p: EMAIL_SIGNUP_PURPOSE, c: clientId, e: normalizedEmail }, emailSignupKey(clientConfig), EMAIL_SIGNUP_TTL_MS);
      const link = `${clientConfig.STATIC_WEBSITE_URL}/email-signup.html?client=${encodeURIComponent(clientId)}&confirm=${encodeURIComponent(token)}`;
      const name = venueName || 'the venue';
      await sendEmailWithMultipleAttachments(
        clientConfig.SENDER_EMAIL || clientConfig.EMAIL_FROM || 'noreply@indietix.net',
        normalizedEmail,
        `Confirm your email for ${name}`,
        `Hello,\n\nSomeone (hopefully you) asked to get show updates from ${name} at this address. To confirm, open this link:\n\n${link}\n\nIf this wasn't you, ignore this email and you won't be added.\n`,
        []
      );
    }
    return res.json({ success: true, confirmationSent: true, venueName });
  } catch (error) {
    console.error('Error handling email signup:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});

// The link from that email: adds the address, or re-activates it.
app.post('/api/public/email-signup/confirm', async (req, res) => {
  const { client: clientId, token } = req.body || {};
  if (!isValidClientId(clientId) || typeof token !== 'string' || token.length > 1000) {
    return res.status(400).json({ success: false, message: 'That confirmation link is not valid.' });
  }
  let clientPool;
  try {
    clientPool = await createClientDbConnection(clientId);
    const clientConfig = await getClientConfiguration(clientPool, clientId);
    const payload = openToken(token, emailSignupKey(clientConfig), EMAIL_SIGNUP_PURPOSE);
    if (!payload || payload.c !== clientId || typeof payload.e !== 'string') {
      await clientPool.end();
      return res.status(400).json({ success: false, message: 'That confirmation link is not valid or has expired. Sign up again to get a new one.' });
    }
    await clientPool.query(
      `INSERT INTO "MarketingEmailContact" ("Email", "Status", "UnsubscribeToken")
       VALUES ($1, 'active', $2)
       ON CONFLICT ("Email") DO UPDATE SET "Status" = 'active'`,
      [payload.e, crypto.randomBytes(16).toString('base64url')]
    );
    await clientPool.end();
    return res.json({ success: true, venueName: clientConfig.WEB_HEADER_COMPANY || null });
  } catch (error) {
    console.error('Error confirming email signup:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});
// ---- END EMAIL LIST CONFIRMATION ----

// One-click unsubscribe, reached from an email footer link. A GET with a
// side effect is intentional here -- CAN-SPAM requires unsubscribing to be
// a single click, not a login/confirm flow, and flipping Status is
// idempotent so a re-click or link-scanner hitting it twice is harmless.
app.get('/api/public/email-unsubscribe', async (req, res) => {
  const { token, client: clientId } = req.query;

  if (!isValidClientId(clientId)) {
    return res.status(400).json({ success: false, message: 'Invalid client' });
  }
  if (!token || !/^[A-Za-z0-9_-]+$/.test(token) || token.length > 32) {
    return res.status(400).json({ success: false, message: 'Invalid token' });
  }

  let clientPool;
  try {
    clientPool = await createClientDbConnection(clientId);
    await getClientConfiguration(clientPool, clientId);

    const result = await clientPool.query(
      `UPDATE "MarketingEmailContact" SET "Status" = 'unsubscribed'
       WHERE "UnsubscribeToken" = $1
       RETURNING "Email"`,
      [token]
    );
    await clientPool.end();

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'That unsubscribe link is no longer valid.' });
    }
    return res.json({ success: true, message: 'You have been unsubscribed.' });
  } catch (error) {
    console.error('Error handling email unsubscribe:', error);
    if (clientPool) await clientPool.end();
    return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
  }
});
// ---- end PUBLIC EMAIL SIGNUP / UNSUBSCRIBE ROUTES ----

// =============================================================================
// ---- PUBLIC API v1 ----
// =============================================================================
// A small, stable, versioned API a venue can hand to the tools around it
// (third-party door scanners, promoter dashboards, the venue's website, BI).
// Read-mostly; check-in is the only write. Selling stays in Square.
// Spec: openapi.yaml (src/public/openapi.yaml). Proposal: API_V1_PROPOSAL.md.
//
// Contract rules (don't break within /v1):
// - Auth: `Authorization: Bearer itk_<clientId>_<secret>`. The clientId in the
//   key picks the venue's database (same job ?client= does for the public
//   opt-in page), so there is no shared key-lookup table. Only the key's
//   SHA-256 is stored, per venue, in "ApiKey".
// - Success: { data, next_cursor? }. Failure: { error: { code, message } }
//   with a real HTTP status. Never 200-with-a-failure-in-the-body.
// - Times are ISO 8601. ProductDate/ExpirationDate are venue wall-clock
//   (Chicago by convention) and go out WITH their offset; CreatedDate /
//   LastEditedDate are DB-server UTC and go out with 'Z'.
// - Buyer contact info (name/email/phone) only with the 'orders:pii' scope.
// - API keys can only check in real tickets, never skeleton keys.

const V1_SCOPES = ['showtimes:read', 'tickets:read', 'orders:read', 'orders:pii', 'reports:read', 'box-office:read', 'checkin:write'];
const V1_RATE_LIMIT_PER_MINUTE = 120;
const V1_PAGE_DEFAULT = 50;
const V1_PAGE_MAX = 200;

const v1Error = (res, status, code, message) =>
  res.status(status).json({ error: { code, message } });

const venueTz = () => globalConfig.VENUE_TIMEZONE || VENUE_TZ_FALLBACK;

// Minutes east of UTC for `tz` at instant `date`, e.g. -300 for CDT.
function tzOffsetMinutes(tz, date) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
    .formatToParts(date).find(p => p.type === 'timeZoneName')?.value || 'GMT';
  const m = name.match(/GMT([+-])(\d{2}):(\d{2})/);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}

// 'YYYY-MM-DDTHH:MM:SS' venue wall-clock -> ISO 8601 with that moment's offset.
function wallClockToIso(wall, tz = venueTz()) {
  if (!wall) return null;
  const m = String(wall).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s = '00'] = m;
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  let offset = tzOffsetMinutes(tz, new Date(asUtc));
  offset = tzOffsetMinutes(tz, new Date(asUtc - offset * 60000)); // settle DST edges
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${y}-${mo}-${d}T${h}:${mi}:${s}${sign}${hh}:${mm}`;
}

// 'YYYY-MM-DDTHH:MM:SS' DB-server UTC -> 'YYYY-MM-DDTHH:MM:SSZ'.
const utcWallToIso = (wall) => (wall ? `${String(wall).slice(0, 19)}Z` : null);

const isYmd = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

// SQL fragment rendering a timestamp column as 'YYYY-MM-DDTHH:MM:SS' text, so
// pg never converts it through the Node process's local timezone.
const tsText = (col) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

function v1Limit(req) {
  const n = parseInt(req.query.limit, 10);
  if (!Number.isFinite(n) || n < 1) return V1_PAGE_DEFAULT;
  return Math.min(n, V1_PAGE_MAX);
}

function v1Cursor(req) {
  if (req.query.cursor === undefined) return 0;
  const n = parseInt(req.query.cursor, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const hasScope = (req, scope) => req.apiKey.scopes.includes(scope);

// ---- v1 auth: API key -> venue database ----
const requireApiKey = async (req, res, next) => {
  const header = req.headers.authorization || '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const m = key.match(/^itk_([A-Za-z0-9.-]{3,63})_([A-Za-z0-9_-]{20,})$/);
  if (!m) return v1Error(res, 401, 'unauthorized', 'A valid API key is required');
  const clientId = m[1];

  let pool;
  try {
    pool = await createClientDbConnection(clientId);
    await getClientConfiguration(pool, clientId);
  } catch (error) {
    // Unknown client (no secret) and bad DB creds both land here: never
    // reveal which.
    if (pool) await pool.end().catch(() => {});
    return v1Error(res, 401, 'unauthorized', 'A valid API key is required');
  }

  try {
    const keyHash = crypto.createHash('sha256').update(key).digest('hex');
    // One atomic statement: authenticate, record use, and advance the
    // per-key one-minute rate window.
    const result = await pool.query(
      `UPDATE "ApiKey" SET
         "RateWindowCount" = CASE
           WHEN "RateWindowStart" IS NULL OR "RateWindowStart" < LOCALTIMESTAMP - INTERVAL '1 minute' THEN 1
           ELSE "RateWindowCount" + 1 END,
         "RateWindowStart" = CASE
           WHEN "RateWindowStart" IS NULL OR "RateWindowStart" < LOCALTIMESTAMP - INTERVAL '1 minute' THEN LOCALTIMESTAMP
           ELSE "RateWindowStart" END,
         "LastUsedAt" = LOCALTIMESTAMP
       WHERE "KeyHash" = $1 AND "RevokedAt" IS NULL
       RETURNING "ID", "Scopes", "DataFilter", "RateWindowCount"`,
      [keyHash]
    );
    if (result.rows.length === 0) {
      await pool.end();
      return v1Error(res, 401, 'unauthorized', 'A valid API key is required');
    }
    const row = result.rows[0];
    if (row.RateWindowCount > V1_RATE_LIMIT_PER_MINUTE) {
      await pool.end();
      res.set('Retry-After', '60');
      return v1Error(res, 429, 'rate_limited', `Limit is ${V1_RATE_LIMIT_PER_MINUTE} requests per minute per key`);
    }

    req.apiKey = { id: row.ID, scopes: Array.isArray(row.Scopes) ? row.Scopes : [] };
    req.dataFilter = row.DataFilter && row.DataFilter.datafilters ? row.DataFilter : null;
    req.v1Pool = pool;
    req.v1ClientId = clientId;

    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      console.log(`[v1] key=${req.apiKey.id} ${req.method} ${req.path} -> ${res.statusCode}`);
      pool.end().catch(() => {});
    };
    res.on('finish', finish);
    res.on('close', finish);
    next();
  } catch (error) {
    console.error('[v1] auth error:', error);
    await pool.end().catch(() => {});
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
};

const requireScope = (scope) => (req, res, next) =>
  hasScope(req, scope) ? next() : v1Error(res, 403, 'insufficient_scope', `This key needs the '${scope}' scope`);

// Data-filter clause for queries over "QRCodeProduct" (unaliased), numbered
// from $startIndex. Empty when the key has no filter.
const v1FilterClause = (req, startIndex) => buildDataFilterWhereClause(req.dataFilter, startIndex);

// ---- v1 serializers ----
const TICKET_COLUMNS = `
  "QRCodeProduct"."ID", "QRCodeProduct"."QRCode", "QRCodeProduct"."ProductName", "QRCodeProduct"."ProductType",
  "QRCodeProduct"."ProductLocation", "QRCodeProduct"."ProductVenue", "QRCodeProduct"."ProductSeatCode",
  "QRCodeProduct"."ProductPrice", "QRCodeProduct"."Status", "QRCodeProduct"."CheckedIn",
  "QRCodeProduct"."ProductMetadata", "QRCodeProduct"."FirstName", "QRCodeProduct"."LastName",
  "QRCodeProduct"."EmailAddress", "QRCodeProduct"."PhoneNumber",
  ${tsText('"QRCodeProduct"."ProductDate"')} AS "ProductDateText",
  ${tsText('"QRCodeProduct"."CreatedDate"')} AS "CreatedText",
  ${tsText('"QRCodeProduct"."LastEditedDate"')} AS "EditedText"`;

function serializeTicket(row, req) {
  const modifiers = extractTicketModifiers(row.ProductMetadata);
  const ticket = {
    qr_code: row.QRCode,
    event: row.ProductName,
    event_type: row.ProductType,
    showtime_id: modifiers[0]?.catalog_object_id || null,
    starts_at: wallClockToIso(row.ProductDateText),
    location: row.ProductVenue || row.ProductLocation || null,
    seat: row.ProductSeatCode || null,
    price: row.ProductPrice === null || row.ProductPrice === undefined ? null : Number(row.ProductPrice),
    status: row.Status || 'valid',
    checked_in: row.CheckedIn === true,
    created_at: utcWallToIso(row.CreatedText),
    updated_at: utcWallToIso(row.EditedText)
  };
  if (hasScope(req, 'orders:pii')) {
    ticket.buyer = {
      first_name: row.FirstName || null,
      last_name: row.LastName || null,
      email: row.EmailAddress || null,
      phone: row.PhoneNumber || null
    };
  }
  return ticket;
}

function serializeOrder(row, req) {
  const order = {
    id: row.ID,
    square_order_id: row.OrderID,
    status: row.Status,
    ticket_count: Number(row.TicketCount || 0),
    total: row.Total === null || row.Total === undefined ? null : Number(row.Total),
    created_at: utcWallToIso(row.CreatedText)
  };
  if (hasScope(req, 'orders:pii')) {
    order.buyer = {
      first_name: row.FirstName || null,
      last_name: row.LastName || null,
      email: row.EmailAddress || null,
      phone: row.PhoneNumber || null
    };
  }
  return order;
}

// ---- GET /v1/showtimes ----
// Every showtime in the Square catalog between `from` and `to` (venue-local
// dates, inclusive; default today .. today+30). Cached per venue for 60s.
const v1ShowtimeCache = new Map();

async function listCatalogShowtimes(accessToken) {
  const showtimes = [];
  let cursor;
  do {
    const response = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
      method: 'POST',
      body: JSON.stringify({ object_types: ['ITEM'], include_related_objects: true, ...(cursor ? { cursor } : {}) })
    });
    if (!response.ok) throw new Error(`Square catalog search failed: ${response.status}`);
    const data = await response.json();

    const modifierLists = {};
    (data.related_objects || [])
      .filter(o => o.type === 'MODIFIER_LIST')
      .forEach(o => { modifierLists[o.id] = o; });

    for (const item of (data.objects || [])) {
      if (item.type !== 'ITEM' || item.item_data?.is_archived) continue;
      for (const info of (item.item_data?.modifier_list_info || [])) {
        for (const modifier of (modifierLists[info.modifier_list_id]?.modifier_list_data?.modifiers || [])) {
          const parsed = modifier.modifier_data?.name ? parseShowtimeString(modifier.modifier_data.name) : null;
          if (!parsed) continue;
          const pad = (n) => String(n).padStart(2, '0');
          const ymd = `${parsed.year}-${pad(parsed.month)}-${pad(parsed.day)}`;
          showtimes.push({
            id: modifier.id,
            item_id: item.id,
            title: item.item_data?.name || 'Untitled',
            date: ymd,
            starts_at: wallClockToIso(`${ymd}T${pad(parsed.hour)}:${pad(parsed.minute)}:00`),
            location: parsed.location,
            descriptors: parsed.descriptors || [],
            runtime: extractRuntime(item.item_data?.description || '') || null
          });
        }
      }
    }
    cursor = data.cursor;
  } while (cursor);
  return showtimes;
}

function venueToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: venueTz() }).format(new Date()); // YYYY-MM-DD
}

function addDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

app.get('/v1/showtimes', requireApiKey, requireScope('showtimes:read'), async (req, res) => {
  const from = req.query.from ?? venueToday();
  const to = req.query.to ?? addDays(from, 30);
  if (!isYmd(from) || !isYmd(to)) return v1Error(res, 400, 'invalid_date', 'from/to must be YYYY-MM-DD');
  if (!globalConfig.SQUARE_ACCESS_TOKEN) return v1Error(res, 503, 'square_not_configured', 'This venue has not connected Square');
  try {
    const cached = v1ShowtimeCache.get(req.v1ClientId);
    let all;
    if (cached && Date.now() - cached.at < 60000) {
      all = cached.showtimes;
    } else {
      all = await listCatalogShowtimes(globalConfig.SQUARE_ACCESS_TOKEN);
      v1ShowtimeCache.set(req.v1ClientId, { at: Date.now(), showtimes: all });
    }
    const data = all
      .filter(s => s.date >= from && s.date <= to)
      .sort((a, b) => (a.starts_at < b.starts_at ? -1 : a.starts_at > b.starts_at ? 1 : 0));
    return res.json({ data });
  } catch (error) {
    console.error('[v1] showtimes error:', error);
    return v1Error(res, 502, 'square_unavailable', 'Could not read showtimes from Square');
  }
});

// ---- GET /v1/tickets ----
app.get('/v1/tickets', requireApiKey, requireScope('tickets:read'), async (req, res) => {
  const cursor = v1Cursor(req);
  if (cursor === null) return v1Error(res, 400, 'invalid_cursor', 'cursor is not valid');
  const limit = v1Limit(req);
  const { event, date, showtime, status, updated_since } = req.query;
  if (date !== undefined && !isYmd(date)) return v1Error(res, 400, 'invalid_date', 'date must be YYYY-MM-DD');
  if (updated_since !== undefined && Number.isNaN(Date.parse(updated_since))) {
    return v1Error(res, 400, 'invalid_date', 'updated_since must be an ISO 8601 timestamp');
  }

  const params = [cursor];
  const where = ['"QRCodeProduct"."ID" > $1'];
  if (event) { params.push(event); where.push(`"QRCodeProduct"."ProductName" ILIKE $${params.length}`); }
  if (date) { params.push(date); where.push(`"QRCodeProduct"."ProductDate"::date = $${params.length}::date`); }
  if (showtime) {
    params.push(JSON.stringify({ modifiers: [{ catalog_object_id: showtime }] }));
    where.push(`"QRCodeProduct"."ProductMetadata" @> $${params.length}::jsonb`);
  }
  if (status) { params.push(status); where.push(`COALESCE("QRCodeProduct"."Status", 'valid') = $${params.length}`); }
  if (updated_since) {
    params.push(updated_since);
    where.push(`"QRCodeProduct"."LastEditedDate" > ($${params.length}::timestamptz AT TIME ZONE 'UTC')`);
  }
  const { whereClause, params: filterParams } = v1FilterClause(req, params.length + 1);
  params.push(...filterParams);
  params.push(limit + 1);

  try {
    const result = await req.v1Pool.query(
      `SELECT ${TICKET_COLUMNS} FROM "QRCodeProduct"
       WHERE ${where.join(' AND ')} ${whereClause}
       ORDER BY "QRCodeProduct"."ID" LIMIT $${params.length}`,
      params
    );
    const rows = result.rows.slice(0, limit);
    const next = result.rows.length > limit ? String(rows[rows.length - 1].ID) : null;
    return res.json({ data: rows.map(r => serializeTicket(r, req)), next_cursor: next });
  } catch (error) {
    console.error('[v1] tickets error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

// One ticket by QR code, honoring the key's data filter (hidden = 404).
async function v1FindTicket(req, qrCode) {
  const { whereClause, params } = v1FilterClause(req, 2);
  const result = await req.v1Pool.query(
    `SELECT ${TICKET_COLUMNS},
            "QRCodeProduct"."ExpirationDate" < (NOW() AT TIME ZONE $${params.length + 2}) AS "IsExpired"
     FROM "QRCodeProduct"
     WHERE "QRCodeProduct"."QRCode" = $1 ${whereClause}
     ORDER BY "QRCodeProduct"."ID" DESC LIMIT 1`,
    [qrCode, ...params, venueTz()]
  );
  return result.rows[0] || null;
}

app.get('/v1/tickets/:qrCode', requireApiKey, requireScope('tickets:read'), async (req, res) => {
  try {
    const row = await v1FindTicket(req, req.params.qrCode);
    if (!row) return v1Error(res, 404, 'ticket_not_found', 'No ticket with that QR code');
    return res.json({ data: serializeTicket(row, req) });
  } catch (error) {
    console.error('[v1] ticket error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

// ---- GET /v1/orders ----
// Orders by creation date (venue-local dates, inclusive). A filtered key
// only sees orders with at least one ticket inside its filter.
const ORDER_SELECT = `
  SELECT o."ID", o."OrderID", o."Status", o."FirstName", o."LastName", o."EmailAddress", o."PhoneNumber",
         ${tsText('o."CreatedDate"')} AS "CreatedText",
         COUNT(DISTINCT pto."QRCodeProductID") AS "TicketCount",
         SUM(all_t."ProductPrice") AS "Total"
  FROM "Order" o
  LEFT JOIN "QRCodeProductToOrder" pto ON pto."OrderID" = o."ID"
  LEFT JOIN "QRCodeProduct" all_t ON all_t."ID" = pto."QRCodeProductID"`;

function orderFilterExists(req, startIndex) {
  const { whereClause, params } = v1FilterClause(req, startIndex);
  if (!whereClause) return { sql: '', params: [] };
  return {
    sql: ` AND EXISTS (
      SELECT 1 FROM "QRCodeProductToOrder" fpto
      JOIN "QRCodeProduct" ON "QRCodeProduct"."ID" = fpto."QRCodeProductID"
      WHERE fpto."OrderID" = o."ID" ${whereClause})`,
    params
  };
}

app.get('/v1/orders', requireApiKey, requireScope('orders:read'), async (req, res) => {
  const cursor = v1Cursor(req);
  if (cursor === null) return v1Error(res, 400, 'invalid_cursor', 'cursor is not valid');
  const limit = v1Limit(req);
  const { from, to } = req.query;
  if ((from !== undefined && !isYmd(from)) || (to !== undefined && !isYmd(to))) {
    return v1Error(res, 400, 'invalid_date', 'from/to must be YYYY-MM-DD');
  }

  const params = [cursor];
  const where = ['o."ID" > $1'];
  if (from || to) {
    // Only bind the timezone when it's used -- Postgres can't type an
    // unreferenced parameter.
    params.push(venueTz());
    const localDate = `(o."CreatedDate" AT TIME ZONE 'UTC' AT TIME ZONE $${params.length})::date`;
    if (from) { params.push(from); where.push(`${localDate} >= $${params.length}::date`); }
    if (to) { params.push(to); where.push(`${localDate} <= $${params.length}::date`); }
  }
  const filter = orderFilterExists(req, params.length + 1);
  params.push(...filter.params);
  params.push(limit + 1);

  try {
    const result = await req.v1Pool.query(
      `${ORDER_SELECT}
       WHERE ${where.join(' AND ')} ${filter.sql}
       GROUP BY o."ID" ORDER BY o."ID" LIMIT $${params.length}`,
      params
    );
    const rows = result.rows.slice(0, limit);
    const next = result.rows.length > limit ? String(rows[rows.length - 1].ID) : null;
    return res.json({ data: rows.map(r => serializeOrder(r, req)), next_cursor: next });
  } catch (error) {
    console.error('[v1] orders error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

app.get('/v1/orders/:id', requireApiKey, requireScope('orders:read'), async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return v1Error(res, 404, 'order_not_found', 'No order with that id');
  try {
    const filter = orderFilterExists(req, 2);
    const result = await req.v1Pool.query(
      `${ORDER_SELECT} WHERE o."ID" = $1 ${filter.sql} GROUP BY o."ID"`,
      [id, ...filter.params]
    );
    if (result.rows.length === 0) return v1Error(res, 404, 'order_not_found', 'No order with that id');

    // A filtered key sees only the order's tickets inside its filter.
    const ticketFilter = v1FilterClause(req, 2);
    const tickets = await req.v1Pool.query(
      `SELECT ${TICKET_COLUMNS} FROM "QRCodeProduct"
       JOIN "QRCodeProductToOrder" pto ON pto."QRCodeProductID" = "QRCodeProduct"."ID"
       WHERE pto."OrderID" = $1 ${ticketFilter.whereClause} ORDER BY "QRCodeProduct"."ID"`,
      [id, ...ticketFilter.params]
    );
    const order = serializeOrder(result.rows[0], req);
    order.tickets = tickets.rows.map(r => serializeTicket(r, req));
    return res.json({ data: order });
  } catch (error) {
    console.error('[v1] order error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

// ---- POST /v1/checkins, POST /v1/checkins/:qrCode/undo ----
// Real tickets only (never skeleton keys). Only a 'valid' ticket checks in;
// refunded/cancelled/deleted/transferred tickets are refused. Optional
// Idempotency-Key header replays the first response for that key.
async function v1Idempotent(req, res, handler) {
  const idemKey = req.get('Idempotency-Key');
  if (idemKey !== undefined && (idemKey.length < 1 || idemKey.length > 100)) {
    return v1Error(res, 400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-100 characters');
  }
  if (idemKey) {
    const prior = await req.v1Pool.query(
      `SELECT "ResponseStatus", "ResponseBody" FROM "ApiIdempotency" WHERE "ApiKeyID" = $1 AND "IdempotencyKey" = $2`,
      [req.apiKey.id, idemKey]
    );
    if (prior.rows.length > 0) {
      res.set('Idempotent-Replayed', 'true');
      return res.status(prior.rows[0].ResponseStatus).json(prior.rows[0].ResponseBody);
    }
  }
  const { status, body } = await handler();
  if (idemKey) {
    await req.v1Pool.query(
      `INSERT INTO "ApiIdempotency" ("ApiKeyID", "IdempotencyKey", "ResponseStatus", "ResponseBody")
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [req.apiKey.id, idemKey, status, JSON.stringify(body)]
    );
  }
  return res.status(status).json(body);
}

const errorBody = (code, message) => ({ error: { code, message } });

app.post('/v1/checkins', requireApiKey, requireScope('checkin:write'), async (req, res) => {
  const qrCode = req.body?.qr_code;
  if (!qrCode || typeof qrCode !== 'string') return v1Error(res, 400, 'missing_qr_code', 'qr_code is required');
  try {
    return await v1Idempotent(req, res, async () => {
      const ticket = await v1FindTicket(req, qrCode);
      if (!ticket) return { status: 404, body: errorBody('ticket_not_found', 'No ticket with that QR code') };
      if ((ticket.Status || 'valid') !== 'valid') {
        return { status: 409, body: errorBody('ticket_not_valid', `Ticket status is '${ticket.Status}'`) };
      }
      if (ticket.IsExpired) return { status: 409, body: errorBody('ticket_expired', 'Ticket has expired') };

      // Conditional update: two scanners racing on one ticket can't both win.
      const updated = await req.v1Pool.query(
        `UPDATE "QRCodeProduct" SET "CheckedIn" = true, "LastEditedDate" = (NOW() AT TIME ZONE 'UTC')
         WHERE "ID" = $1 AND "CheckedIn" = false AND COALESCE("Status", 'valid') = 'valid'
         RETURNING "ID"`,
        [ticket.ID]
      );
      if (updated.rows.length === 0) {
        return { status: 409, body: errorBody('ticket_already_checked_in', 'Ticket is already checked in') };
      }
      await logCheckIn(req.v1Pool, req, { ticketId: ticket.ID, action: 'check_in', result: 'successful_checkin', source: 'api' });
      const fresh = await v1FindTicket(req, qrCode);
      return { status: 201, body: { data: serializeTicket(fresh, req) } };
    });
  } catch (error) {
    console.error('[v1] checkin error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

app.post('/v1/checkins/:qrCode/undo', requireApiKey, requireScope('checkin:write'), async (req, res) => {
  try {
    return await v1Idempotent(req, res, async () => {
      const ticket = await v1FindTicket(req, req.params.qrCode);
      if (!ticket) return { status: 404, body: errorBody('ticket_not_found', 'No ticket with that QR code') };
      const updated = await req.v1Pool.query(
        `UPDATE "QRCodeProduct" SET "CheckedIn" = false, "LastEditedDate" = (NOW() AT TIME ZONE 'UTC')
         WHERE "ID" = $1 AND "CheckedIn" = true RETURNING "ID"`,
        [ticket.ID]
      );
      if (updated.rows.length === 0) {
        return { status: 409, body: errorBody('ticket_not_checked_in', 'Ticket is not checked in') };
      }
      await logCheckIn(req.v1Pool, req, { ticketId: ticket.ID, action: 'check_out', result: 'successful_checkout', source: 'api' });
      const fresh = await v1FindTicket(req, req.params.qrCode);
      return { status: 200, body: { data: serializeTicket(fresh, req) } };
    });
  } catch (error) {
    console.error('[v1] undo checkin error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

// ---- GET /v1/reports/sales ----
// Per-showtime (or per-event) counts and revenue over showtime dates
// [from, to] (venue-local, inclusive; default today). Revenue counts only
// tickets still standing (not refunded/cancelled/deleted/transferred).
app.get('/v1/reports/sales', requireApiKey, requireScope('reports:read'), async (req, res) => {
  const from = req.query.from ?? venueToday();
  const to = req.query.to ?? from;
  const groupBy = req.query.group_by ?? 'showtime';
  if (!isYmd(from) || !isYmd(to)) return v1Error(res, 400, 'invalid_date', 'from/to must be YYYY-MM-DD');
  if (!['showtime', 'event'].includes(groupBy)) {
    return v1Error(res, 400, 'invalid_group_by', "group_by must be 'showtime' or 'event'");
  }

  const params = [from, to, ['refunded', 'cancelled', 'canceled', 'deleted', 'transferred']];
  const { whereClause, params: filterParams } = v1FilterClause(req, params.length + 1);
  params.push(...filterParams);
  const groupCols = groupBy === 'showtime'
    ? `"QRCodeProduct"."ProductName", "QRCodeProduct"."ProductDate"`
    : `"QRCodeProduct"."ProductName"`;
  const standing = `COALESCE("QRCodeProduct"."Status", 'valid') <> ALL($3::text[])`;

  try {
    const result = await req.v1Pool.query(
      `SELECT "QRCodeProduct"."ProductName" AS "Event",
              ${groupBy === 'showtime' ? `${tsText('"QRCodeProduct"."ProductDate"')}` : 'NULL'} AS "StartsText",
              COUNT(*) FILTER (WHERE ${standing}) AS "Sold",
              COUNT(*) FILTER (WHERE ${standing} AND "QRCodeProduct"."CheckedIn") AS "CheckedIn",
              COUNT(*) FILTER (WHERE COALESCE("QRCodeProduct"."Status", 'valid') = 'refunded') AS "Refunded",
              COALESCE(SUM("QRCodeProduct"."ProductPrice") FILTER (WHERE ${standing}), 0) AS "Revenue"
       FROM "QRCodeProduct"
       WHERE "QRCodeProduct"."ProductDate"::date BETWEEN $1::date AND $2::date ${whereClause}
       GROUP BY ${groupCols}
       ORDER BY ${groupBy === 'showtime' ? '"QRCodeProduct"."ProductDate", ' : ''}"QRCodeProduct"."ProductName"`,
      params
    );
    const data = result.rows.map(r => ({
      event: r.Event,
      ...(groupBy === 'showtime' ? { starts_at: wallClockToIso(r.StartsText) } : {}),
      sold: Number(r.Sold),
      checked_in: Number(r.CheckedIn),
      refunded: Number(r.Refunded),
      revenue: Number(r.Revenue)
    }));
    return res.json({ data });
  } catch (error) {
    console.error('[v1] sales report error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});

// ---- V1 BOX OFFICE REPORTS ----
// The Box Office Reports page's files over the API, for reporting services
// and box office staff who'd rather pull them: GET /v1/box-office-reports
// ?from=&to= (<= 62 days, venue-local showtime dates), scope
// 'box-office:read'. Default: each file's text (RTS CSV, FRG XML when the
// venue has an EBOR theatre number) plus per-day totals; format=zip gives
// the same files as one base64 .zip. The report covers every show, so keys
// limited to some events are refused. Built live, like the page.
app.get('/v1/box-office-reports', requireApiKey, requireScope('box-office:read'), async (req, res) => {
  if (hasDataFilter(req)) {
    return v1Error(res, 403, 'forbidden', 'Box office reports cover every show, so keys limited to some events can’t read them');
  }
  const format = req.query.format ?? 'json';
  if (!['json', 'zip'].includes(format)) return v1Error(res, 400, 'invalid_format', "format must be 'json' or 'zip'");
  try {
    const report = await buildBoxOfficeReports(req.v1Pool, req.query.from ?? venueToday(), req.query.to);
    if (report.error) return v1Error(res, report.error.status, report.error.code, report.error.message);
    const { from, to, theaterId, eborTheatreNo, days, files } = report;
    const data = {
      from, to, theater_id: theaterId, ebor_theatre_no: eborTheatreNo || null,
      days: days.map(d => ({
        date: d.date, rts_file: d.rtsFile, frg_file: d.frgFile,
        rows: d.rows, showtimes: d.showtimes, tickets: d.tickets, gross: d.gross, titles: d.titles
      }))
    };
    if (format === 'zip') {
      data.file_name = boxOfficeZipName(from, to);
      data.zip_base64 = buildZip(files).toString('base64');
    } else {
      data.files = files.map(f => ({
        name: f.name,
        content_type: f.name.endsWith('.xml') ? 'application/xml' : 'text/csv',
        content: f.content
      }));
    }
    return res.json({ data });
  } catch (error) {
    console.error('[v1] box office reports error:', error);
    return v1Error(res, 500, 'server_error', 'Something went wrong');
  }
});
// ---- END V1 BOX OFFICE REPORTS ----

// Unknown /v1 paths answer in the v1 error shape, not Express's HTML 404.
app.use('/v1', (req, res) => v1Error(res, 404, 'not_found', 'No such endpoint'));

// ---- API key management (operator UI: Client Settings, client login only) ----
app.get('/api/api-keys', requireAuth, requireClientAuth, async (req, res) => {
  let pool;
  try {
    pool = await createDbConnection(req.user.dbName);
    const result = await pool.query(
      `SELECT "ID", "Name", "KeyPrefix", "Scopes", "DataFilter",
              ${tsText('"CreatedAt"')} AS "CreatedText", ${tsText('"LastUsedAt"')} AS "LastUsedText",
              ${tsText('"RevokedAt"')} AS "RevokedText"
       FROM "ApiKey" ORDER BY "ID" DESC`
    );
    await pool.end();
    return res.json({
      success: true,
      scopes: V1_SCOPES,
      keys: result.rows.map(r => ({
        id: r.ID, name: r.Name, prefix: r.KeyPrefix, scopes: r.Scopes, dataFilter: r.DataFilter,
        createdAt: utcWallToIso(r.CreatedText), lastUsedAt: utcWallToIso(r.LastUsedText),
        revokedAt: utcWallToIso(r.RevokedText)
      }))
    });
  } catch (error) {
    console.error('Error listing API keys:', error);
    if (pool) await pool.end().catch(() => {});
    return res.status(500).json({ success: false, message: 'Could not load API keys' });
  }
});

app.post('/api/api-keys', requireAuth, requireClientAuth, async (req, res) => {
  const { name, scopes, dataFilter } = req.body || {};
  if (!name || typeof name !== 'string' || name.trim().length === 0 || name.length > 100) {
    return res.status(400).json({ success: false, message: 'A name (up to 100 characters) is required' });
  }
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(s => V1_SCOPES.includes(s))) {
    return res.status(400).json({ success: false, message: `Scopes must be one or more of: ${V1_SCOPES.join(', ')}` });
  }
  if (scopes.includes('orders:pii') && !scopes.includes('orders:read') && !scopes.includes('tickets:read')) {
    return res.status(400).json({ success: false, message: "'orders:pii' only adds buyer details to orders/tickets -- add 'orders:read' or 'tickets:read' too" });
  }
  if (dataFilter !== undefined && dataFilter !== null &&
      (typeof dataFilter !== 'object' || !Array.isArray(dataFilter.datafilters))) {
    return res.status(400).json({ success: false, message: 'dataFilter must look like { "datafilters": [ ... ] }' });
  }

  let pool;
  try {
    const secret = crypto.randomBytes(32).toString('base64url');
    const key = `itk_${req.user.username}_${secret}`;
    const keyHash = crypto.createHash('sha256').update(key).digest('hex');
    const prefix = `itk_${req.user.username}_${secret.slice(0, 4)}`;

    pool = await createDbConnection(req.user.dbName);
    const result = await pool.query(
      `INSERT INTO "ApiKey" ("Name", "KeyPrefix", "KeyHash", "Scopes", "DataFilter")
       VALUES ($1, $2, $3, $4, $5) RETURNING "ID"`,
      [name.trim(), prefix, keyHash, JSON.stringify([...new Set(scopes)]),
        dataFilter && dataFilter.datafilters.length > 0 ? JSON.stringify(dataFilter) : null]
    );
    await pool.end();
    // The only time the full key is ever returned.
    return res.status(201).json({ success: true, id: result.rows[0].ID, key, prefix });
  } catch (error) {
    console.error('Error creating API key:', error);
    if (pool) await pool.end().catch(() => {});
    return res.status(500).json({ success: false, message: 'Could not create API key' });
  }
});

app.post('/api/api-keys/:id/revoke', requireAuth, requireClientAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(404).json({ success: false, message: 'No active key with that id' });
  let pool;
  try {
    pool = await createDbConnection(req.user.dbName);
    const result = await pool.query(
      `UPDATE "ApiKey" SET "RevokedAt" = LOCALTIMESTAMP WHERE "ID" = $1 AND "RevokedAt" IS NULL RETURNING "ID"`,
      [id]
    );
    await pool.end();
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'No active key with that id' });
    }
    return res.json({ success: true });
  } catch (error) {
    console.error('Error revoking API key:', error);
    if (pool) await pool.end().catch(() => {});
    return res.status(500).json({ success: false, message: 'Could not revoke API key' });
  }
});
// ---- END PUBLIC API v1 ----

export default app;



// NEW ENDPOINT: Get all showtimes for a specific date and location
// Add this to app.mjs

app.get('/api/square/showtimes-for-date', requireAuth, requirePermission('edit'), async (req, res) => {
  try {
    const { date, location } = req.query;
    
    if (!date) {
      return res.status(400).json({ error: 'Date parameter is required' });
    }
    
    // Get client configuration
    const clientPool = await createClientDbConnection(req.user.dbName);
    await getClientConfiguration(clientPool, req.user.dbName);
    await clientPool.end();
    
    const accessToken = globalConfig.SQUARE_ACCESS_TOKEN;
    const cinemaCategoryId = globalConfig.CINEMA_CATEGORY_ID;
    
    if (!accessToken) {
      return res.status(500).json({ error: 'Square API not configured' });
    }
    
    console.log(`📅 Fetching showtimes for date: ${date}, location: ${location || 'all'}`);
    
    // Search for all cinema items (using the working query format from index.mjs)
    const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
      method: 'POST',
      body: JSON.stringify({
        object_types: ['ITEM'],
        include_related_objects: true
      })
    });
    
    if (!searchResponse.ok) {
      const errorText = await searchResponse.text();
      console.error('Square search error:', errorText);
      return res.status(500).json({ error: 'Failed to search Square catalog' });
    }
    
    const searchData = await searchResponse.json();
    console.log(`Found ${searchData.objects?.length || 0} cinema items`);
    
    if (!searchData.objects || searchData.objects.length === 0) {
      return res.json({ showtimes: [] });
    }
    
    // Build a map of related modifier lists
    const modifierListMap = {};
    if (searchData.related_objects) {
      searchData.related_objects
        .filter(obj => obj.type === 'MODIFIER_LIST')
        .forEach(modList => {
          modifierListMap[modList.id] = modList;
        });
    }
    
    // Parse showtimes from all items
    const showtimes = [];
    const targetDate = new Date(date + 'T00:00:00');  // Parse as midnight local time
    const targetDateStr = targetDate.toISOString().split('T')[0];  // YYYY-MM-DD
    
    for (const item of searchData.objects) {
      if (item.type !== 'ITEM') continue;
      
      const title = item.item_data?.name || 'Unknown';
      const runtime = extractRuntime(item.item_data?.description || '');
      
      // Get modifier lists attached to this item
      const modifierListInfo = item.item_data?.modifier_list_info || [];
      
      for (const modListInfo of modifierListInfo) {
        const modifierList = modifierListMap[modListInfo.modifier_list_id];
        if (!modifierList) continue;
        
        const modifiers = modifierList.modifier_list_data?.modifiers || [];
        
        // Parse each modifier (showtime)
        for (const modifier of modifiers) {
          const showtimeName = modifier.modifier_data?.name;
          if (!showtimeName) continue;
          
          const parsed = parseShowtimeString(showtimeName);
          if (!parsed) continue;
          
          // Check if this showtime is on the target date
          const showtimeDate = new Date(parsed.year, parsed.month - 1, parsed.day);
          const showtimeDateStr = showtimeDate.toISOString().split('T')[0];
          
          if (showtimeDateStr !== targetDateStr) continue;
          
          // If location filter is specified, check it matches
          if (location && parsed.location !== location) continue;
          
          // Calculate start and end times
          const startTime = new Date(parsed.year, parsed.month - 1, parsed.day, parsed.hour, parsed.minute);
          const endTime = new Date(startTime.getTime() + runtime * 60 * 1000);
          
          showtimes.push({
            title,
            location: parsed.location,
            startTime: startTime.toISOString(),
            endTime: endTime.toISOString(),
            runtime,  // in minutes
            descriptors: parsed.descriptors || [],
            itemId: item.id
          });
        }
      }
    }
    
    // Sort by start time
    showtimes.sort((a, b) => new Date(a.startTime) - new Date(b.startTime));
    
    console.log(`📅 Returning ${showtimes.length} showtimes for ${date}`);
    
    res.json({ 
      showtimes,
      date: targetDateStr,
      location: location || 'all'
    });
    
  } catch (error) {
    console.error('Error fetching showtimes:', error);
    res.status(500).json({ 
      error: 'Failed to fetch showtimes',
      details: error.message 
    });
  }
});

(function registerDashboardTodayRoute() {

  const VENUE_TZ_FALLBACK = 'America/Chicago';
  const EXCLUDED_TICKET_STATUSES = ['refunded', 'cancelled', 'canceled', 'transferred'];

  async function getShowtimesForDate(accessToken, dateStr) {
    const searchResponse = await squareApi.squareFetch(accessToken, '/v2/catalog/search', {
      method: 'POST',
      body: JSON.stringify({ object_types: ['ITEM'], include_related_objects: true })
    });

    if (!searchResponse.ok) {
      const errorText = await searchResponse.text();
      throw new Error(`Square catalog search failed: ${searchResponse.status} ${errorText}`);
    }

    const searchData = await searchResponse.json();
    if (!searchData.objects || searchData.objects.length === 0) return [];

    const modifierListMap = {};
    (searchData.related_objects || [])
      .filter(o => o.type === 'MODIFIER_LIST')
      .forEach(m => { modifierListMap[m.id] = m; });

    const showtimes = [];

    for (const item of searchData.objects) {
      if (item.type !== 'ITEM') continue;

      const title   = item.item_data?.name || 'Untitled';
      const runtime = extractRuntime(item.item_data?.description || '');

      for (const modListInfo of (item.item_data?.modifier_list_info || [])) {
        const modifierList = modifierListMap[modListInfo.modifier_list_id];
        if (!modifierList) continue;

        for (const modifier of (modifierList.modifier_list_data?.modifiers || [])) {
          const showtimeName = modifier.modifier_data?.name;
          if (!showtimeName) continue;

          const parsed = parseShowtimeString(showtimeName);
          if (!parsed) continue;

          const ymd = `${parsed.year}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
          if (ymd !== dateStr) continue;

          const h12  = (parsed.hour % 12) || 12;
          const ampm = parsed.hour < 12 ? 'AM' : 'PM';
          const displayTime = `${h12}:${String(parsed.minute).padStart(2, '0')} ${ampm}`;

          showtimes.push({
            itemId:      item.id,
            modifierId:  modifier.id,
            title,
            location:    parsed.location,
            descriptors: parsed.descriptors || [],
            runtime,
            hour:        parsed.hour,
            minute:      parsed.minute,
            displayTime,
            sortKey:     parsed.hour * 60 + parsed.minute,
            rawModifier: showtimeName
          });
        }
      }
    }

    showtimes.sort((a, b) => a.sortKey - b.sortKey);
    return showtimes;
  }

  /** Pull the modifiers array from a ProductMetadata value (jsonb obj or string). */
  function extractTicketModifiers(productMetadata) {
    if (!productMetadata) return [];
    let meta = productMetadata;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta); } catch (_) { return []; }
    }
    return Array.isArray(meta.modifiers) ? meta.modifiers : [];
  }

  /* start of texting endpoints */
// =============================================================================
// PUBLIC OPT-IN ENDPOINTS (for 10DLC SMS opt-in flow)
//
// These are PUBLIC (no requireAuth). Multi-tenant safety comes from the
// clientId query param combined with the OptInToken -- the token is unguessable
// (crypto.randomBytes(16) -> 22 chars base64url) and scoped to a single Order
// row inside a single client's database, so an attacker with only the URL
// gets exactly one order's worth of opt-in-flow capability, no more.
//
// Add these imports at the top of app.mjs alongside the other imports:
//
//   import { sendSms, buildMessageBody, normalizeToE164, maskForDisplay } from 'sms-utils';
//
// Also required: @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner
// (Express app likely already has these for the /api/presigned-download route.)
// =============================================================================

/**
 * Convenience: extract the real client IP behind CloudFront / API Gateway.
 * req.ip alone may be the proxy's IP; X-Forwarded-For carries the real
 * caller as the leftmost entry.
 */
function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
        // Leftmost entry is the original client
        return xff.split(',')[0].trim();
    }
    return req.ip || null;
}

/**
 * Build a Chicago-local short label for the SMS body / order summary card.
 * Matches the format used in the webhook lambda so opt-in-triggered
 * messages look identical to auto-fired ones.
 */
function formatEventDateLabel(productDate) {
    if (!productDate) return '';
    try {
        return new Date(productDate).toLocaleString('en-US', {
            month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
            timeZone: 'America/Chicago'
        });
    } catch (e) {
        return '';
    }
}

/**
 * Query all QRCodeProduct rows for a given internal Order.ID.
 * Returns rows with the fields we need to build tickets: QRCode (SKU),
 * ProductName, ProductDate.
 */
async function getTicketsForOrder(pool, orderInternalId) {
    const result = await pool.query(
        `SELECT qp."QRCode", qp."ProductName", qp."ProductDate"
         FROM "QRCodeProductToOrder" j
         JOIN "QRCodeProduct" qp ON qp."ID" = j."QRCodeProductID"
         WHERE j."OrderID" = $1
         ORDER BY qp."ID"`,
        [orderInternalId]
    );
    return result.rows;
}

/**
 * Generate a 7-day presigned S3 URL for a given ticket's SMS PDF, following
 * the same key convention the webhook lambda uses: tickets-out/QR-Ticket-{sku}-sms.pdf
 * in the client's S3 bucket. This is the vertical-orientation PDF, rendered
 * unconditionally for every ticket at webhook time so it's always present
 * here regardless of whether the customer had SMS consent at purchase time.
 */
async function presignTicketPdf(clientConfig, clientId, sku) {
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { S3Client } = await import('@aws-sdk/client-s3');

    // Sign with dedicated IAM user credentials, NOT Lambda's STS credentials.
    // STS credentials append X-Amz-Security-Token (~800-1500 chars) to the URL,
    // pushing SMS bodies over AWS's 1600-char messageBody limit. The dedicated
    // user has s3:GetObject only on indietix-*/tickets-out/* -- narrow scope.
    // Credentials come from TICKET_SIGNER_ACCESS_KEY / TICKET_SIGNER_SECRET_KEY
    // env vars, set on the Lambda.
    const s3Client = new S3Client({
        region: process.env.AWS_REGION,
        credentials: {
            accessKeyId: process.env.TICKET_SIGNER_ACCESS_KEY,
            secretAccessKey: process.env.TICKET_SIGNER_SECRET_KEY
        }
    });
    const bucket = clientConfig.S3_BUCKET_PREFIX + clientId.toLowerCase();
    const key = `tickets-out/QR-Ticket-${sku}-sms.pdf`;

    const command = new GetObjectCommand({ Bucket: bucket, Key: key });
    return getSignedUrl(s3Client, command, { expiresIn: 604800 }); // 7 days
}

/**
 * Send one SMS per ticket, matching the webhook lambda's per-ticket send
 * pattern. Continues on individual failures so a single S3 hiccup doesn't
 * lose the whole order.
 * Returns { sent, attempted } counts for the response body.
 */
async function sendTicketSmsForOrder({ pool, clientConfig, clientId, tickets, toPhone }) {
    const venueName = clientConfig.WEB_HEADER_COMPANY || 'the venue';
    let sent = 0;
    for (const t of tickets) {
        try {
            const url = await presignTicketPdf(clientConfig, clientId, t.QRCode);
            const dateLabel = formatEventDateLabel(t.ProductDate);
            const content =
                `Your ticket for ${t.ProductName}` +
                (dateLabel ? ` on ${dateLabel}` : '') +
                ` at ${venueName}: ${url}`;
            const body = buildMessageBody(clientConfig.SMS_SENDER_BRAND, content);

            const result = await sendSms({
                toPhone: toPhone,
                body: body,
                clientConfig: clientConfig,
                pool: pool
            });
            if (result.sent) sent++;
            else console.log(`SMS not sent for ticket ${t.QRCode}: ${result.reason}`);
        } catch (err) {
            console.error(`Error sending SMS for ticket ${t.QRCode}:`, err);
        }
    }
    return { sent: sent, attempted: tickets.length };
}

// ---- MEMBER PASS OPT-IN ----
// The pass email's "Prefer text?" link uses this same page and these same
// routes: a token that isn't an order's is looked up on MemberPass
// (utils/member-pass-delivery.mjs). Same rules as an order: the first
// phone claims the token, consent is recorded the same way, then the pass
// is texted. The page lists "Member pass: <plan>" where tickets would be.
async function latestConsent(pool, phone) {
    if (!phone) return null;
    const r = await pool.query(
        `SELECT "ID", "Status", "RevokedAt" FROM "SmsConsent" WHERE "PhoneNumber" = $1 ORDER BY "ConsentTimestamp" DESC LIMIT 1`, [phone]);
    return r.rows[0] || null;
}
const passOptInList = (found) => [{ name: `Member pass: ${found.plan ? found.plan.Name : 'membership'}`, dateLabel: '' }];

async function memberPassOptInInfo(pool, clientConfig, clientId, token) {
    const found = await findPassByOptInToken(pool, token);
    if (!found) return null;
    const phone = normalizeToE164(found.pass.HolderPhone);
    const last = await latestConsent(pool, phone);
    const consentState = last ? (last.Status === 'active' ? 'active' : 'revoked') : 'new';
    if (consentState === 'active') {
        try {
            await textPassNow(pool, found.pass.ID, phone, passDeliveryDeps(clientConfig, clientId, pool));
        } catch (err) {
            console.error('Member pass auto-resend on GET failed:', err.message);
        }
    }
    return {
        success: true,
        orderExists: true,
        consentState,
        venueName: clientConfig.WEB_HEADER_COMPANY || null,
        phoneMasked: consentState === 'active' ? maskForDisplay(phone) : null,
        previousUnsubscribeDate: consentState === 'revoked' && last.RevokedAt
            ? new Date(last.RevokedAt).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }) : null,
        originationNumberDisplay: clientConfig.SMS_ORIGINATION_NUMBER || null,
        tickets: passOptInList(found)
    };
}

// Returns { status, body } for the POST, or null when the token isn't a pass's.
async function memberPassOptInSubmit(pool, clientConfig, clientId, token, phone, consentText, req) {
    const found = await findPassByOptInToken(pool, token);
    if (!found) return null;
    const { pass } = found;
    const claim = await pool.query(
        `UPDATE "MemberPass" SET "OptInClaimedByPhone" = $1, "UpdatedAt" = CURRENT_TIMESTAMP
          WHERE "ID" = $2 AND ("OptInClaimedByPhone" IS NULL OR "OptInClaimedByPhone" = $1) RETURNING "ID"`,
        [phone, pass.ID]);
    if (claim.rows.length === 0) {
        console.warn(`Member pass opt-in claim rejected: pass=${pass.ID}, submittedPhone=${phone}`);
        return { status: 409, body: { success: false, message: 'This pass has already been claimed by a different phone number. If this is a mistake, please contact the venue.' } };
    }
    const nameParts = String(pass.HolderName || '').trim().split(/\s+/);
    const firstName = nameParts.shift() || null;
    const lastName = nameParts.join(' ') || null;
    const customer = await pool.query(
        `INSERT INTO "Customer" ("PhoneNumber", "Email", "FirstName", "LastName", "CreatedDate", "UpdatedDate")
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("PhoneNumber") DO UPDATE SET
             "Email"       = COALESCE(EXCLUDED."Email", "Customer"."Email"),
             "FirstName"   = COALESCE(EXCLUDED."FirstName", "Customer"."FirstName"),
             "LastName"    = COALESCE(EXCLUDED."LastName", "Customer"."LastName"),
             "UpdatedDate" = CURRENT_TIMESTAMP
         RETURNING "ID"`,
        [phone, pass.HolderEmail || null, firstName, lastName]);
    const customerId = customer.rows[0].ID;
    const prior = await latestConsent(pool, phone);
    const isResubscribe = !!prior && prior.Status === 'revoked';
    if (!prior || prior.Status !== 'active') {
        const consentUrl = `${clientConfig.STATIC_WEBSITE_URL}/opt-in/${token}?client=${clientId}`;
        const inserted = await pool.query(
            `INSERT INTO "SmsConsent" (
                "CustomerID", "PhoneNumber", "Status", "OptInMethod",
                "ConsentText", "ConsentURL", "IPAddress", "UserAgent",
                "CampaignID", "PreviousConsentID", "ConsentTimestamp", "CreatedDate"
             ) VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
             RETURNING "ID"`,
            [customerId, phone, isResubscribe ? 'web_resubscribe' : 'web_initial', consentText, consentUrl,
             getClientIp(req), (req.get('User-Agent') || '').slice(0, 500), clientConfig.SMS_CAMPAIGN_ID || null,
             isResubscribe ? prior.ID : null]);
        console.log(`SmsConsent inserted (member pass ${pass.ID}): ID=${inserted.rows[0].ID}, phone=${phone}`);
    }
    if (!pass.CustomerID) {
        await pool.query(`UPDATE "MemberPass" SET "CustomerID" = $1 WHERE "ID" = $2 AND "CustomerID" IS NULL`, [customerId, pass.ID]);
    }
    let sent = 0;
    try {
        const r = await textPassNow(pool, pass.ID, phone, passDeliveryDeps(clientConfig, clientId, pool));
        if (r.sent) sent = 1; else console.log(`Member pass ${pass.ID} text not sent: ${r.reason}`);
    } catch (err) {
        console.error(`Member pass ${pass.ID} text failed:`, err.message);
    }
    return { status: 200, body: {
        success: true, phoneMasked: maskForDisplay(phone), ticketsSent: sent, ticketsAttempted: 1,
        ...(prior && prior.Status === 'active' ? { idempotent: true } : { resubscribe: isResubscribe })
    } };
}
// ---- END MEMBER PASS OPT-IN ----


// -----------------------------------------------------------------------------
// GET /api/public/opt-in
//
// Query params: token, client
//
// Returns the info the opt-in page needs to render:
//   200 { orderExists: true, consentState: 'new'|'active'|'revoked',
//         venueName, phoneMasked, tickets: [{name, dateLabel}],
//         previousUnsubscribeDate?, originationNumberDisplay? }
//   404 (no order found for this token)
//   400 (missing/malformed params)
//
// Side effect: when consentState === 'active', we re-fire the ticket SMS(es)
// to the on-file phone before returning. That's what makes returning
// opted-in customers see "we just sent it" instead of a form.
// -----------------------------------------------------------------------------
app.get('/api/public/opt-in', async (req, res) => {
    const { token, client: clientId } = req.query;

    if (!token || !clientId) {
        return res.status(400).json({ success: false, message: 'Missing token or client' });
    }
    if (!/^[A-Za-z0-9]+$/.test(clientId)) {
        return res.status(400).json({ success: false, message: 'Invalid client' });
    }
    if (!/^[A-Za-z0-9_-]+$/.test(token) || token.length > 32) {
        return res.status(400).json({ success: false, message: 'Invalid token' });
    }

    let clientPool;
    try {
        clientPool = await createClientDbConnection(clientId);
        const clientConfig = await getClientConfiguration(clientPool, clientId);

        // Look up the order by token. Returns the phone we captured at
        // purchase time (may be null / walk-up default), and the internal
        // Order.ID for the ticket join below.
        const orderResult = await clientPool.query(
            `SELECT "ID", "PhoneNumber", "FirstName", "LastName", "EmailAddress", "CustomerID"
             FROM "Order"
             WHERE "OptInToken" = $1
             LIMIT 1`,
            [token]
        );
        if (orderResult.rows.length === 0) {
            // A member pass's "Prefer text?" link (MEMBER PASS OPT-IN).
            const passInfo = await memberPassOptInInfo(clientPool, clientConfig, clientId, token);
            await clientPool.end();
            if (passInfo) return res.json(passInfo);
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        const order = orderResult.rows[0];

        // Fetch tickets for the order summary card
        const ticketRows = await getTicketsForOrder(clientPool, order.ID);
        const tickets = ticketRows.map(t => ({
            name: t.ProductName,
            dateLabel: formatEventDateLabel(t.ProductDate)
        }));

        // Determine consent state from the phone we have on file for
        // this order. The customer may enter a different phone in the
        // form -- that's fine, we re-check server-side on POST.
        const normalizedOnFilePhone = normalizeToE164(order.PhoneNumber);

        let consentState = 'new';
        let previousUnsubscribeDate = null;
        let phoneMasked = null;

        if (normalizedOnFilePhone) {
            const consentResult = await clientPool.query(
                `SELECT "Status", "RevokedAt", "ConsentTimestamp"
                 FROM "SmsConsent"
                 WHERE "PhoneNumber" = $1
                 ORDER BY "ConsentTimestamp" DESC
                 LIMIT 1`,
                [normalizedOnFilePhone]
            );
            if (consentResult.rows.length > 0) {
                const last = consentResult.rows[0];
                if (last.Status === 'active') {
                    consentState = 'active';
                    phoneMasked = maskForDisplay(normalizedOnFilePhone);
                } else if (last.Status === 'revoked') {
                    consentState = 'revoked';
                    if (last.RevokedAt) {
                        previousUnsubscribeDate = new Date(last.RevokedAt).toLocaleDateString('en-US', {
                            month: 'long', day: 'numeric', year: 'numeric'
                        });
                    }
                }
            }
        }

        // Active consent -> auto-fire the ticket SMS(es) so the customer
        // sees "sent!" instead of a form. Don't fail the response if SMS
        // errors -- customer already sees confirmation and can hit the
        // link again.
        if (consentState === 'active' && tickets.length > 0) {
            try {
                await sendTicketSmsForOrder({
                    pool: clientPool,
                    clientConfig: clientConfig,
                    clientId: clientId,
                    tickets: ticketRows,
                    toPhone: normalizedOnFilePhone
                });
            } catch (smsErr) {
                console.error('Auto-resend on GET failed:', smsErr);
            }
        }

        await clientPool.end();
        return res.json({
            success: true,
            orderExists: true,
            consentState: consentState,
            venueName: clientConfig.WEB_HEADER_COMPANY || null,
            phoneMasked: phoneMasked,
            previousUnsubscribeDate: previousUnsubscribeDate,
            originationNumberDisplay: clientConfig.SMS_ORIGINATION_NUMBER || null,
            tickets: tickets
        });

    } catch (err) {
        console.error('GET /api/public/opt-in error:', err);
        if (clientPool) {
            try { await clientPool.end(); } catch (_) {}
        }
        return res.status(500).json({ success: false, message: 'Server error' });
    }
});


// -----------------------------------------------------------------------------
// POST /api/public/opt-in
//
// Body JSON: { token, clientId, phone, consentText }
//
// - Validates inputs and looks up the order.
// - Normalizes phone to E.164 (US/CA only, via the shared sms-utils package).
// - Checks for existing active consent -- if present, this becomes an
//   idempotent re-send (same as GET's auto-resend path).
// - Otherwise INSERTs an SmsConsent row with full audit fields, then
//   fires one SMS per ticket in the order.
// - Returns { success: true, phoneMasked, ticketsSent }.
//
// The SmsConsent write is deliberately append-only: even resubscribes
// insert a NEW row (with PreviousConsentID pointing to the revoked one).
// Never update history. See /areas/indietix.md for the schema convention.
// -----------------------------------------------------------------------------
app.post('/api/public/opt-in', async (req, res) => {
    const { token, clientId, phone, consentText } = req.body || {};

    if (!token || !clientId || !phone || !consentText) {
        return res.status(400).json({ success: false, message: 'Missing required fields' });
    }
    if (!/^[A-Za-z0-9]+$/.test(clientId)) {
        return res.status(400).json({ success: false, message: 'Invalid client' });
    }
    if (!/^[A-Za-z0-9_-]+$/.test(token) || token.length > 32) {
        return res.status(400).json({ success: false, message: 'Invalid token' });
    }
    if (consentText.length > 1000) {
        return res.status(400).json({ success: false, message: 'Consent text too long' });
    }

    const normalizedPhone = normalizeToE164(phone);
    if (!normalizedPhone) {
        return res.status(400).json({
            success: false,
            message: 'Please enter a valid US or Canadian mobile number.'
        });
    }

    let clientPool;
    try {
        clientPool = await createClientDbConnection(clientId);
        const clientConfig = await getClientConfiguration(clientPool, clientId);

        // Look up order by token; must exist to accept opt-in.
        const orderResult = await clientPool.query(
            `SELECT "ID", "CustomerID", "FirstName", "LastName", "EmailAddress"
             FROM "Order"
             WHERE "OptInToken" = $1
             LIMIT 1`,
            [token]
        );
        if (orderResult.rows.length === 0) {
            // A member pass's "Prefer text?" link (MEMBER PASS OPT-IN).
            const passResult = await memberPassOptInSubmit(clientPool, clientConfig, clientId, token, normalizedPhone, consentText, req);
            await clientPool.end();
            if (passResult) return res.status(passResult.status).json(passResult.body);
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        const order = orderResult.rows[0];

        // ---- Token-scoped claim (SMS amplification guard) --------------
        // Bind this token to the submitted phone atomically. The WHERE
        // clause allows the update only if OptInClaimedByPhone is either
        // NULL (nobody's claimed it yet) or already equals normalizedPhone
        // (same customer re-submitting, either idempotent or after STOP).
        //
        // If the update returns 0 rows, someone else already claimed the
        // token with a DIFFERENT phone -- reject with 409 before we do any
        // Customer upsert, SmsConsent INSERT, or SMS sends. Kills the
        // "leaked-token → spam many phones" vector at the source.
        //
        // Race-safe: two concurrent POSTs with different phones will both
        // try this UPDATE; Postgres serializes them and only the first
        // wins. The loser gets 0 rows and 409s cleanly.
        const claimResult = await clientPool.query(
            `UPDATE "Order"
             SET "OptInClaimedByPhone" = $1, "LastEditedDate" = CURRENT_TIMESTAMP
             WHERE "ID" = $2
               AND ("OptInClaimedByPhone" IS NULL OR "OptInClaimedByPhone" = $1)
             RETURNING "ID"`,
            [normalizedPhone, order.ID]
        );
        if (claimResult.rows.length === 0) {
            console.warn(`Token-scoped claim rejected: token=${token}, submittedPhone=${normalizedPhone}, orderId=${order.ID}`);
            await clientPool.end();
            return res.status(409).json({
                success: false,
                message: 'This order has already been claimed by a different phone number. If this is a mistake, please contact the venue.'
            });
        }
        // ---- end token-scoped claim ------------------------------------

        // Upsert Customer keyed by the phone the CUSTOMER just typed (not
        // the one on Order). They might have entered a different number
        // than the one Square had -- that's fine, this is the phone they
        // want texts on.
        const customerUpsert = await clientPool.query(
            `INSERT INTO "Customer" ("PhoneNumber", "Email", "FirstName", "LastName", "CreatedDate", "UpdatedDate")
             VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
             ON CONFLICT ("PhoneNumber") DO UPDATE SET
                 "Email"       = COALESCE(EXCLUDED."Email", "Customer"."Email"),
                 "FirstName"   = COALESCE(EXCLUDED."FirstName", "Customer"."FirstName"),
                 "LastName"    = COALESCE(EXCLUDED."LastName", "Customer"."LastName"),
                 "UpdatedDate" = CURRENT_TIMESTAMP
             RETURNING "ID"`,
            [normalizedPhone, order.EmailAddress || null, order.FirstName || null, order.LastName || null]
        );
        const customerId = customerUpsert.rows[0].ID;

        // Find any prior consent for this phone. Two things drive off this:
        //   1. If active already -> idempotent re-send, no new INSERT.
        //   2. If revoked -> new INSERT gets PreviousConsentID pointing here.
        const priorResult = await clientPool.query(
            `SELECT "ID", "Status"
             FROM "SmsConsent"
             WHERE "PhoneNumber" = $1
             ORDER BY "ConsentTimestamp" DESC
             LIMIT 1`,
            [normalizedPhone]
        );
        const priorRow = priorResult.rows[0] || null;
        const isResubscribe = priorRow && priorRow.Status === 'revoked';

        // Idempotent path: already active. Skip the INSERT, still fire the
        // SMS resend, return success. This handles double-submits and
        // repeat visits to the URL.
        if (priorRow && priorRow.Status === 'active') {
            const tickets = await getTicketsForOrder(clientPool, order.ID);
            const smsResult = await sendTicketSmsForOrder({
                pool: clientPool,
                clientConfig: clientConfig,
                clientId: clientId,
                tickets: tickets,
                toPhone: normalizedPhone
            });
            await clientPool.end();
            return res.json({
                success: true,
                phoneMasked: maskForDisplay(normalizedPhone),
                ticketsSent: smsResult.sent,
                idempotent: true
            });
        }

        // Insert the audit row. Capture everything the customer saw and
        // did: verbatim consent text, the URL they were on, their IP,
        // their user agent, our SMS campaign ID, and (for resubscribes)
        // the ID of the revoked row they're superseding.
        const consentUrl = `${clientConfig.STATIC_WEBSITE_URL}/opt-in/${token}?client=${clientId}`;
        const consentInsert = await clientPool.query(
            `INSERT INTO "SmsConsent" (
                "CustomerID", "PhoneNumber", "Status", "OptInMethod",
                "ConsentText", "ConsentURL", "IPAddress", "UserAgent",
                "CampaignID", "PreviousConsentID", "ConsentTimestamp", "CreatedDate"
             ) VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, $9, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
             RETURNING "ID"`,
            [
                customerId,
                normalizedPhone,
                isResubscribe ? 'web_resubscribe' : 'web_initial',
                consentText,
                consentUrl,
                getClientIp(req),
                (req.get('User-Agent') || '').slice(0, 500),
                clientConfig.SMS_CAMPAIGN_ID || null,
                isResubscribe ? priorRow.ID : null
            ]
        );
        console.log(`SmsConsent inserted: ID=${consentInsert.rows[0].ID}, phone=${normalizedPhone}, method=${isResubscribe ? 'web_resubscribe' : 'web_initial'}`);

        // Backfill this customer's ID onto the Order if it wasn't set
        // (e.g. walk-up sale where webhook couldn't resolve a customer).
        if (!order.CustomerID) {
            await clientPool.query(
                `UPDATE "Order" SET "CustomerID" = $1, "LastEditedDate" = CURRENT_TIMESTAMP WHERE "ID" = $2`,
                [customerId, order.ID]
            );
        }

        // Fire the ticket SMS(es). sendSms rechecks consent internally as
        // belt-and-suspenders -- the row we just inserted satisfies that
        // check, so this will succeed for a well-configured client
        // (campaign ID + origination number both present in config).
        const tickets = await getTicketsForOrder(clientPool, order.ID);
        const smsResult = await sendTicketSmsForOrder({
            pool: clientPool,
            clientConfig: clientConfig,
            clientId: clientId,
            tickets: tickets,
            toPhone: normalizedPhone
        });

        await clientPool.end();
        return res.json({
            success: true,
            phoneMasked: maskForDisplay(normalizedPhone),
            ticketsSent: smsResult.sent,
            ticketsAttempted: smsResult.attempted,
            resubscribe: isResubscribe
        });

    } catch (err) {
        console.error('POST /api/public/opt-in error:', err);
        if (clientPool) {
            try { await clientPool.end(); } catch (_) {}
        }
        return res.status(500).json({
            success: false,
            message: 'Something went wrong. Please try again in a moment.'
        });
    }
});

  /* end of texting endpoints */

  /** A staff login's data filter as an AND( OR(...) ) SQL block over QRCodeProduct; adds its values to replacements. */
  function dataFilterSql(req, replacements) {
    const filters = req.dataFilter?.datafilters || [];
    const ors = [];
    filters.forEach((filter, i) => {
      const parts = [];
      if (filter.date) {
        parts.push(`DATE("ProductDate") = :f_date_${i}`);
        replacements[`f_date_${i}`] = filter.date;
      }
      if (filter.event) {
        parts.push(`"ProductName" ILIKE :f_event_${i}`);
        replacements[`f_event_${i}`] = eventExactPattern(filter.event);
      }
      if (filter.eventContains) {
        parts.push(`"ProductName" ILIKE :f_econtains_${i}`);
        replacements[`f_econtains_${i}`] = eventContainsPattern(filter.eventContains);
      }
      if (filter.eventType) {
        parts.push(`"ProductType" ILIKE :f_etype_${i}`);
        replacements[`f_etype_${i}`] = normalizeEventType(filter.eventType);
      }
      if (parts.length) ors.push('(' + parts.join(' AND ') + ')');
    });
    return ors.length ? { filterSql: ' AND (' + ors.join(' OR ') + ')', filterApplied: true } : { filterSql: '', filterApplied: false };
  }

  // ---- DASHBOARD WITHOUT SQUARE ----
  // A venue with no Square token (the demo venue, or a self-hoster who hasn't
  // connected Square yet) can't list the day's showtimes from the catalog,
  // so the day's shows are the ones it has sold tickets for. A showing with
  // no tickets yet doesn't appear.
  async function dashboardFromTickets(req, todayStr, tz) {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    const sequelize = QRCodeProduct.sequelize;
    const replacements = { today: todayStr };
    const statusPlaceholders = EXCLUDED_TICKET_STATUSES.map((status, i) => {
      replacements[`exc${i}`] = status;
      return `:exc${i}`;
    });
    const { filterSql, filterApplied } = dataFilterSql(req, replacements);
    const rows = await sequelize.query(`
      SELECT "ProductName", "ProductDetails", "ProductVenue", "ProductID",
             to_char("ProductDate", 'FMHH12:MI AM') AS "displayTime",
             count(*)::int AS "ticketsSold",
             (count(*) FILTER (WHERE "CheckedIn"))::int AS "checkedIn"
      FROM "QRCodeProduct"
      WHERE "ProductDate" >= CAST(:today AS date)
        AND "ProductDate" <  (CAST(:today AS date) + INTERVAL '1 day')
        AND LOWER(COALESCE("Status", '')) NOT IN (${statusPlaceholders.join(', ')})
        ${filterSql}
      GROUP BY "ProductName", "ProductDetails", "ProductVenue", "ProductID", "ProductDate"
      ORDER BY "ProductDate", "ProductName"
      LIMIT 12
    `, { replacements, type: sequelize.QueryTypes.SELECT });
    const events = rows.map(row => {
      const parsed = parseShowtimeString(row.ProductDetails || '');
      return {
        title:       row.ProductName,
        location:    parsed?.location || row.ProductVenue || '',
        displayTime: row.displayTime,
        runtime:     null,
        descriptors: parsed?.descriptors || [],
        itemId:      row.ProductID,
        modifierId:  null,
        ticketsSold: row.ticketsSold,
        checkedIn:   row.checkedIn,
        matchedBy:   'tickets'
      };
    });
    return {
      date: todayStr, timezone: tz, generatedAt: new Date().toISOString(),
      filtered: filterApplied, eventCount: events.length, events, source: 'tickets'
    };
  }
  // ---- END DASHBOARD WITHOUT SQUARE ----

  // ---- DASHBOARD FROM INDIETIX'S OWN SHOWINGS (native events) ----
  // The day's Showing rows, which are never deleted (past ones are marked
  // expired), so any date works: past, today or future. Counts are the
  // showing's tickets by ShowingID, or by the showtime modifier id older
  // tickets store. Cancelled showings are left out. Capacity and seats left
  // come along unless a staff data filter applies (then the counts are only
  // that login's tickets, so seats left would be wrong). Returns null when
  // the venue has no showings that day, or no native event tables.
  async function dashboardFromShowings(req, todayStr) {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    const sequelize = QRCodeProduct.sequelize;
    const replacements = { today: todayStr };
    const statusPlaceholders = EXCLUDED_TICKET_STATUSES.map((status, i) => {
      replacements[`exc${i}`] = status;
      return `:exc${i}`;
    });
    const { filterSql, filterApplied } = dataFilterSql(req, replacements);
    let rows;
    try {
      rows = await sequelize.query(`
        WITH day AS (
          SELECT s."ID", s."EventID", s."StartsAt", s."Venue", s."Descriptors", s."Capacity", s."HeldSeats", s."Status",
                 e."Title", e."Description"
          FROM "Showing" s JOIN "Event" e ON e."ID" = s."EventID"
          WHERE s."StartsAt" >= CAST(:today AS date) AND s."StartsAt" < (CAST(:today AS date) + INTERVAL '1 day')
            AND s."Status" <> 'cancelled' AND e."Status" <> 'draft'
        ),
        mods AS (
          SELECT l."EntityID" AS "ShowingID", l."ExternalID", l."ID" AS "LinkID" FROM "ExternalCatalogLink" l
          WHERE l."EntityType" = 'showing' AND l."ExternalType" = 'MODIFIER' AND l."EntityID" IN (SELECT "ID" FROM day)
        ),
        sold AS (
          SELECT d."ID" AS "ShowingID", q."ID" AS "TicketID", q."CheckedIn"
          FROM day d JOIN "QRCodeProduct" q
            ON q."ShowingID" = d."ID"
            OR EXISTS (SELECT 1 FROM mods m WHERE m."ShowingID" = d."ID"
                       AND q."ProductMetadata" @> jsonb_build_object('modifiers', jsonb_build_array(jsonb_build_object('catalog_object_id', m."ExternalID"))))
          WHERE q."ProductDate" >= (CAST(:today AS date) - INTERVAL '1 day')
            AND q."ProductDate" <  (CAST(:today AS date) + INTERVAL '2 days')
            AND LOWER(COALESCE(q."Status", '')) NOT IN (${statusPlaceholders.join(', ')})
            ${filterSql}
        )
        SELECT d.*, to_char(d."StartsAt", 'FMHH12:MI AM') AS "displayTime",
               (EXTRACT(HOUR FROM d."StartsAt") * 60 + EXTRACT(MINUTE FROM d."StartsAt"))::int AS "sortKey",
               COUNT(DISTINCT sold."TicketID")::int AS "ticketsSold",
               (COUNT(DISTINCT sold."TicketID") FILTER (WHERE sold."CheckedIn"))::int AS "checkedIn",
               (SELECT l."ExternalID" FROM "ExternalCatalogLink" l WHERE l."EntityType" = 'event' AND l."EntityID" = d."EventID" AND l."ExternalType" = 'ITEM' ORDER BY l."ID" DESC LIMIT 1) AS "itemId",
               (SELECT m."ExternalID" FROM mods m WHERE m."ShowingID" = d."ID" ORDER BY m."LinkID" DESC LIMIT 1) AS "modifierId",
               (SELECT array_agg(m."ExternalID") FROM mods m WHERE m."ShowingID" = d."ID") AS "modifierIds"
        FROM day d LEFT JOIN sold ON sold."ShowingID" = d."ID"
        GROUP BY d."ID", d."EventID", d."StartsAt", d."Venue", d."Descriptors", d."Capacity", d."HeldSeats", d."Status", d."Title", d."Description"
        ORDER BY d."StartsAt", d."Title"
      `, { replacements, type: sequelize.QueryTypes.SELECT });
    } catch (error) {
      if (error.original?.code === '42P01' || error.parent?.code === '42P01') return null; // no native event tables yet
      throw error;
    }
    if (rows.length === 0) return null;
    const knownModifierIds = new Set(rows.flatMap(r => r.modifierIds || []));
    const events = rows
      // Same rule as the Square path: a filtered login sees a showing only if it has some of its tickets.
      .filter(r => !filterApplied || r.ticketsSold > 0)
      .map(r => ({
        title:       r.Title,
        location:    r.Venue,
        displayTime: r.displayTime,
        runtime:     extractRuntime(r.Description || ''),
        descriptors: String(r.Descriptors || '').split(',').map(d => d.trim()).filter(Boolean),
        itemId:      r.itemId,
        modifierId:  r.modifierId,
        ticketsSold: r.ticketsSold,
        checkedIn:   r.checkedIn,
        matchedBy:   'showing',
        sortKey:     r.sortKey,
        showingId:   r.ID,
        status:      r.Status,
        ...(filterApplied ? {} : {
          capacity:  r.Capacity,
          heldSeats: r.HeldSeats,
          available: r.Capacity === null ? null : Math.max(0, r.Capacity - r.HeldSeats - r.ticketsSold)
        })
      }));
    return { events, filterApplied, knownModifierIds };
  }
  // ---- END DASHBOARD FROM SHOWINGS ----

  // ---- DASHBOARD FROM SQUARE'S CATALOG ----
  // Square's showtime modifiers for the day, matched to tickets by modifier
  // id (else by title). What the dashboard used for every day before native
  // events; now only for today and later, and only for showtimes IndieTix
  // doesn't have its own copy of (an item never brought in).
  async function squareShowtimeCards(req, showtimes, todayStr, debug, dbg) {
    // ----- Ticket query --------------------------------------------------
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    const sequelize = QRCodeProduct.sequelize;

    // Explicit scalar placeholders for the status exclusion — NO array
    // binding. Each excluded status gets its own :excN replacement.
    const replacements = { today: todayStr };
    const statusPlaceholders = EXCLUDED_TICKET_STATUSES.map((status, i) => {
      replacements[`exc${i}`] = status;
      return `:exc${i}`;
    });

    // Sub-user data filter -> optional AND( OR(...) ) block.
    const { filterSql, filterApplied } = dataFilterSql(req, replacements);

    // ProductDate is `timestamp without time zone`. Bracket today +/- 1 day
    // by casting the bound date string; this is timezone-safe regardless of
    // the Lambda's own clock.
    const sql = `
      SELECT "CheckedIn", "ProductName", "ProductDate", "Status", "ProductMetadata"
      FROM "QRCodeProduct"
      WHERE "ProductDate" >= (CAST(:today AS date) - INTERVAL '1 day')
        AND "ProductDate" <  (CAST(:today AS date) + INTERVAL '2 days')
        AND LOWER(COALESCE("Status", '')) NOT IN (${statusPlaceholders.join(', ')})
        ${filterSql}
    `;

    let ticketRows;
    try {
      ticketRows = await sequelize.query(sql, {
        replacements,
        type: sequelize.QueryTypes.SELECT
      });
    } catch (queryError) {
      console.error('[dashboard] Ticket query failed:', queryError);
      if (debug) Object.assign(dbg, { sql: sql.trim(), replacements });
      throw new Error(`Ticket query failed: ${queryError.message}`);
    }

    console.log(`[dashboard] ${ticketRows.length} ticket row(s) returned`
      + (filterApplied ? ' (filtered)' : ' (unfiltered)') + '.');

    if (debug) {
      dbg.filterApplied = filterApplied;
      dbg.ticketRowCount = ticketRows.length;
      dbg.sampleTicket = ticketRows[0]
        ? {
            ProductName: ticketRows[0].ProductName,
            ProductDate: ticketRows[0].ProductDate,
            Status: ticketRows[0].Status,
            CheckedIn: ticketRows[0].CheckedIn,
            metadataType: typeof ticketRows[0].ProductMetadata,
            modifierIds: extractTicketModifiers(ticketRows[0].ProductMetadata)
              .map(m => m && m.catalog_object_id)
          }
        : null;
    }

    // ----- Aggregate -----------------------------------------------------
    const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const byModifierId = {};
    const byTitle = {};

    for (const row of ticketRows) {
      const isCheckedIn = row.CheckedIn === true;
      const modifiers = extractTicketModifiers(row.ProductMetadata);

      let attributed = false;
      for (const mod of modifiers) {
        const modId = mod && mod.catalog_object_id;
        if (!modId) continue;
        if (!byModifierId[modId]) byModifierId[modId] = { sold: 0, checkedIn: 0 };
        byModifierId[modId].sold += 1;
        if (isCheckedIn) byModifierId[modId].checkedIn += 1;
        attributed = true;
      }
      if (!attributed) {
        const key = norm(row.ProductName);
        if (!byTitle[key]) byTitle[key] = [];
        byTitle[key].push({ sold: 1, checkedIn: isCheckedIn ? 1 : 0 });
      }
    }

    if (debug) {
      dbg.distinctTicketModifierIds = Object.keys(byModifierId);
      dbg.titleFallbackKeys = Object.keys(byTitle);
    }

    const usedTitle = {};
    const events = [];

    for (const st of showtimes) {
      let sold = 0, checkedIn = 0, matchedBy = 'none';

      const exact = byModifierId[st.modifierId];
      if (exact) {
        sold = exact.sold;
        checkedIn = exact.checkedIn;
        matchedBy = 'modifier_id';
      } else {
        const key = norm(st.title);
        const bucket = byTitle[key];
        if (bucket && bucket.length) {
          const idx = usedTitle[key] || 0;
          if (idx < bucket.length) {
            sold = bucket[idx].sold;
            checkedIn = bucket[idx].checkedIn;
            matchedBy = 'title';
          }
          usedTitle[key] = idx + 1;
        }
      }

      if (filterApplied && matchedBy === 'none') continue;

      events.push({
        title:       st.title,
        location:    st.location,
        displayTime: st.displayTime,
        runtime:     st.runtime,
        descriptors: st.descriptors,
        itemId:      st.itemId,
        modifierId:  st.modifierId,
        ticketsSold: sold,
        checkedIn:   checkedIn,
        matchedBy,
        sortKey:     st.sortKey
      });
    }

    return { events, filterApplied };
  }
  // ---- END DASHBOARD FROM SQUARE ----

  app.get('/api/dashboard/today', requireAuth, requirePermission(...PERMS_DOOR), async (req, res) => {
    const debug = req.query.debug === '1' || req.query.debug === 'true';
    const dbg = {};
    let clientPool;
    try {
      clientPool = await createClientDbConnection(req.user.dbName);
      await getClientConfiguration(clientPool, req.user.dbName);
      await clientPool.end();
      clientPool = null;

      const accessToken = globalConfig.SQUARE_ACCESS_TOKEN;
      const tz = globalConfig.VENUE_TIMEZONE || VENUE_TZ_FALLBACK;

      // Optional ?date=YYYY-MM-DD to view a day other than today (dashboard's
      // calendar picker) -- defaults to today in the venue's own timezone.
      // Kept as a plain calendar-date string, never parsed into a Date object
      // for actual use, so it flows into CAST(:today AS date) SQL with no
      // timezone conversion either way.
      const requestedDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      // Date.parse('2026-02-30') doesn't reject an impossible day-of-month --
      // it silently rolls over to 2026-03-02. A native <input type="date">
      // can't actually produce that through the UI, but a direct API call
      // could, so round-trip the parsed value back to Y-M-D and compare.
      const dateMatch = requestedDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const parsedMs = dateMatch ? Date.parse(requestedDate) : NaN;
      const isValidDateStr = !!dateMatch && !isNaN(parsedMs) &&
        new Date(parsedMs).toISOString().slice(0, 10) === requestedDate;
      const venueToday = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'
      }).format(new Date());
      const todayStr = isValidDateStr ? requestedDate : venueToday;
      const isPastDay = todayStr < venueToday;

      console.log(`[dashboard] Building ${isValidDateStr ? 'requested' : 'today'} view for ${todayStr} (${tz})`);

      // 1. IndieTix's own showings: any date.
      const native = await dashboardFromShowings(req, todayStr);
      if (debug) dbg.showings = native ? native.events.length : 0;

      // 2. Square's catalog: today and later only (past showtimes are gone
      //    from Square), and only showtimes IndieTix doesn't have.
      let square = null;
      if (accessToken && !isPastDay) {
        let showtimes = await getShowtimesForDate(accessToken, todayStr);
        if (native) showtimes = showtimes.filter(st => !native.knownModifierIds.has(st.modifierId));
        if (showtimes.length && !native) {
          // A showtime linked to some other IndieTix showing (cancelled, or moved to another day) isn't new either.
          showtimes = await withoutLinkedShowtimes(req, showtimes);
        }
        console.log(`[dashboard] ${showtimes.length} Square showtime(s) not in IndieTix's own showings.`);
        if (debug) {
          dbg.date = todayStr;
          dbg.showtimeCount = showtimes.length;
          dbg.showtimeModifierIds = showtimes.map(s => s.modifierId);
        }
        if (showtimes.length) square = await squareShowtimeCards(req, showtimes, todayStr, debug, dbg);
      }

      // 3. Neither: the day's tickets (a venue without Square, or a day from
      //    before the venue had its own showings).
      if (!native && !(square && square.events.length)) {
        return res.json({ ...(await dashboardFromTickets(req, todayStr, tz)), ...(debug ? { _debug: dbg } : {}) });
      }

      const events = [...(native ? native.events : []), ...(square ? square.events : [])]
        .sort((a, b) => (a.sortKey ?? 0) - (b.sortKey ?? 0) || String(a.title).localeCompare(String(b.title)))
        .slice(0, 12);

      return res.json({
        date:        todayStr,
        timezone:    tz,
        generatedAt: new Date().toISOString(),
        filtered:    Boolean(native?.filterApplied || square?.filterApplied),
        eventCount:  events.length,
        events,
        source:      native && square ? 'showings+square' : native ? 'showings' : 'square',
        ...(debug ? { _debug: dbg } : {})
      });

    } catch (error) {
      console.error('[dashboard] Error building today view:', error);
      if (clientPool) { try { await clientPool.end(); } catch (_) { /* ignore */ } }
      return res.status(500).json({
        error: 'Failed to build dashboard',
        details: error.message
      });
    }
  });

  // Square showtimes whose modifier is linked to any IndieTix showing are
  // IndieTix's; a venue without the tables keeps them all.
  async function withoutLinkedShowtimes(req, showtimes) {
    const dbCredentials = await getDatabaseCredentials(req.user.dbName);
    const { QRCodeProduct } = await initializeModelForClient(req.user.dbName, dbCredentials);
    try {
      const linked = await QRCodeProduct.sequelize.query(
        `SELECT "ExternalID" FROM "ExternalCatalogLink" WHERE "EntityType" = 'showing' AND "ExternalType" = 'MODIFIER' AND "ExternalID" IN (:ids)`,
        { replacements: { ids: showtimes.map(s => s.modifierId) }, type: QRCodeProduct.sequelize.QueryTypes.SELECT });
      const known = new Set(linked.map(r => r.ExternalID));
      return showtimes.filter(st => !known.has(st.modifierId));
    } catch (error) {
      if (error.original?.code === '42P01' || error.parent?.code === '42P01') return showtimes;
      throw error;
    }
  }

})();

// Helper function to parse showtime string
// Format: "Sun 01-18-2026 7:00 PM (Main Theater, Sold Out)"
function parseShowtimeString(showtimeStr) {
  try {
    // Extract date and time
    const dateTimeMatch = showtimeStr.match(/([A-Za-z]+)\s+(\d{2})-(\d{2})-(\d{4})\s+(\d{1,2}):(\d{2})\s+(AM|PM)/);
    if (!dateTimeMatch) return null;
    
    const [, dayOfWeek, month, day, year, hour, minute, ampm] = dateTimeMatch;
    
    // Convert to 24-hour format
    let hour24 = parseInt(hour);
    if (ampm === 'PM' && hour24 !== 12) {
      hour24 += 12;
    } else if (ampm === 'AM' && hour24 === 12) {
      hour24 = 0;
    }
    
    // Extract location and descriptors from parentheses
    const parenthesesMatch = showtimeStr.match(/\(([^)]+)\)/);
    let location = 'Main Theater';  // default
    let descriptors = [];
    
    if (parenthesesMatch) {
      const parts = parenthesesMatch[1].split(',').map(s => s.trim());
      location = parts[0];
      descriptors = parts.slice(1);
    }
    
    return {
      year: parseInt(year),
      month: parseInt(month),
      day: parseInt(day),
      hour: hour24,
      minute: parseInt(minute),
      location,
      descriptors
    };
  } catch (error) {
    console.error('Error parsing showtime string:', showtimeStr, error);
    return null;
  }
}

// Helper function to extract runtime from description
// Looks for patterns like "Runtime: 120 min" or "120 minutes" in description
function extractRuntime(description) {
  const defaultRuntime = 120;  // 2 hours default
  
  if (!description) return defaultRuntime;
  
  // Try to find "Runtime: XXX" pattern
  const runtimeMatch = description.match(/Runtime:\s*(\d+)/i);
  if (runtimeMatch) {
    return parseInt(runtimeMatch[1]);
  }
  
  // Try to find "XXX min" or "XXX minutes"
  const minMatch = description.match(/(\d+)\s*min/i);
  if (minMatch) {
    return parseInt(minMatch[1]);
  }
  
  return defaultRuntime;
}



