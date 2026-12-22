// End-to-end: the real server and a real (throw-away) database.
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const { setup, api, createUser } = require('./helpers');

const BASE_PRICE = 375;     // Economy fare 350 + 25 tax

describe('booking, pricing and refunds', () => {
    let ctx, alice, bob, admin, flightId, economy, economyTypeId, businessTypeId, businessSeat;
    let passport = 0;

    const newPassenger = async (token) => {
        const res = await api('POST', '/passengers/create', {
            token,
            body: { fname: 'Pat', lname: 'Traveller', dob: '1990-01-01', nationality: 'Egyptian', passport: `T${Date.now()}${++passport}`, gender: 'F' }
        });
        assert.strictEqual(res.status, 201, JSON.stringify(res.data));
        return res.data.passenger.PassengerID;
    };
    const ticket = async (token, seatId, extra = {}) => api('POST', '/bookings/create', {
        token,
        body: { passengerId: await newPassenger(token), flightId, seatId, ticketTypeId: economyTypeId, paymentMethodId: 1, ...extra }
    });
    const departIn = (hours) => ctx.db.query(
        'UPDATE Flight SET Departure_Time = DATE_ADD(NOW(), INTERVAL ? MINUTE), Arrival_Time = DATE_ADD(NOW(), INTERVAL ? MINUTE) WHERE FlightID = ?',
        [Math.round(hours * 60), Math.round(hours * 60) + 120, flightId]
    );
    const bookedSeats = async (seatId) => {
        const [rows] = await ctx.db.query('SELECT Is_Booked FROM Flight_Seat WHERE FlightID = ? AND SeatID = ?', [flightId, seatId]);
        return rows[0] ? Number(rows[0].Is_Booked) : 0;
    };

    before(async () => {
        ctx = await setup();
        alice = await createUser(ctx.db, 'alice@airline.test');
        bob = await createUser(ctx.db, 'bob@airline.test');
        admin = await createUser(ctx.db, 'admin@airline.test', 'Admin');

        const [[flight]] = await ctx.db.query("SELECT FlightID, AircraftID FROM Flight WHERE Flight_Number = 'MS100'");
        flightId = flight.FlightID;
        await departIn(240);
        const [seats] = await ctx.db.query('SELECT SeatID, Seat_Class FROM Seat WHERE AircraftID = ? ORDER BY SeatID', [flight.AircraftID]);
        economy = seats.filter((s) => s.Seat_Class === 'Economy').map((s) => s.SeatID);
        businessSeat = seats.find((s) => s.Seat_Class === 'Business').SeatID;
        const [types] = await ctx.db.query('SELECT TicketTypeID, Type_Name FROM Ticket_Type');
        economyTypeId = types.find((t) => t.Type_Name === 'Economy').TicketTypeID;
        businessTypeId = types.find((t) => t.Type_Name === 'Business').TicketTypeID;
    });
    after(async () => { if (ctx) await ctx.teardown(); });

    test('the price comes from the database, not from the client', async () => {
        const res = await ticket(alice, economy[0], { totalAmount: 1, price: 1 });
        assert.strictEqual(res.status, 201, JSON.stringify(res.data));
        assert.strictEqual(Number(res.data.booking.Total_Amount), BASE_PRICE);
        assert.strictEqual(await bookedSeats(economy[0]), 1);
    });

    test('extras are added to the price', async () => {
        const res = await ticket(alice, economy[1], { baggageKg: 20, meal: 'Premium' });
        assert.strictEqual(Number(res.data.booking.Total_Amount), BASE_PRICE + 28 + 15);
    });

    test('a ticket class must match the seat', async () => {
        const res = await ticket(alice, businessSeat);
        assert.strictEqual(res.status, 400);
        assert.strictEqual(await bookedSeats(businessSeat), 0);
    });

    test('a taken seat cannot be booked again', async () => {
        const res = await ticket(bob, economy[0]);
        assert.strictEqual(res.status, 409);
    });

    test('two buyers racing for one seat: exactly one wins', async () => {
        const seat = economy[2];
        const results = await Promise.all([ticket(alice, seat), ticket(bob, seat)]);
        assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 409]);
        const [[count]] = await ctx.db.query(
            "SELECT COUNT(*) AS n FROM Booking b INNER JOIN Booking_Seat s ON s.BookingID = b.BookingID WHERE b.FlightID = ? AND s.SeatID = ? AND b.Booking_Status = 'Confirmed'",
            [flightId, seat]
        );
        assert.strictEqual(count.n, 1);
    });

    test('a multi-ticket order is all or nothing', async () => {
        const body = {
            paymentMethodId: 1,
            items: [
                { passengerId: await newPassenger(alice), flightId, seatId: economy[3], ticketTypeId: economyTypeId },
                { passengerId: await newPassenger(alice), flightId, seatId: economy[0], ticketTypeId: economyTypeId }
            ]
        };
        const res = await api('POST', '/bookings/create-batch', { token: alice, body });
        assert.strictEqual(res.status, 409, JSON.stringify(res.data));
        assert.strictEqual(await bookedSeats(economy[3]), 0);
    });

    test('nobody can cancel or read another account\'s booking', async () => {
        const booked = await ticket(alice, economy[4]);
        const id = booked.data.booking.BookingID;
        assert.strictEqual((await api('PUT', `/bookings/${id}/cancel`, { token: bob })).status, 404);
        assert.strictEqual((await api('GET', `/bookings/${id}/refund-quote`, { token: bob })).status, 404);
    });

    for (const [hours, percent, seatIndex, paymentStatus] of [
        [100, 100, 5, 'Refunded'], [30, 75, 6, 'Partially refunded'], [5, 50, 7, 'Partially refunded'], [1, 0, 8, 'Not refunded']
    ]) {
        test(`cancelling ${hours}h before departure refunds ${percent}% and frees the seat`, async () => {
            await departIn(240);
            const booked = await ticket(alice, economy[seatIndex]);
            assert.strictEqual(booked.status, 201, JSON.stringify(booked.data));
            const { BookingID, Total_Amount } = booked.data.booking;
            await departIn(hours);
            const res = await api('PUT', `/bookings/${BookingID}/cancel`, { token: alice });
            assert.strictEqual(res.status, 200, JSON.stringify(res.data));
            assert.strictEqual(res.data.refund.percent, percent);
            assert.strictEqual(res.data.refund.amount, Math.round(Number(Total_Amount) * percent) / 100);
            const [[pay]] = await ctx.db.query('SELECT Payment_Status FROM Payment WHERE BookingID = ?', [BookingID]);
            assert.strictEqual(pay.Payment_Status, paymentStatus);
            assert.strictEqual(await bookedSeats(economy[seatIndex]), 0);
            assert.strictEqual((await api('PUT', `/bookings/${BookingID}/cancel`, { token: alice })).status, 400, 'no second refund');
            await departIn(240);
        });
    }

    test('a departed flight cannot be booked', async () => {
        await departIn(-1);
        const res = await ticket(alice, economy[9]);
        await departIn(240);
        assert.strictEqual(res.status, 400);
    });

    test('a promo code lowers the fare and stops at its usage limit', async () => {
        const created = await api('POST', '/admin/promos', { token: admin, body: { code: 'TEST10', percentOff: 10, maxUses: 1 } });
        assert.strictEqual(created.status, 201, JSON.stringify(created.data));
        const first = await ticket(bob, economy[10], { promoCode: 'test10' });
        assert.strictEqual(Number(first.data.booking.Total_Amount), BASE_PRICE - 35);
        const second = await ticket(bob, economy[11], { promoCode: 'TEST10' });
        assert.strictEqual(second.status, 400);
    });

    test('upgrading charges only the fare difference', async () => {
        const booked = await ticket(bob, economy[12]);
        const id = booked.data.booking.BookingID;
        const res = await api('PUT', `/bookings/${id}/upgrade`, { token: bob, body: { ticketTypeId: businessTypeId } });
        assert.strictEqual(res.status, 200, JSON.stringify(res.data));
        const [[row]] = await ctx.db.query('SELECT b.Total_Amount, p.Amount FROM Booking b INNER JOIN Payment p ON p.BookingID = b.BookingID WHERE b.BookingID = ?', [id]);
        assert.strictEqual(Number(row.Total_Amount), 1225);
        assert.strictEqual(Number(row.Amount), 1225);
        assert.strictEqual(await bookedSeats(economy[12]), 0);
    });

    test('a repeating flight creates a series with seats and skips dates already taken', async () => {
        const [[src]] = await ctx.db.query('SELECT RouteID, AircraftID, FlightStatusID FROM Flight WHERE FlightID = ?', [flightId]);
        const body = {
            flightNumber: 'RP900', routeId: src.RouteID, aircraftId: src.AircraftID, flightStatusId: src.FlightStatusID,
            flightDate: '2031-03-01', departureTime: '2031-03-01T08:00', arrivalTime: '2031-03-01T10:00', repeat: 'daily', count: 3
        };
        const first = await api('POST', '/admin/flights', { token: admin, body });
        assert.strictEqual(first.status, 201, JSON.stringify(first.data));
        assert.strictEqual(first.data.flightIds.length, 3);
        const [[seats]] = await ctx.db.query('SELECT COUNT(*) AS n FROM Flight_Seat WHERE FlightID = ?', [first.data.flightIds[2]]);
        assert.ok(seats.n > 0);
        const again = await api('POST', '/admin/flights', { token: admin, body: { ...body, count: 4 } });
        assert.strictEqual(again.data.flightIds.length, 1);
        assert.strictEqual(again.data.skipped.length, 3);
        assert.strictEqual((await api('POST', '/admin/flights', { token: admin, body })).status, 409);
    });

    test('admin changes are logged, and only admins can read the log', async () => {
        await departIn(240);
        const booked = await ticket(alice, economy[13]);
        await api('PUT', `/bookings/${booked.data.booking.BookingID}/cancel`, { token: admin });
        const own = await ticket(alice, economy[14]);
        await api('PUT', `/bookings/${own.data.booking.BookingID}/cancel`, { token: alice });
        const log = await api('GET', '/admin/activity', { token: admin });
        assert.strictEqual(log.status, 200, JSON.stringify(log.data));
        const actions = log.data.activity.map((a) => a.Action);
        assert.ok(actions.includes('Promo code created'));
        assert.ok(actions.includes('Flight added'));
        assert.strictEqual(actions.filter((a) => a === 'Booking cancelled').length, 1, 'only the admin\'s cancellation');
        assert.strictEqual((await api('GET', '/admin/activity', { token: alice })).status, 403);
    });

    test('admin pages are closed to ordinary users', async () => {
        assert.strictEqual((await api('GET', '/admin/bookings', { token: alice })).status, 403);
        assert.strictEqual((await api('GET', '/admin/bookings')).status, 401);
    });
});
