import { Router, Request, Response } from 'express';
import { ResponseWrapper } from '../../responseWrapper';
import { createRateLimiter } from '../../middleware/rateLimiter';
import { getEconomyResetServiceInstance } from '../../../services/admin/EconomyResetService';

const economyResetLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  keyPrefix: 'admin-economy-reset',
  message: 'Too many economy reset requests. Please wait 15 minutes and try again.',
});

function getReqMeta(req: Request) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === 'string'
      ? forwarded.split(',')[0].trim()
      : req.ip || '';
  return {
    ip,
    userAgent: String(req.headers['user-agent'] || ''),
  };
}

function resolveStatusCode(message: string): number {
  if (message.startsWith('FORBIDDEN:')) return 403;
  if (message.startsWith('2FA_REQUIRED:')) return 401;
  return 400;
}

export default (router: Router) => {
  const resetRouter = Router();
  router.use('/economy-reset', resetRouter);

  /**
   * GET /v1/api/admin/economy-reset/preview
   * Preview counts of economy records that would be reset (Primary Super Admin only)
   */
  resetRouter.get('/preview', async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return ResponseWrapper.error(res, new Error('Authentication required'), 401);
      }
      const service = getEconomyResetServiceInstance();
      const preview = await service.getPreview(userId);
      return ResponseWrapper.success(res, preview, 'Economy reset preview fetched successfully');
    } catch (error: any) {
      const msg = String(error?.message || 'Preview failed');
      return ResponseWrapper.error(res, msg, resolveStatusCode(msg));
    }
  });

  /**
   * POST /v1/api/admin/economy-reset/request-otp
   * Dispatches verification codes to Super Admin email and hidden security mobile
   */
  resetRouter.post('/request-otp', economyResetLimiter, async (req: Request, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return ResponseWrapper.error(res, new Error('Authentication required'), 401);
      }
      const service = getEconomyResetServiceInstance();
      const result = await service.requestDualOtp(userId, getReqMeta(req));
      return ResponseWrapper.success(
        res,
        result,
        'Verification codes sent to Super Admin email and authorized security mobile.'
      );
    } catch (error: any) {
      const msg = String(error?.message || 'Failed to dispatch verification codes');
      return ResponseWrapper.error(res, msg, resolveStatusCode(msg));
    }
  });

  /**
   * POST /v1/api/admin/economy-reset/verify-and-execute
   * Verifies Gmail code + hidden mobile OTP (+ 2FA if enabled) and executes reset
   */
  resetRouter.post(
    '/verify-and-execute',
    economyResetLimiter,
    async (req: Request, res: Response) => {
      try {
        const userId = req.user?.id;
        if (!userId) {
          return ResponseWrapper.error(res, new Error('Authentication required'), 401);
        }
        const service = getEconomyResetServiceInstance();
        const result = await service.verifyAndExecute(
          userId,
          {
            challengeId: req.body?.challengeId,
            emailCode: req.body?.emailCode,
            mobileOtp: req.body?.mobileOtp,
            totpCode: req.body?.totpCode || req.body?.otp || req.body?.code,
          },
          getReqMeta(req)
        );
        return ResponseWrapper.success(
          res,
          result,
          'User economy data reset completed successfully.'
        );
      } catch (error: any) {
        const msg = String(error?.message || 'Economy reset verification failed');
        if (msg.startsWith('2FA_REQUIRED:')) {
          return res.status(401).json({
            success: false,
            code: '2FA_REQUIRED',
            requires2FA: true,
            error: 'Google Authenticator 6-digit code is required',
          });
        }
        return ResponseWrapper.error(res, msg, resolveStatusCode(msg));
      }
    }
  );
};
