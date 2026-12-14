import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
// Must be imported BEFORE '../src/index.mjs' (see processWebhook.test.mjs).
import {
  startTestEnv, stopTestEnv,
  squareHandlers, resetSquareHandlers,
  resetS3Handlers, resetSesHandlers, resetSmsHandlers, sesHandlers, smsHandlers,
  buildSqsEvent, buildSqsRecord, computeSquareSignature
} from './helpers/webhookHarness.mjs';
import { handler, ticketUnitPrice } from '../src/index.mjs';

// ---- Ticket price without fees ----
// Square Online's "Online Fee" is an APPORTIONED service charge: Square adds
// each line's share to that line's total_money (and total_service_charge_money).
// The saved ticket price (ProductPrice, used by the box-office reports) must be
// the ticket's own price, not the price plus the fee.

const usd = (amount) => ({ amount, currency: 'USD' });

test('ticketUnitPrice: leaves out an apportioned online fee', () => {
  // Liberty Hall order 4518: 2 Adult at $12.50 with a 10% Online Fee.
  assert.equal(ticketUnitPrice({
    quantity: '2', base_price_money: usd(1250), gross_sales_money: usd(2750),
    total_service_charge_money: usd(250), total_money: usd(2750)
  }), 12.5);
  assert.equal(ticketUnitPrice({
    quantity: '1', base_price_money: usd(1000),
    total_service_charge_money: usd(100), total_money: usd(1100)
  }), 10);
});

test('ticketUnitPrice: unchanged for lines without a fee (discounts still count)', () => {
  assert.equal(ticketUnitPrice({ quantity: '3', base_price_money: usd(1100), total_service_charge_money: usd(0), total_money: usd(3300) }), 11);
  assert.equal(ticketUnitPrice({ quantity: '2', base_price_money: usd(1250), total_money: usd(1250) }), 6.25, 'half-price discount');
  assert.equal(ticketUnitPrice({ quantity: '1', base_price_money: usd(1250), total_money: usd(0) }), 0, 'comp');
  assert.equal(ticketUnitPrice({ quantity: '1', base_price_money: usd(1250) }), 12.5, 'no total: base price');
});

// ---- End to end: a recorded online sale with the fee added ----

const CLIENT_ID = 'LHFIXTUREMERCHANT';
const SIG_KEY = 'ticket-price-sig-key';
const WEBHOOK_URL = 'https://example.com/prod/webhook';
let ctx;

before(async () => {
  ctx = await startTestEnv({
    clientId: CLIENT_ID,
    clientConfig: {
      ENV_TYPE: 'prod', SQUARE_SIGNATURE_KEY: SIG_KEY, SQUARE_WEBHOOK_URL: WEBHOOK_URL,
      USE_QR_CODE: 'UseQRCode', DISTRIBUTOR_NAME: 'Distributor', EVENT_TYPE: 'EventType',
      WEB_HEADER_COMPANY: 'Liberty Hall', SEND_SMS: 'false', OWNER_BCC_EMAIL: 'owner@example.com'
    }
  });
});
after(async () => { await stopTestEnv(ctx); });

beforeEach(async () => {
  resetSquareHandlers();
  resetSesHandlers();
  resetSmsHandlers();
  const doc = await PDFDocument.create();
  doc.addPage([1800, 600]);
  resetS3Handlers(Buffer.from(await doc.save()));
  for (const table of ['QRCodeProductToOrder', 'QRCodeProduct', 'Order', 'Customer', 'SmsConsent', 'NoTicketOrder']) {
    await ctx.pgClient.query(`DELETE FROM "${table}"`);
  }
});

// The recorded single online ticket, turned into 2 Adult tickets with a 10%
// Online Fee the way Square reported Liberty Hall's order 4518.
function feeFixture() {
  const fx = JSON.parse(readFileSync(new URL('./fixtures/liberty-hall/online-card-single-no-svc.json', import.meta.url)));
  const order = fx.order.order;
  const line = order.line_items[0];
  Object.assign(line, {
    quantity: '2', gross_sales_money: usd(2750), total_money: usd(2750),
    variation_total_price_money: usd(2500), total_service_charge_money: usd(250)
  });
  for (const m of line.modifiers) m.quantity = '2';
  order.service_charges = [{
    uid: 'fee', name: 'Online Fee', percentage: '10.0', applied_money: usd(250), total_money: usd(250),
    calculation_phase: 'APPORTIONED_PERCENTAGE_PHASE', taxable: true, total_tax_money: usd(0),
    type: 'CUSTOM', treatment_type: 'APPORTIONED_TREATMENT', scope: 'ORDER'
  }];
  order.total_money = usd(2750);
  order.total_service_charge_money = usd(250);
  order.net_amounts.total_money = usd(2750);
  order.net_amounts.service_charge_money = usd(250);
  for (const t of order.tenders || []) t.amount_money = usd(2750);
  fx.payment.payment.amount_money = usd(2750);
  fx.payment.payment.total_money = usd(2750);
  return fx;
}

const ok = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
const notFound = () => ({ ok: false, status: 404, json: async () => ({ errors: [{ code: 'NOT_FOUND' }] }), text: async () => 'not found' });

test('a Square Online order with an online fee saves each ticket at its own price', async () => {
  const fx = feeFixture();
  squareHandlers.getPayment = async (id) => (id === fx.payment.payment.id ? ok(fx.payment) : notFound());
  squareHandlers.getOrder = async (id) => (id === fx.order.order.id ? ok(fx.order) : notFound());
  squareHandlers.getCustomer = async (id) => (fx.customer?.customer?.id === id ? ok(fx.customer) : notFound());
  squareHandlers.batchRetrieveCatalog = async () => ok(fx.catalog);
  squareHandlers.getCatalogObject = async (id) => {
    const selections = fx.selectionDefinitions[id];
    if (!selections) return notFound();
    return ok({ object: { id, type: 'CUSTOM_ATTRIBUTE_DEFINITION', custom_attribute_definition_data: { selection_config: { allowed_selections: selections } } } });
  };
  sesHandlers.sendRawEmail = async () => ({ MessageId: 'mock-ses-id' });
  smsHandlers.sendTextMessage = async () => ({ MessageId: 'mock-sms-id' });

  const body = JSON.stringify(fx.webhook);
  const record = buildSqsRecord(fx.webhook, { 'x-square-hmacsha256-signature': computeSquareSignature(WEBHOOK_URL, body, SIG_KEY) });
  const result = await handler(buildSqsEvent([record]));
  assert.equal(JSON.parse(result.body).results.success, 1);

  const tickets = await ctx.pgClient.query(`SELECT "ProductPrice", "ProductSeatCode" FROM "QRCodeProduct" ORDER BY "ID"`);
  assert.equal(tickets.rows.length, 2);
  for (const row of tickets.rows) {
    assert.equal(row.ProductSeatCode, 'Adult');
    assert.equal(Number(row.ProductPrice), 12.5, 'the $1.25 fee share is not part of the ticket price');
  }
});
