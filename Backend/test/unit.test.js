// Pure logic: no database or server needed.
const { test } = require('node:test');
const assert = require('node:assert');
const { refundQuote } = require('../refunds');
const { tierFor } = require('../loyalty');
const { priceExtras, includedBaggage } = require('../extras');

const NOW = new Date('2030-01-01T00:00:00Z');
const inHours = (h) => new Date(NOW.getTime() + h * 3600000);

test('refund percentage depends on the notice given', () => {
    const cases = [[100, 100], [72, 100], [71.9, 75], [24, 75], [23.9, 50], [2, 50], [1.9, 0], [0, 0], [-5, 0]];
    for (const [hours, percent] of cases) {
        assert.strictEqual(refundQuote(inHours(hours), 400, NOW).percent, percent, `${hours}h before departure`);
    }
});

test('refunded and kept amounts add up to the price paid', () => {
    const q = refundQuote(inHours(30), 375.55, NOW);
    assert.strictEqual(q.amount, 281.66);
    assert.strictEqual(Math.round((q.amount + q.kept) * 100), 37555);
    assert.strictEqual(q.paymentStatus, 'Partially refunded');
});

test('loyalty tiers start at their thresholds', () => {
    assert.strictEqual(tierFor(0).name, 'Bronze');
    assert.strictEqual(tierFor(999).name, 'Bronze');
    assert.strictEqual(tierFor(1000).name, 'Silver');
    assert.strictEqual(tierFor(3000).name, 'Gold');
    assert.strictEqual(tierFor(6000).name, 'Platinum');
});

test('extras are priced from the server list and unknown choices are rejected', () => {
    assert.strictEqual(priceExtras(0, 'Standard').amount, 0);
    assert.strictEqual(priceExtras(20, 'Premium').amount, 43);
    assert.strictEqual(priceExtras(15, 'Standard'), null);
    assert.strictEqual(priceExtras(10, 'Lobster'), null);
    assert.strictEqual(includedBaggage('Business'), 30);
});
