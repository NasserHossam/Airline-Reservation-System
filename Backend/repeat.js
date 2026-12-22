// repeat.js – dates for "add this flight every day / every week".
const STEP_DAYS = { daily: 1, weekly: 7 };
const MAX_OCCURRENCES = 60;

// Moves the date part of "YYYY-MM-DD..." by whole days and keeps the rest (the clock time) as typed,
// so a daylight-saving change never moves a departure by an hour.
function shiftDate(value, days) {
    const text = String(value);
    const [y, m, d] = text.slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10) + text.slice(10);
}

/**
 * The flights an admin request stands for: just one, or a daily/weekly series.
 * @returns {{ flightDate, departureTime, arrivalTime }[]}; throws an Error with a message for the user.
 */
function occurrences({ flightDate, departureTime, arrivalTime, repeat, count }) {
    if (!repeat || repeat === 'none') return [{ flightDate, departureTime, arrivalTime }];
    const step = STEP_DAYS[repeat];
    if (!step) throw new Error('Repeat must be daily or weekly');
    const n = Number(count);
    if (!Number.isInteger(n) || n < 2 || n > MAX_OCCURRENCES) {
        throw new Error(`Number of flights must be between 2 and ${MAX_OCCURRENCES}`);
    }
    const iso = /^\d{4}-\d{2}-\d{2}/;
    if (![flightDate, departureTime, arrivalTime].every((v) => iso.test(String(v)))) {
        throw new Error('Dates must be in YYYY-MM-DD format');
    }
    return Array.from({ length: n }, (_, i) => ({
        flightDate: shiftDate(flightDate, i * step),
        departureTime: shiftDate(departureTime, i * step),
        arrivalTime: shiftDate(arrivalTime, i * step)
    }));
}

module.exports = { occurrences, shiftDate, MAX_OCCURRENCES };
