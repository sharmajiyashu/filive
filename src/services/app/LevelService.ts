import { Service } from 'typedi';
import mongoose from 'mongoose';
import Level from '../../models/Level';
import User from '../../models/User';
import CoinHistory, { NON_COMPLETED_COIN_STATUSES } from '../../models/CoinHistory';
import { DEFAULT_LEVEL_DEFINITIONS } from '../../seeders/LevelSeeder';

function getLevelRangeText(levelNumber: number): string {
  if (levelNumber === 0) return '0';
  if (levelNumber >= 100) return '100';
  if (levelNumber >= 30) {
    const start = Math.floor(levelNumber / 10) * 10;
    return `${start}-${start + 9}`;
  }
  if (levelNumber >= 20) return '20-29';
  if (levelNumber >= 10) return '10-19';
  return '1-9';
}

export function formatLevelImageUrl(rawUrl?: string | null): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  const appUrl = (process.env.APP_URL || process.env.BACKEND_URL || 'https://filiva-node.creatamax.in').replace(/\/$/, '');
  const cleanPath = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return `${appUrl}${cleanPath}`;
}

function getDefaultLevels(type: 'rich' | 'charm') {
  const matchingDefs = DEFAULT_LEVEL_DEFINITIONS.filter(d => d.type === type);
  return matchingDefs.map(def => ({
    _id: `default_${type}_${def.levelNumber}`,
    type,
    levelNumber: def.levelNumber,
    name: def.name,
    minCoins: def.minCoins,
    maxCoins: def.maxCoins,
    color: def.color,
    secondaryColor: def.secondaryColor,
    image: null,
    imageUrl: formatLevelImageUrl(`/public/uploads/levels/${def.iconFilename}`),
    levelRange: def.rangeText,
    rangeText: def.rangeText,
    badgeType: def.badgeType || (def.iconFilename.endsWith('.svga') ? 'svga' : 'image'),
  }));
}

@Service()
export class LevelService {
  private cache: { [key: string]: { data: any[]; expiresAt: number } } = {};

  public clearCache() {
    this.cache = {};
  }

  /**
   * Computes canonical historical recharge + bonus coins (strictly excluding deductions and seller stock),
   * and backfills `user.wealthCoins` if MongoDB is behind CoinHistory.
   */
  public async resolveUserWealthCoins(
    userId: string | mongoose.Types.ObjectId,
    currentWealthCoins?: number | null,
    syncToDb: boolean = true
  ): Promise<number> {
    const baseWealth = Math.max(0, Number(currentWealthCoins) || 0);
    if (!userId || !mongoose.Types.ObjectId.isValid(userId.toString())) {
      return baseWealth;
    }

    const userObjectId = new mongoose.Types.ObjectId(userId.toString());
    const creditTypes = [
      'recharge',
      'recharge_bonus',
      'coin_purchase',
      'purchase',
      'custom_recharge',
      'transfer',
      'beans_to_coins',
      'referral_reward',
      'daily_reward',
      'exchange',
    ];

    const [agg, hasAnyHistory] = await Promise.all([
      CoinHistory.aggregate([
        {
          $match: {
            userId: userObjectId,
            amount: { $gt: 0 },
            type: { $in: creditTypes },
            wallet: { $nin: ['beans', 'coinSellerCoins'] },
            status: { $nin: NON_COMPLETED_COIN_STATUSES },
            $or: [
              { wallet: 'coins' },
              {
                $and: [
                  { description: { $not: /\(seller\)/i } },
                  { description: { $not: /\(trader\)/i } },
                  { description: { $not: /coin seller/i } },
                ],
              },
            ],
          },
        },
        {
          $group: {
            _id: null,
            total: { $sum: '$amount' },
          },
        },
      ]),
      CoinHistory.exists({ userId: userObjectId }),
    ]);

    const historicalCredits = Math.max(0, Number(agg[0]?.total || 0));
    // Once a user has CoinHistory, canonical credits are the exact source of truth
    // (heals both under-counted wealthCoins and previously spend-inflated wealthCoins).
    const resolved = hasAnyHistory ? historicalCredits : baseWealth;

    if (syncToDb && resolved !== baseWealth) {
      await User.updateOne({ _id: userObjectId }, { $set: { wealthCoins: resolved } }).catch(() => {});
    }

    return resolved;
  }

  private async getCachedLevels(type: 'rich' | 'charm'): Promise<any[]> {
    const now = Date.now();
    if (this.cache[type] && this.cache[type].expiresAt > now) {
      return this.cache[type].data;
    }
    let levels = await Level.find({ type }).populate('image').sort({ levelNumber: 1 });
    if (!levels || levels.length === 0) {
      levels = getDefaultLevels(type) as any;
    }
    this.cache[type] = {
      data: levels,
      expiresAt: now + 60000, // 60 seconds TTL
    };
    return levels;
  }

