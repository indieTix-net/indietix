import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// ---- Orders page: refunds leave out the online fee by default ----
// order.js's "REFUND WITHOUT FEES" block. A Square Online order carries an
// "Online Fee" service charge; refunding the order should give back the
// tickets, not the fee, unless staff choose to.

const source = readFileSync(new URL('../src/public/order.js', import.meta.url), 'utf8');
const block = source.match(/\/\/ ---- REFUND WITHOUT FEES ----[\s\S]*?\/\/ ---- END REFUND WITHOUT FEES ----/);
assert.ok(block, 'order.js has the REFUND WITHOUT FEES block');
const sandbox = { console };
vm.runInNewContext(`${block[0]}\nthis.extractServiceCharges = extractServiceCharges; this.refundDefaultCents = refundDefaultCents;`, sandbox);

const usd = (amount) => ({ amount, currency: 'USD' });

// Liberty Hall order 4518: 2 Adult at $12.50 + 10% Online Fee = $27.50.
const order4518 = {
  order: {
    total_money: usd(2750),
    total_service_charge_money: usd(250),
    service_charges: [{ name: 'Online Fee', applied_money: usd(250), total_money: usd(250) }]
  }
};

test('an order with an online fee: refund defaults to the tickets only', () => {
  const fees = sandbox.extractServiceCharges(JSON.stringify(order4518));
  assert.equal(fees.cents, 250);
  assert.deepEqual([...fees.names], ['Online Fee']);
  assert.equal(sandbox.refundDefaultCents(2750, fees.cents, false), 2500);
  assert.equal(sandbox.refundDefaultCents(2750, fees.cents, true), 2750, '"Also refund the fee" gives the full total');
});

test('orders without a fee (register sales, $0 shipping lines) refund the full total', () => {
  const register = { order: { total_money: usd(1250), total_service_charge_money: usd(0) } };
  const shipping = { order: { total_money: usd(3300), total_service_charge_money: usd(0), service_charges: [{ name: 'Shipping', total_money: usd(0) }] } };
  for (const o of [register, shipping]) {
    const fees = sandbox.extractServiceCharges(o);
    assert.equal(fees.cents, 0);
    assert.equal(fees.names.length, 0);
    assert.equal(sandbox.refundDefaultCents(o.order.total_money.amount, fees.cents, false), o.order.total_money.amount);
  }
  assert.equal(sandbox.extractServiceCharges(null).cents, 0);
  assert.equal(sandbox.extractServiceCharges('not json').cents, 0);
});

test('a fee as large as the order never makes the default $0', () => {
  assert.equal(sandbox.refundDefaultCents(250, 250, false), 250);
});
