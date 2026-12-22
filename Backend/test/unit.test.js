// Pure logic: no database or server needed.
const { test } = require('node:test');
const assert = require('node:assert');
const { refundQuote } = require('../refunds');
const { tierFor } = require('../loyalty');
const { priceExtras, includedBaggage } = require('../extras');
const { occurrences } = require('../repeat');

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

test('a weekly series keeps the clock time and rolls over month and year ends', () => {
    const list = occurrences({ flightDate: '2030-12-24', departureTime: '2030-12-24T23:30', arrivalTime: '2030-12-25T01:00', repeat: 'weekly', count: 3 });
    assert.deepStrictEqual(list.map((f) => f.flightDate), ['2030-12-24', '2030-12-31', '2031-01-07']);
    assert.strictEqual(list[2].departureTime, '2031-01-07T23:30');
    assert.strictEqual(list[2].arrivalTime, '2031-01-08T01:00');
});

test('a series has sensible limits', () => {
    const base = { flightDate: '2030-01-01', departureTime: '2030-01-01T08:00', arrivalTime: '2030-01-01T10:00' };
    assert.strictEqual(occurrences(base).length, 1);
    assert.throws(() => occurrences({ ...base, repeat: 'daily', count: 61 }));
    assert.throws(() => occurrences({ ...base, repeat: 'daily', count: 1 }));
    assert.throws(() => occurrences({ ...base, repeat: 'hourly', count: 3 }));
});
