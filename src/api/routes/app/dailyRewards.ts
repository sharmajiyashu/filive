import { Router, Response } from 'express';
import Container from 'typedi';
import { DailyRewardService } from '../../../services/app/DailyRewardService';
import { ResponseWrapper } from '../../responseWrapper';

export default (router: Router) => {
  const dailyRewardService = Container.get(DailyRewardService);
  const dailyRewardsRouter = Router();

  router.use('/daily-rewards', dailyRewardsRouter);

  /**
   * GET /api/app/daily-rewards
   * Returns campaign config, eligibility (face verification & missed calls), today's progress,
   * milestones with Coins-only reward amounts for the user's gender, and collection history.
   */
  dailyRewardsRouter.get('/', async (req: any, res: Response) => {
    try {
      const result = await dailyRewardService.getDailyRewardDashboard(req.user.id);
      return ResponseWrapper.success(res, result, 'Daily Rewards status fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /api/app/daily-rewards/ping
   * Records foreground active app, Live Room, or Party Room activity time.
   * Background/idle gaps are excluded by both client tracker and server wall-clock clamping.
   */
  dailyRewardsRouter.post('/ping', async (req: any, res: Response) => {
    try {
      const { mode = 'app', deltaSeconds = 0, isResuming = false } = req.body || {};
      const result = await dailyRewardService.recordActivityPing(
        req.user.id,
        mode,
        Number(deltaSeconds) || 0,
        Boolean(isResuming)
      );
      return ResponseWrapper.success(res, result, 'Activity ping recorded');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /api/app/daily-rewards/collect
   * Claims a completed Daily Rewards milestone and credits Coins only to the user's wallet.
   */
  dailyRewardsRouter.post('/collect', async (req: any, res: Response) => {
    try {
      const milestoneId = req.body?.milestoneId || req.body?.milestoneKey;
      const result = await dailyRewardService.collectMilestoneReward(req.user.id, milestoneId);
      return ResponseWrapper.success(res, result, 'Daily reward collected successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};
