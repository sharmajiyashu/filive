import crypto from 'node:crypto';
import { Container, Inject, Service } from 'typedi';
import config from '../../config';
import User from '../../models/User';
import CoinHistory from '../../models/CoinHistory';
import GatewayOrder from '../../models/GatewayOrder';
import PayoutRequest from '../../models/PayoutRequest';
import AdminAuditLog from '../../models/AdminAuditLog';
import SecurityApprovalChallenge from '../../models/SecurityApprovalChallenge';
import { EmailService } from '../common/emailService';
import OtpDeliveryService from '../common/OtpDeliveryService';
import { decryptTotpSecret, verifyTotpCode } from '../../utils/totp';
import {
  PRIMARY_SUPER_ADMIN_EMAIL,
  getEconomyResetSecurityMobile,
} from '../../constants/adminAccounts';

export interface EconomyResetPreview {
  usersMatched: number;
  usersWithNonZeroEconomy: number;
  coinHistoryCount: number;
  gatewayOrderCount: number;
  payoutRequestCount: number;
}

export interface EconomyResetResult {
  usersModified: number;
  coinHistoryDeleted: number;
  gatewayOrderDeleted: number;
  payoutRequestDeleted: number;
}

const CHALLENGE_TTL_MINUTES = 10;
const MAX_VERIFY_ATTEMPTS = 5;

