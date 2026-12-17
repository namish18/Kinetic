import express from 'express';
import BackgroundJob from '../models/BackgroundJob.js';
import { authenticateToken } from '../middleware/auth.js';
import { jobStatus } from '../services/backgroundJobs.js';

const router = express.Router();

router.get('/:id', async (req, res, next) => {
    try {
        res.set('Cache-Control', 'no-store');
        const job = await BackgroundJob.findById(req.params.id).lean();
        const missing = () => res.status(404).json({ error: 'Job not found' });
        if (!job) return missing();
        if (job.owner === null) return res.json({ success: true, job: jobStatus(job) });
        return authenticateToken(req, res, () => {
            if (job.owner !== req.user.id) return missing();
            return res.json({ success: true, job: jobStatus(job) });
        });
    } catch (error) {
        return next(error);
    }
});

export default router;
