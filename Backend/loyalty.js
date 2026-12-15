// loyalty.js – loyalty tiers and promo codes. Points are never stored: they are worked out from
// the account's bookings, so a cancelled booking removes its points and nothing can drift.

const TIERS = [
    { name: 'Bronze', min: 0, discount: 0 },
    { name: 'Silver', min: 1000, discount: 3 },
    { name: 'Gold', min: 3000, discount: 5 },
    { name: 'Platinum', min: 6000, discount: 8 }
];
const MAX_TOTAL_DISCOUNT = 30;   // loyalty + promo together never take more than this off the fare (%)

const tierFor = (points) => [...TIERS].reverse().find((t) => points >= t.min) || TIERS[0];

/** One point per whole dollar spent on bookings that are still valid. */
async function pointsFor(db, email) {
    const [rows] = await db.query(
        `SELECT COALESCE(SUM(FLOOR(b.Total_Amount)), 0) AS pts
         FROM Booking b INNER JOIN Passenger p ON b.PassengerID = p.PassengerID
         WHERE p.Email = ? AND b.Booking_Status IN ('Confirmed', 'Completed')`,
        [email]
    );
    return Number(rows[0].pts) || 0;
}

async function loyaltyFor(db, email) {
    const points = await pointsFor(db, email);
    const tier = tierFor(points);
    const next = TIERS.find((t) => t.min > points) || null;
    return {
        points, tier: tier.name, discountPercent: tier.discount,
        nextTier: next ? next.name : null, pointsToNext: next ? next.min - points : 0,
        tiers: TIERS
    };
}

const normaliseCode = (c) => String(c || '').trim().toUpperCase();

/** Looks a code up without using it. Returns { code, percentOff } or throws a message for the user. */
async function checkPromo(db, rawCode) {
    const code = normaliseCode(rawCode);
    if (!code) return null;
    const [rows] = await db.query('SELECT * FROM Promo_Code WHERE Code = ?', [code]);
    const p = rows[0];
    if (!p || !p.Active) throw new Error('That promo code is not valid');
    if (p.Expires_At && new Date(p.Expires_At) < new Date(new Date().toDateString())) throw new Error('That promo code has expired');
    if (p.Max_Uses != null && p.Used_Count >= p.Max_Uses) throw new Error('That promo code has been used up');
    return { code: p.Code, percentOff: p.Percent_Off };
}

/** Uses one redemption inside a booking transaction. False when the code ran out meanwhile. */
async function redeemPromo(conn, code) {
    const [r] = await conn.query(
        `UPDATE Promo_Code SET Used_Count = Used_Count + 1
         WHERE Code = ? AND Active = 1 AND (Max_Uses IS NULL OR Used_Count < Max_Uses)
           AND (Expires_At IS NULL OR Expires_At >= CURDATE())`,
        [normaliseCode(code)]
    );
    return r.affectedRows === 1;
}

module.exports = { TIERS, MAX_TOTAL_DISCOUNT, tierFor, pointsFor, loyaltyFor, checkPromo, redeemPromo, normaliseCode };