function hashSecurityOtp(challengeId: string, channel: 'email' | 'mobile', otp: string): string {
  return crypto
    .createHmac('sha256', config.auth.secret)
    .update(`${challengeId}:${channel}:${otp.trim()}`)
    .digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function getEconomyResetPreview(): Promise<EconomyResetPreview> {
  const userFilter = { userRole: { $ne: 'admin' } };
  const [
    usersMatched,
    usersWithNonZeroEconomy,
    coinHistoryCount,
    gatewayOrderCount,
    payoutRequestCount,
  ] = await Promise.all([
    User.countDocuments(userFilter),
    User.countDocuments({
      ...userFilter,
      $or: [
        { coins: { $ne: 0 } },
        { beans: { $ne: 0 } },
        { wealthCoins: { $ne: 0 } },
        { charmCoins: { $ne: 0 } },
        { coinSellerCoins: { $ne: 0 } },
        { securityDeposit: { $ne: 0 } },
      ],
    }),
    CoinHistory.countDocuments(),
    GatewayOrder.countDocuments(),
    PayoutRequest.countDocuments(),
  ]);

  return {
    usersMatched,
    usersWithNonZeroEconomy,
    coinHistoryCount,
    gatewayOrderCount,
    payoutRequestCount,
  };
}

export async function executeUserEconomyReset(): Promise<EconomyResetResult> {
  const userFilter = { userRole: { $ne: 'admin' } };
  const userUpdateRes = await User.updateMany(userFilter, {
    $set: {
      coins: 0,
      beans: 0,
      wealthCoins: 0,
      charmCoins: 0,
      coinSellerCoins: 0,
      securityDeposit: 0,
    },
  });

  const [coinHistRes, gatewayRes, payoutRes] = await Promise.all([
    CoinHistory.deleteMany({}),
    GatewayOrder.deleteMany({}),
    PayoutRequest.deleteMany({}),
  ]);

  return {
    usersModified: userUpdateRes.modifiedCount,
    coinHistoryDeleted: coinHistRes.deletedCount || 0,
    gatewayOrderDeleted: gatewayRes.deletedCount || 0,
    payoutRequestDeleted: payoutRes.deletedCount || 0,
  };
}

@Service()
export class EconomyResetService {
  constructor(@Inject() private emailService: EmailService) {}

  private async assertPrimarySuperAdmin(userId: string) {
    const caller = await User.findById(userId).select('+twoFactorSecretEncrypted');
    if (!caller || caller.userRole !== 'admin') {
      throw new Error('FORBIDDEN: Administrator account not found');
    }
    const email = (caller.email || '').trim().toLowerCase();
    if (email !== PRIMARY_SUPER_ADMIN_EMAIL) {
      throw new Error('FORBIDDEN: Only Primary Super Admin can perform economy reset');
    }
    return caller;
  }

  public async getPreview(userId: string): Promise<EconomyResetPreview> {
    await this.assertPrimarySuperAdmin(userId);
    return getEconomyResetPreview();
  }

  public async requestDualOtp(
    userId: string,
    meta?: { ip?: string; userAgent?: string }
  ): Promise<{
    challengeId: string;
    expiresInMinutes: number;
    preview: EconomyResetPreview;
  }> {
    const caller = await this.assertPrimarySuperAdmin(userId);

    const challengeId = crypto.randomUUID();
    const emailOtp = crypto.randomInt(100000, 1000000).toString();
    const mobileOtp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MINUTES * 60 * 1000);

    // Invalidate any prior unconsumed challenges for this actor
    await SecurityApprovalChallenge.updateMany(
      { actorId: caller._id, action: 'USER_ECONOMY_RESET', consumedAt: null },
      { $set: { consumedAt: new Date() } }
    );

    await SecurityApprovalChallenge.create({
      challengeId,
      actorId: caller._id,
      action: 'USER_ECONOMY_RESET',
      emailOtpHash: hashSecurityOtp(challengeId, 'email', emailOtp),
      mobileOtpHash: hashSecurityOtp(challengeId, 'mobile', mobileOtp),
      expiresAt,
    });

    const { mobile, extension } = getEconomyResetSecurityMobile();

    try {
      await this.emailService.sendStrictSecurityCodeEmail({
        to: caller.email,
        code: emailOtp,
        actionTitle: 'User Economy Reset (Coins, Beans, Wealth & Charm)',
        expiresMinutes: CHALLENGE_TTL_MINUTES,
      });

      const smsRes = await OtpDeliveryService.deliverOtp({
        mobile,
        extension,
        otp: mobileOtp,
        preferredChannel: 'sms',
        strictDelivery: true,
        maskInLogs: true,
      });

      if (!smsRes.success) {
        throw new Error(
          'Security mobile OTP could not be delivered. Verify live SMS/WhatsApp provider configuration on the server.'
        );
      }
    } catch (deliveryErr: any) {
      await SecurityApprovalChallenge.deleteOne({ challengeId }).catch(() => {});
      await AdminAuditLog.create({
        action: 'economy_reset_otp_request',
        actorId: caller._id,
        actorEmail: caller.email,
        status: 'failure',
        ip: meta?.ip,
        userAgent: meta?.userAgent,
        details: { reason: deliveryErr?.message || 'delivery_failed' },
      }).catch(() => {});
      throw deliveryErr;
    }

    await AdminAuditLog.create({
      action: 'economy_reset_otp_request',
      actorId: caller._id,
      actorEmail: caller.email,
      status: 'success',
      ip: meta?.ip,
      userAgent: meta?.userAgent,
      details: { challengeId },
    }).catch(() => {});

    const preview = await getEconomyResetPreview();
    return {
      challengeId,
      expiresInMinutes: CHALLENGE_TTL_MINUTES,
      preview,
    };
  }

  public async verifyAndExecute(
    userId: string,
    payload: {
      challengeId: string;
      emailCode: string;
      mobileOtp: string;
      totpCode?: string;
    },
    meta?: { ip?: string; userAgent?: string }
  ): Promise<EconomyResetResult> {
    const caller = await this.assertPrimarySuperAdmin(userId);

    const challengeId = String(payload.challengeId || '').trim();
    const emailCode = String(payload.emailCode || '').replace(/\s+/g, '').trim();
    const mobileOtp = String(payload.mobileOtp || '').replace(/\s+/g, '').trim();

    if (!challengeId || !/^\d{6}$/.test(emailCode) || !/^\d{6}$/.test(mobileOtp)) {
      throw new Error('challengeId, 6-digit emailCode, and 6-digit mobileOtp are required');
    }

    if (caller.twoFactorEnabled) {
      const totpCode = String(payload.totpCode || '').trim();
      if (!totpCode) {
        throw new Error('2FA_REQUIRED: Google Authenticator 6-digit code is required');
      }
      const secret = caller.twoFactorSecretEncrypted
        ? decryptTotpSecret(caller.twoFactorSecretEncrypted)
        : '';
      if (!secret || !verifyTotpCode(secret, totpCode, 1)) {
        throw new Error('Invalid Google Authenticator 2FA code');
      }
    }

    const challenge = await SecurityApprovalChallenge.findOne({
      challengeId,
      actorId: caller._id,
      action: 'USER_ECONOMY_RESET',
    });

    if (!challenge || challenge.consumedAt) {
      throw new Error('Invalid or already used verification challenge');
    }

    if (challenge.expiresAt.getTime() <= Date.now()) {
      throw new Error('Verification codes have expired. Please request new codes.');
    }

    if (challenge.attempts >= MAX_VERIFY_ATTEMPTS) {
      challenge.consumedAt = new Date();
      await challenge.save();
      throw new Error('Maximum verification attempts exceeded. Request new codes.');
    }

    const emailMatch = constantTimeHexEqual(
      challenge.emailOtpHash,
      hashSecurityOtp(challengeId, 'email', emailCode)
    );
    const mobileMatch = constantTimeHexEqual(
      challenge.mobileOtpHash,
      hashSecurityOtp(challengeId, 'mobile', mobileOtp)
    );

    if (!emailMatch || !mobileMatch) {
      challenge.attempts += 1;
      if (challenge.attempts >= MAX_VERIFY_ATTEMPTS) {
        challenge.consumedAt = new Date();
      }
      await challenge.save();

      await AdminAuditLog.create({
        action: 'economy_reset_verify',
        actorId: caller._id,
        actorEmail: caller.email,
        status: 'failure',
        ip: meta?.ip,
        userAgent: meta?.userAgent,
        details: {
          challengeId,
          attempts: challenge.attempts,
          emailMatched: emailMatch,
          mobileMatched: mobileMatch,
        },
      }).catch(() => {});

      throw new Error('Invalid email code or mobile OTP');
    }

    const claimed = await SecurityApprovalChallenge.findOneAndUpdate(
      { _id: challenge._id, consumedAt: null },
      { $set: { consumedAt: new Date() } },
      { new: true }
    );
    if (!claimed) {
      throw new Error('Verification challenge has already been consumed');
    }

    const result = await executeUserEconomyReset();

    await AdminAuditLog.create({
      action: 'economy_reset_executed',
      actorId: caller._id,
      actorEmail: caller.email,
      status: 'success',
      ip: meta?.ip,
      userAgent: meta?.userAgent,
      details: { challengeId, ...result },
    }).catch(() => {});

    return result;
  }
}

export function getEconomyResetServiceInstance(): EconomyResetService {
  return Container.get(EconomyResetService);
}
