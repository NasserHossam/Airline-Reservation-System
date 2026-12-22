// activity.js – who changed or cancelled what, and when (admin actions only).

/**
 * @returns log(req, action, details). It never throws: a logging problem must not fail an action
 * that has already happened.
 */
function createActivityLogger(pdb) {
    return async (req, action, details) => {
        try {
            await pdb.query('INSERT INTO Admin_Log (Admin_Email, Action, Details) VALUES (?, ?, ?)',
                [req.user.email, action, String(details).slice(0, 500)]);
        } catch (err) {
            console.error('Could not write the activity log:', err.message);
        }
    };
}

function registerActivityRoutes(app, { pdb, authenticateToken, requireAdmin, wrap }) {
    app.get('/api/admin/activity', authenticateToken, requireAdmin, wrap(async (req, res) => {
        const [rows] = await pdb.query(
            'SELECT LogID, Admin_Email, Action, Details, Created_At FROM Admin_Log ORDER BY LogID DESC LIMIT 200'
        );
        res.json({ activity: rows });
    }));
}

module.exports = { createActivityLogger, registerActivityRoutes };
