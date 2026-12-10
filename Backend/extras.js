// extras.js – optional extras (extra baggage, meal) and the one price list the server charges from.
// The website fetches this list from GET /api/extras, so prices are only ever defined here.

const BAGGAGE = [
    { kg: 0, label: 'No extra baggage', price: 0 },
    { kg: 10, label: '+10 kg', price: 15 },
    { kg: 20, label: '+20 kg', price: 28 },
    { kg: 30, label: '+30 kg', price: 40 }
];

const MEALS = [
    { id: 'Standard', label: 'Standard', price: 0 },
    { id: 'Vegetarian', label: 'Vegetarian', price: 0 },
    { id: 'Vegan', label: 'Vegan', price: 0 },
    { id: 'Halal', label: 'Halal', price: 0 },
    { id: 'Gluten-free', label: 'Gluten-free', price: 0 },
    { id: 'Kids', label: 'Kids meal', price: 0 },
    { id: 'Premium', label: 'Premium meal', price: 15 }
];

// Checked baggage that comes with the ticket, in kg.
const INCLUDED_BAGGAGE = { Economy: 20, Business: 30, First: 40, 'First Class': 40 };
const includedBaggage = (className) => INCLUDED_BAGGAGE[className] || 20;

/**
 * Price of one passenger's extras on one flight. Returns null for unknown choices.
 * @returns {{ baggageKg: number, meal: string, amount: number } | null}
 */
function priceExtras(baggageKg, meal) {
    const bag = BAGGAGE.find((b) => b.kg === Number(baggageKg || 0));
    const m = MEALS.find((x) => x.id === (meal || 'Standard'));
    if (!bag || !m) return null;
    return { baggageKg: bag.kg, meal: m.id, amount: bag.price + m.price };
}

module.exports = { BAGGAGE, MEALS, includedBaggage, priceExtras };
