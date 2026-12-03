import { test } from 'node:test';
import assert from 'node:assert/strict';
import { squareOnlineItemUrl } from '../src/index.mjs';

test('squareOnlineItemUrl: store address + name slug + item id', () => {
  assert.equal(squareOnlineItemUrl('https://shop.example.com', 'The Night Train (1959)', 'ITEM1'),
    'https://shop.example.com/product/the-night-train-1959-/ITEM1');
});

test('squareOnlineItemUrl: a trailing slash or /product on the store address gives one /product', () => {
  for (const store of ['https://shop.example.com/', 'https://shop.example.com/product', 'https://shop.example.com/product/', ' https://shop.example.com/Product ']) {
    assert.equal(squareOnlineItemUrl(store, 'Jazz Night', 'ITEM2'), 'https://shop.example.com/product/jazz-night/ITEM2', store);
  }
});

test('squareOnlineItemUrl: no link without a real store address or an item id', () => {
  assert.equal(squareOnlineItemUrl('', 'Jazz Night', 'ITEM2'), null);
  assert.equal(squareOnlineItemUrl(undefined, 'Jazz Night', 'ITEM2'), null);
  assert.equal(squareOnlineItemUrl('shop.example.com', 'Jazz Night', 'ITEM2'), null);
  assert.equal(squareOnlineItemUrl('https://', 'Jazz Night', 'ITEM2'), null);
  assert.equal(squareOnlineItemUrl('https://shop.example.com', 'Jazz Night', ''), null);
  assert.equal(squareOnlineItemUrl('https://shop.example.com', 'Jazz Night', null), null);
});

test('squareOnlineItemUrl: a missing name still links (empty slug, as before)', () => {
  assert.equal(squareOnlineItemUrl('https://shop.example.com', undefined, 'ITEM3'), 'https://shop.example.com/product//ITEM3');
});
