import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// ---- Orders page: the refund amount follows the checked tickets ----
// order.js's "REFUND AMOUNT FOLLOWS TICKETS" block. Liberty Hall order 4560
// (2026-12-18): $37.50, all three tickets' worth, was refunded with one of
// the three tickets left unchecked, so the box office report still counted
// that ticket as sold.

const source = readFileSync(new URL('../src/public/order.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../src/public/order.html', import.meta.url), 'utf8');
const blocks = ['REFUND WITHOUT FEES', 'REFUND AMOUNT FOLLOWS TICKETS'].map((name) => {
  const m = source.match(new RegExp(`// ---- ${name} ----[\\s\\S]*?// ---- END ${name} ----`));
  assert.ok(m, `order.js has the ${name} block`);
  return m[0];
});
const sandbox = { console };
vm.runInNewContext(`${blocks.join('\n')}\nthis.refundCentsForTickets = refundCentsForTickets; this.refundMismatchWarning = refundMismatchWarning;`, sandbox);

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
// Order 4560: 3 Adult at $12.50 + $3.75 Online Fee = $41.25.
const dune = (checked) => [1, 2, 3].map((n) => ({ priceCents: 1250, checked: checked.includes(n) }));

test('order 4560, all three checked: the tickets (or everything with "Also refund the fee"), as before', () => {
  assert.equal(sandbox.refundCentsForTickets(4125, 375, false, dune([1, 2, 3])), 3750);
  assert.equal(sandbox.refundCentsForTickets(4125, 375, true, dune([1, 2, 3])), 4125);
});

test('order 4560, two of three checked: just those two ($25), plus their share of the fee when ticked', () => {
  assert.equal(sandbox.refundCentsForTickets(4125, 375, false, dune([1, 2])), 2500);
  assert.equal(sandbox.refundCentsForTickets(4125, 375, true, dune([1, 2])), 2750);
  assert.equal(sandbox.refundCentsForTickets(4125, 375, false, dune([])), 0);
});

test('tickets not loaded, or an order with no valid tickets: the whole-order default', () => {
  assert.equal(sandbox.refundCentsForTickets(4125, 375, false, null), 3750);
  assert.equal(sandbox.refundCentsForTickets(4125, 375, false, []), 3750);
});

test('the amount never goes past the order total', () => {
  const pricey = [{ priceCents: 5000, checked: true }, { priceCents: 5000, checked: false }];
  assert.equal(sandbox.refundCentsForTickets(3000, 0, false, pricey), 3000);
});

test('what happened on 4560 ($37.50 with two of three checked) asks for a second look', () => {
  const warning = sandbox.refundMismatchWarning(3750, 2500, dune([1, 2]), money);
  assert.match(warning, /You're refunding \$37\.50/);
  assert.match(warning, /2 of 3 tickets checked come to \$25\.00/);
  assert.match(warning, /extra \$12\.50 goes back without cancelling a ticket/);
});

test('less money than the checked tickets, or no tickets checked, also ask', () => {
  assert.match(sandbox.refundMismatchWarning(1000, 2500, dune([1, 2]), money), /\$15\.00 less than they cost/);
  assert.match(sandbox.refundMismatchWarning(1250, 0, dune([]), money), /No tickets are checked, so \$12\.50 goes back and all 3 tickets stay valid/);
});

test('a matching amount, or tickets that never loaded, need no warning', () => {
  assert.equal(sandbox.refundMismatchWarning(2500, 2500, dune([1, 2]), money), null);
  assert.equal(sandbox.refundMismatchWarning(3750, 3750, dune([1, 2, 3]), money), null);
  assert.equal(sandbox.refundMismatchWarning(3750, 3750, null, money), null);
});

test('the refund window is wired up: amount follows the boxes, a mismatch is confirmed before anything is sent', () => {
  assert.match(source, /refundModalTicketsList\.onchange = updateRefundAmountFromTickets/);
  assert.match(source, /refundModalIncludeFees\.onchange = updateRefundAmountFromTickets/);
  assert.match(source, /refundMismatchWarning\(refundAmountCents, expectedRefundCents\(\), refundTicketSelection\(\), formatAmount\)/);
  assert.match(source, /if \(mismatch && !\(await UIDialogs\.showConfirm\(/);
  // the confirmation comes before the refund request
  assert.ok(source.indexOf('if (mismatch && !(await UIDialogs.showConfirm(') < source.indexOf('/api/orders/${currentRefundOrderId}/refund'));
  assert.match(html, /id="refund-modal-ticket-summary"/);
});
