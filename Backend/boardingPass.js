// boardingPass.js – builds the PDF boarding pass (with a QR code) for one booking.
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
const { includedBaggage } = require('./extras');

const BRAND = '#2563eb';
const BRAND_DARK = '#1e3a8a';
const INK = '#0f172a';
const MUTED = '#64748b';

/**
 * Text encoded in the QR code. The short signature lets staff (or a future
 * scanner endpoint) check the code was issued by this system:
 *   AEROBOOKER|<bookingId>|<flight>|<seat>|<signature>
 */
function ticketCode(t) {
    const secret = process.env.JWT_SECRET || 'dev-secret';
    const payload = `${t.BookingID}|${t.Flight_Number}|${t.Seat_Number || ''}`;
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 10).toUpperCase();
    return `AEROBOOKER|${payload}|${sig}`;
}

const dateFmt = (d) => new Date(d).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
const timeFmt = (d) => new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });

/** @returns {Promise<Buffer>} */
async function buildBoardingPassPdf(t) {
    const qr = await QRCode.toBuffer(ticketCode(t), { margin: 1, width: 240, errorCorrectionLevel: 'M' });

    const W = 595, H = 270;
    const doc = new PDFDocument({ size: [W, H], margin: 0, info: { Title: `Boarding pass ${t.Flight_Number}`, Author: 'AeroBooker' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

    const stubX = 440; // the tear-off part starts here

    // Card
    doc.rect(0, 0, W, H).fill('#ffffff');
    doc.rect(0, 0, stubX, 58).fill(BRAND_DARK);
    doc.rect(stubX, 0, W - stubX, 58).fill(BRAND);

    // Header
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(17).text('AeroBooker', 24, 20);
    doc.font('Helvetica').fontSize(10).fillColor('#bfdbfe')
        .text('BOARDING PASS', stubX - 160, 24, { width: 136, align: 'right' });
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(10)
        .text(String(t.Type_Name || '').toUpperCase(), stubX + 16, 24, { width: W - stubX - 32, align: 'left' });

    // Route
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(44).text(t.Origin, 24, 74, { lineBreak: false });
    doc.fillColor(INK).font('Helvetica-Bold').fontSize(44).text(t.Destination, 232, 74, { lineBreak: false });
    // plane arrow between codes
    doc.save().translate(172, 98).lineWidth(2).strokeColor(BRAND)
        .moveTo(0, 0).lineTo(40, 0).moveTo(34, -5).lineTo(40, 0).lineTo(34, 5).stroke().restore();
    doc.fillColor(MUTED).font('Helvetica').fontSize(10)
        .text(t.OriginCity || '', 24, 126, { width: 150, lineBreak: false })
        .text(t.DestCity || '', 232, 126, { width: 160, lineBreak: false });

    doc.moveTo(24, 148).lineTo(stubX - 24, 148).lineWidth(0.7).strokeColor('#e2e8f0').stroke();

    // Details grid
    const departs = new Date(t.Departure_Time);
    const boarding = new Date(departs.getTime() - 45 * 60 * 1000);
    const cell = (label, value, x, y) => {
        doc.fillColor(MUTED).font('Helvetica').fontSize(8).text(label.toUpperCase(), x, y, { lineBreak: false });
        doc.fillColor(INK).font('Helvetica-Bold').fontSize(13).text(String(value), x, y + 12, { width: 120, lineBreak: false });
    };
    cell('Passenger', `${t.Fname} ${t.Lname}`.trim(), 24, 160);
    cell('Flight', t.Flight_Number, 170, 160);
    cell('Baggage', `${includedBaggage(t.Type_Name) + Number(t.Baggage_Kg || 0)} kg`, 290, 160);
    cell('Date', dateFmt(t.Flight_Date), 24, 200);
    cell('Boarding', timeFmt(boarding), 190, 200);
    cell('Departs', timeFmt(departs), 290, 200);
    doc.fillColor(MUTED).font('Helvetica').fontSize(7.5)
        .text(`Booking #${t.BookingID}   |   ${t.TransactionID || ''}   |   Meal: ${t.Meal || 'Standard'}`, 24, H - 20, { lineBreak: false });

    // Tear-off stub
    doc.save().dash(4, { space: 3 }).moveTo(stubX, 58).lineTo(stubX, H).lineWidth(1).strokeColor('#cbd5e1').stroke().undash().restore();
    doc.image(qr, stubX + 26, 76, { width: 104 });
    if (t.Checked_In) {
        doc.roundedRect(stubX + 36, 182, 84, 14, 3).fill('#16a34a');
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8).text('CHECKED IN', stubX + 36, 186, { width: 84, align: 'center', lineBreak: false });
    }
    doc.fillColor(MUTED).font('Helvetica').fontSize(8).text('SEAT', stubX + 16, 202, { width: W - stubX - 32, align: 'center', lineBreak: false });
    doc.fillColor(BRAND_DARK).font('Helvetica-Bold').fontSize(28).text(t.Seat_Number || '-', stubX + 16, 212, { width: W - stubX - 32, align: 'center', lineBreak: false });

    doc.end();
    return done;
}

/** The same QR code as a data: URL, for showing it on the web page. */
async function ticketQrDataUrl(t) {
    return QRCode.toDataURL(ticketCode(t), { margin: 1, width: 240, errorCorrectionLevel: 'M' });
}

module.exports = { buildBoardingPassPdf, ticketCode, ticketQrDataUrl };
