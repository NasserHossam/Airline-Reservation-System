// perks.js – routes for loyalty, promo codes and their admin screen.
const { loyaltyFor, checkPromo, normaliseCode } = require('./loyalty');

function registerPerkRoutes(app, { pdb, authenticateToken, requireAdmin, HttpError, wrap, logAdmin }) {
    app.get('/api/loyalty', authenticateToken, wrap(async (req, res) => {
        res.json(await loyaltyFor(pdb, req.user.email));
    }));

    app.post('/api/promo/validate', authenticateToken, wrap(async (req, res) => {
        try {
            const promo = await checkPromo(pdb, req.body && req.body.code);
            if (!promo) throw new Error('Enter a promo code');
            res.json(promo);
        } catch (err) {
            throw new HttpError(400, err.message);
        }
    }));

    // ---------- admin ----------
    app.get('/api/admin/promos', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const [rows] = await pdb.query(
            `SELECT PromoID, Code, Percent_Off, DATE_FORMAT(Expires_At, '%Y-%m-%d') AS Expires_At, Max_Uses, Used_Count, Active
             FROM Promo_Code ORDER BY PromoID DESC`
        );
        res.json({ promos: rows });
    }));

    app.post('/api/admin/promos', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const code = normaliseCode(req.body.code);
        const percent = parseInt(req.body.percentOff, 10);
        const maxUses = req.body.maxUses === '' || req.body.maxUses == null ? null : parseInt(req.body.maxUses, 10);
        const expires = req.body.expiresAt ? String(req.body.expiresAt) : null;
        if (!/^[A-Z0-9_-]{3,30}$/.test(code)) throw new HttpError(400, 'Code must be 3-30 letters, numbers, - or _');
        if (!Number.isInteger(percent) || percent < 1 || percent > 30) throw new HttpError(400, 'Discount must be between 1 and 30 percent');
        if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw new HttpError(400, 'Usage limit must be a positive number');
        if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new HttpError(400, 'Expiry must be a date');
        try {
            await pdb.query('INSERT INTO Promo_Code (Code, Percent_Off, Expires_At, Max_Uses) VALUES (?, ?, ?, ?)', [code, percent, expires, maxUses]);
        } catch (err) {
            if (err.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'That code already exists');
            throw err;
        }
        await logAdmin(req, 'Promo code created', `${code}, ${percent}% off`);
        res.status(201).json({ message: `Code ${code} created` });
    }));

    app.put('/api/admin/promos/:id/toggle', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const [r] = await pdb.query('UPDATE Promo_Code SET Active = 1 - Active WHERE PromoID = ?', [parseInt(req.params.id, 10)]);
        if (r.affectedRows === 0) throw new HttpError(404, 'Code not found');
        const [[promo]] = await pdb.query('SELECT Code, Active FROM Promo_Code WHERE PromoID = ?', [parseInt(req.params.id, 10)]);
        await logAdmin(req, 'Promo code switched', `${promo.Code} turned ${promo.Active ? 'on' : 'off'}`);
        res.json({ message: 'Updated' });
    }));

    app.delete('/api/admin/promos/:id', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const [[promo]] = await pdb.query('SELECT Code FROM Promo_Code WHERE PromoID = ?', [parseInt(req.params.id, 10)]);
        const [r] = await pdb.query('DELETE FROM Promo_Code WHERE PromoID = ?', [parseInt(req.params.id, 10)]);
        if (r.affectedRows === 0) throw new HttpError(404, 'Code not found');
        await logAdmin(req, 'Promo code deleted', promo.Code);
        res.json({ message: 'Deleted' });
    }));
}

module.exports = { registerPerkRoutes };
