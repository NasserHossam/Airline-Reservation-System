// schema.js – adds the columns the newer features need, if the database does not have them yet.
// It is safe to run on every start (it only changes what is missing), so an older database
// upgrades itself. The same changes are written out in Database/migration_features.sql.

const COLUMNS = [
    ['Booking', 'Checked_In', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['Booking', 'Checked_In_At', 'DATETIME NULL'],
    ['Booking', 'Baggage_Kg', 'INT NOT NULL DEFAULT 0'],
    ['Booking', 'Meal', "VARCHAR(20) NOT NULL DEFAULT 'Standard'"],
    ['Booking', 'Extras_Amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0'],
    ['Booking', 'Reminder_Sent', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['Booking', 'Discount_Amount', 'DECIMAL(10,2) NOT NULL DEFAULT 0'],
    ['Booking', 'Promo_Code', 'VARCHAR(30) NULL'],
    ['Booking', 'Refund_Amount', 'DECIMAL(10,2) NULL'],
    ['Airport', 'Latitude', 'DECIMAL(9,6) NULL'],
    ['Airport', 'Longitude', 'DECIMAL(9,6) NULL']
];

// New tables (created only when missing)
const TABLES = [
    `CREATE TABLE IF NOT EXISTS Promo_Code (
        PromoID INT AUTO_INCREMENT PRIMARY KEY,
        Code VARCHAR(30) NOT NULL UNIQUE,
        Percent_Off INT NOT NULL,
        Expires_At DATE NULL,
        Max_Uses INT NULL,
        Used_Count INT NOT NULL DEFAULT 0,
        Active TINYINT(1) NOT NULL DEFAULT 1,
        Created_At DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS Waitlist (
        WaitlistID INT AUTO_INCREMENT PRIMARY KEY,
        Email VARCHAR(100) NOT NULL,
        FlightID INT NOT NULL,
        TicketTypeID INT NOT NULL,
        Created_At DATETIME DEFAULT CURRENT_TIMESTAMP,
        Notified_At DATETIME NULL,
        UNIQUE KEY uq_waitlist (Email, FlightID, TicketTypeID)
    )`,
    `CREATE TABLE IF NOT EXISTS Admin_Log (
        LogID INT AUTO_INCREMENT PRIMARY KEY,
        Admin_Email VARCHAR(100) NOT NULL,
        Action VARCHAR(40) NOT NULL,
        Details VARCHAR(500) NOT NULL,
        Created_At DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
];

// Positions of well-known airports (used to draw the route map). Add yours with an UPDATE if needed.
const AIRPORT_POSITIONS = {
    CAI: [30.1219, 31.4056], HBE: [30.9177, 29.6964], DXB: [25.2532, 55.3657], JED: [21.6796, 39.1565],
    LHR: [51.47, -0.4543], JFK: [40.6413, -73.7781], CDG: [49.0097, 2.5479], RUH: [24.9576, 46.6988],
    DOH: [25.2731, 51.6081], IST: [41.2753, 28.7519], FRA: [50.0379, 8.5622], AMS: [52.3105, 4.7683],
    MAD: [40.4983, -3.5676], FCO: [41.8003, 12.2389], LAX: [33.9416, -118.4085], SSH: [27.9773, 34.395],
    HRG: [27.1783, 33.7994], LXR: [25.671, 32.7066], ASW: [23.9644, 32.82], AUH: [24.433, 54.6511],
    KWI: [29.2266, 47.9689], BEY: [33.8209, 35.4884], AMM: [31.7226, 35.9932], ATH: [37.9364, 23.9445],
    NBO: [-1.3192, 36.9278], SIN: [1.3644, 103.9915], BKK: [13.69, 100.7501], DEL: [28.5562, 77.1],
    NRT: [35.772, 140.3929], HND: [35.5494, 139.7798], SYD: [-33.9399, 151.1753], YYZ: [43.6777, -79.6248],
    GRU: [-23.4356, -46.4731], JNB: [-26.1392, 28.246], PEK: [40.0801, 116.5846], MUC: [48.3538, 11.7861]
};

async function ensureSchema(pdb) {
    const dbName = process.env.DB_NAME;
    const [existing] = await pdb.query(
        'SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?',
        [dbName]
    );
    const have = new Set(existing.map((r) => `${r.TABLE_NAME}.${r.COLUMN_NAME}`.toLowerCase()));
    let added = 0;
    for (const [table, column, definition] of COLUMNS) {
        if (!have.has(`${table}.${column}`.toLowerCase())) {
            await pdb.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
            added++;
        }
    }
    for (const sql of TABLES) await pdb.query(sql);
    if (added) console.log(`Database upgraded: ${added} new column(s) added.`);

    for (const [code, [lat, lon]] of Object.entries(AIRPORT_POSITIONS)) {
        await pdb.query(
            'UPDATE Airport SET Latitude = ?, Longitude = ? WHERE IATA_Code = ? AND Latitude IS NULL',
            [lat, lon, code]
        );
    }
}

module.exports = { ensureSchema, COLUMNS };
