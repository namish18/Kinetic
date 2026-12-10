import WebhookDelivery from '../models/WebhookDelivery.js';
import { logger } from '../services/logger.js';

/**
 * Claims a GitHub delivery before any webhook side effects run.
 * Signature verification must be mounted before this middleware.
 */
export const claimWebhookDelivery = async (req, res, next) => {
  const deliveryId = req.get('X-GitHub-Delivery');

  if (!deliveryId || !deliveryId.trim()) {
    return res.status(400).json({ error: 'Missing X-GitHub-Delivery header.' });
  }

  try {
    try {
      await WebhookDelivery.create({ deliveryId, status: 'processing' });
    } catch (error) {
      if (error?.code !== 11000) throw error;

      // A failed attempt may be retried. The conditional update makes reclaiming
      // atomic, so only one concurrent retry can move it back to processing.
      const reclaimed = await WebhookDelivery.findOneAndUpdate(
        { deliveryId, status: 'failed' },
        { $set: { status: 'processing', receivedAt: new Date(), processedAt: null } },
        { new: true }
      );

      if (!reclaimed) {
        logger.info('webhook.delivery.duplicate');
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: 'Webhook delivery already received; duplicate ignored.'
        });
      }
    }

    // Persist the outcome for this attempt. A 5xx response remains retryable;
    // acknowledged deliveries are permanently deduplicated.
    res.once('finish', () => {
      const succeeded = res.statusCode < 500;
      WebhookDelivery.updateOne(
        { deliveryId, status: 'processing' },
        {
          $set: {
            status: succeeded ? 'processed' : 'failed',
            processedAt: succeeded ? new Date() : null
          }
        }
      ).catch(() => logger.error('webhook.delivery.status_write_failed'));
    });

    req.webhookDeliveryId = deliveryId;
    return next();
  } catch {
    logger.error('webhook.delivery.claim_failed');
    return res.status(500).json({ error: 'Unable to claim webhook delivery.' });
  }
};

export default claimWebhookDelivery;
