import { Router, Response } from 'express';
import Container from 'typedi';
import { DailyRewardService } from '../../../services/app/DailyRewardService';
import { ResponseWrapper } from '../../responseWrapper';

export default (router: Router) => {
  const dailyRewardService = Container.get(DailyRewardService);
  const dailyRewardsRouter = Router();

  router.use('/daily-rewards', dailyRewardsRouter);

  /**
   * GET /api/admin/daily-rewards/config
   */
  dailyRewardsRouter.get('/config', async (_req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const result = await dailyRewardService.getAdminConfig();
      return ResponseWrapper.success(res, result, 'Daily Rewards config fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * PUT /api/admin/daily-rewards/config
   */
  dailyRewardsRouter.put('/config', async (req: any, res: Response) => {
    try {
      const result = await dailyRewardService.updateAdminConfig(req.body || {});
      return ResponseWrapper.success(res, result, 'Daily Rewards config updated successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /api/admin/daily-rewards/participants
   */
  dailyRewardsRouter.get('/participants', async (req: any, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      const result = await dailyRewardService.getAdminParticipantsAndStats({
        page: parseInt(req.query.page?.toString() || '1', 10),
        limit: parseInt(req.query.limit?.toString() || '20', 10),
        search: req.query.search?.toString(),
        date: req.query.date?.toString(),
        startDate: req.query.startDate?.toString(),
        endDate: req.query.endDate?.toString(),
        gender: req.query.gender?.toString(),
      });
      return ResponseWrapper.success(res, result, 'Daily Rewards participants fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};
