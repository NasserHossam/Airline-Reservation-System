// refunds.js – how much of a ticket you get back when you cancel it yourself.
// (When the airline cancels a flight, everyone is refunded in full: that does not use this table.)

const RULES = [
    { hoursBefore: 72, percent: 100, label: 'More than 72 hours before departure' },
    { hoursBefore: 24, percent: 75, label: '24 to 72 hours before departure' },
    { hoursBefore: 2, percent: 50, label: '2 to 24 hours before departure' },
    { hoursBefore: 0, percent: 0, label: 'Less than 2 hours before departure' }
];

/** What a cancellation made now would refund. */
function refundQuote(departure, total, now = new Date()) {
    const hours = (new Date(departure) - now) / 3600000;
    const rule = RULES.find((r) => hours >= r.hoursBefore) || RULES[RULES.length - 1];
    const amount = Math.round(Number(total) * rule.percent) / 100;
    return {
        percent: rule.percent, rule: rule.label,
        amount, kept: Math.round((Number(total) - amount) * 100) / 100,
        paymentStatus: rule.percent === 100 ? 'Refunded' : rule.percent === 0 ? 'Not refunded' : 'Partially refunded'
    };
}

module.exports = { RULES, refundQuote };