  private formatLevelObj(level: any, hasZeroTier: boolean) {
    const obj = level.toObject ? level.toObject() : { ...level };
    const lvlNum = Number(obj.levelNumber || 0);
    if (hasZeroTier && lvlNum === 1 && Number(obj.minCoins || 0) <= 0) {
      obj.minCoins = 1;
    }
    obj.levelRange = obj.rangeText || obj.levelRange || getLevelRangeText(lvlNum);
    obj.rangeText = obj.rangeText || getLevelRangeText(lvlNum);
    const rawUrl = obj.image?.url || (typeof obj.image === 'string' ? obj.image : obj.imageUrl);
    obj.imageUrl = formatLevelImageUrl(rawUrl);
    obj.badgeType = obj.badgeType || (obj.imageUrl?.endsWith('.svga') ? 'svga' : 'image');
    return obj;
  }

  public async getLevelInfoForCoins(coins: number, type: 'rich' | 'charm' = 'rich') {
    // Fetch levels sorted by levelNumber from cache
    const levels = await this.getCachedLevels(type);

    if (levels.length === 0) {
      const defaultColor = type === 'rich' ? '#CD7F32' : '#FFB6C1';
      return {
        currentLevel: {
          levelNumber: 0,
          type,
          name: `${type === 'rich' ? 'Wealth' : 'Charm'} 0`,
          minCoins: 0,
          maxCoins: 0,
          color: defaultColor,
          secondaryColor: defaultColor,
          image: null,
          imageUrl: null,
          levelRange: '0',
          rangeText: '0',
          badgeType: 'image',
        },
        nextLevel: null,
        progressPercentage: 0,
      };
    }

    // Find current level based on coin count (0 coins stays at Level 0 when Level 0 exists)
    const safeCoins = Math.max(0, Number(coins) || 0);
    const hasZeroTier = levels.some(l => Number(l.levelNumber || 0) === 0);
    const normalizedLevels = levels.map(l => this.formatLevelObj(l, hasZeroTier));
    const effectiveLevels = [...normalizedLevels].sort(
      (a, b) => (Number(a.levelNumber || 0) - Number(b.levelNumber || 0)) || (Number(a.minCoins || 0) - Number(b.minCoins || 0))
    );

    let currentIndex = 0;
    if (safeCoins <= 0) {
      const zeroIdx = effectiveLevels.findIndex(l => Number(l.levelNumber || 0) === 0);
      currentIndex = zeroIdx >= 0 ? zeroIdx : 0;
    } else {
      for (let i = 0; i < effectiveLevels.length; i++) {
        if (safeCoins >= Number(effectiveLevels[i].minCoins || 0)) {
          currentIndex = i;
        }
      }
    }

    const currentObj = effectiveLevels[currentIndex];
    const nextObj = currentIndex >= 0 && currentIndex < effectiveLevels.length - 1 ? effectiveLevels[currentIndex + 1] : null;

    let progressPercentage = 0;
    if (nextObj) {
      const tierStart = Number(currentObj.minCoins || 0);
      const nextMin = Number(nextObj.minCoins || 0);
      const fallbackMax = Number(currentObj.maxCoins || 0);
      const range = nextMin > tierStart ? nextMin - tierStart : fallbackMax - tierStart;
      if (range > 0) {
        const rawPct = ((safeCoins - tierStart) / range) * 100;
        progressPercentage = Math.min(100, Math.max(0, Math.round(rawPct * 100) / 100));
      } else {
        progressPercentage = safeCoins >= nextMin ? 100 : 0;
      }
    } else {
      progressPercentage = 100;
    }

    // Ensure it's bounded between 0 and 100 and clean to 2 decimal places
    progressPercentage = Math.min(100, Math.max(0, Number(progressPercentage.toFixed(2))));

    return {
      currentLevel: currentObj,
      nextLevel: nextObj,
      progressPercentage,
    };
  }

  public async getAllLevels(type?: 'rich' | 'charm') {
    const query: any = {};
    if (type) {
      query.type = type;
    }
    let levels = await Level.find(query).populate('image').sort({ type: 1, levelNumber: 1 });
    if (!levels || levels.length === 0) {
      if (type) {
        return getDefaultLevels(type);
      }
      return [...getDefaultLevels('rich'), ...getDefaultLevels('charm')];
    }

    const hasZeroByType = {
      rich: levels.some(l => l.type === 'rich' && Number(l.levelNumber || 0) === 0),
      charm: levels.some(l => l.type === 'charm' && Number(l.levelNumber || 0) === 0),
    };

    return levels.map(l => {
      const t = l.type === 'charm' ? 'charm' : 'rich';
      return this.formatLevelObj(l, hasZeroByType[t]);
    });
  }
}
