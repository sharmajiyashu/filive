import crypto from 'node:crypto';
import axios from 'axios';
import { Container, Service } from 'typedi';
import config from '../../config';
import User from '../../models/User';
import CoinHistory from '../../models/CoinHistory';
import GatewayOrder from '../../models/GatewayOrder';
import PayoutRequest from '../../models/PayoutRequest';
import AdminAuditLog from '../../models/AdminAuditLog';
import SecurityApprovalChallenge from '../../models/SecurityApprovalChallenge';
import AppLogger from '../../api/loaders/logger';
import { AppSettingService } from '../common/AppSettingService';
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
  private async getMsg91Config(): Promise<{
    widgetId: string;
    tokenAuth: string;
    authKey: string;
  }> {
    const settings = await Container.get(AppSettingService).getSettings();
    const widgetId = String(
      process.env.ADMIN_MSG91_WIDGET_ID ||
        settings.msg91_widget_id ||
        process.env.MSG91_WIDGET_ID ||
        ''
    ).trim();
    const tokenAuth = String(
      process.env.ADMIN_MSG91_AUTH_TOKEN ||
        settings.msg91_auth_token ||
        process.env.MSG91_AUTH_TOKEN ||
        ''
    ).trim();
    const authKey = String(settings.msg91_auth_key || process.env.MSG91_AUTH_KEY || '').trim();

    if (!widgetId || !tokenAuth) {
      throw new Error(
        'MSG91 Widget credentials (ADMIN_MSG91_WIDGET_ID / MSG91_WIDGET_ID and token) are not configured on the server.'
      );
    }

    return { widgetId, tokenAuth, authKey };
  }

  private hasServerSmsProvider(): boolean {
    return Boolean(
      (process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID) ||
        process.env.FAST2SMS_API_KEY ||
        process.env.TWOFACTOR_API_KEY ||
        (process.env.TWILIO_ACCOUNT_SID &&
          process.env.TWILIO_AUTH_TOKEN &&
          process.env.TWILIO_SMS_FROM) ||
        process.env.SMS_GATEWAY_URL ||
        (process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) ||
        process.env.WHATSAPP_GATEWAY_URL
    );
  }

  private extractMsg91ReqId(resData: any): string {
    const direct = resData?.reqId || resData?.data?.reqId;
    if (typeof direct === 'string' && direct.trim()) {
      return direct.trim();
    }
    if (resData?.message && typeof resData.message === 'object') {
      const nested = resData.message.reqId || resData.message.requestId;
      if (typeof nested === 'string' && nested.trim()) {
        return nested.trim();
      }
    }
    if (typeof resData?.message === 'string' && resData.message.trim() && !resData.message.includes(' ')) {
      return resData.message.trim();
    }
    return '';
  }

  private async sendMsg91WidgetOtp(identifier: string): Promise<string> {
    const { widgetId, tokenAuth, authKey } = await this.getMsg91Config();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authKey) {
      headers.authkey = authKey;
    }

    const response = await axios.post(
      'https://api.msg91.com/api/v5/widget/sendOtp',
      {
        widgetId,
        tokenAuth,
        identifier,
      },
      { headers, timeout: 10000 }
    );

    const resData = response.data || {};
    if (resData.type !== 'success' && resData.status !== 'success') {
      throw new Error(
        typeof resData.message === 'string' ? resData.message : 'MSG91 failed to send OTP'
      );
    }

    const reqId = this.extractMsg91ReqId(resData);
    if (!reqId) {
      throw new Error('MSG91 did not return a valid reqId');
    }
    return reqId;
  }

  private async verifyMsg91WidgetOtp(reqId: string, otp: string): Promise<boolean> {
    const { widgetId, tokenAuth, authKey } = await this.getMsg91Config();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authKey) {
      headers.authkey = authKey;
    }

    try {
      const response = await axios.post(
        'https://api.msg91.com/api/v5/widget/verifyOtp',
        {
          widgetId,
          tokenAuth,
          reqId,
          otp,
        },
        { headers, timeout: 10000 }
      );
      const resData = response.data || {};
      return resData.type === 'success' || resData.status === 'success';
    } catch (err: any) {
      AppLogger.warn(
        `[EconomyResetService] MSG91 verifyOtp failed: ${err?.response?.data?.message || err?.message}`
      );
      return false;
    }
  }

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
    emailOtpSent: boolean;
    mobileOtpSent: boolean;
    otpMode: 'dual_msg91' | 'mobile_msg91';
    preview: EconomyResetPreview;
  }> {
    const caller = await this.assertPrimarySuperAdmin(userId);

    const challengeId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MINUTES * 60 * 1000);

    // Invalidate any prior unconsumed challenges for this actor
    await SecurityApprovalChallenge.updateMany(
      { actorId: caller._id, action: 'USER_ECONOMY_RESET', consumedAt: null },
      { $set: { consumedAt: new Date() } }
    );

    const { mobile, extension } = getEconomyResetSecurityMobile();
    const mobileIdentifier = `${extension}${mobile}`.replace(/\D/g, '');

    let mobileReqId: string | null = null;
    let emailReqId: string | null = null;
    let localMobileOtpHash: string | undefined;
    let provider: 'msg91_widget' | 'local' = 'msg91_widget';

    try {
      if (this.hasServerSmsProvider()) {
        provider = 'local';
        const mobileOtp = crypto.randomInt(100000, 1000000).toString();
        localMobileOtpHash = hashSecurityOtp(challengeId, 'mobile', mobileOtp);
        const smsRes = await OtpDeliveryService.deliverOtp({
          mobile,
          extension,
          otp: mobileOtp,
          preferredChannel: 'sms',
          strictDelivery: true,
          maskInLogs: true,
        });
        if (!smsRes.success) {
          throw new Error('Security mobile OTP could not be delivered via SMS/WhatsApp provider.');
        }
      } else {
        mobileReqId = await this.sendMsg91WidgetOtp(mobileIdentifier);

        if (caller.email) {
          try {
            emailReqId = await this.sendMsg91WidgetOtp(caller.email.trim());
          } catch (emailOtpErr: any) {
            AppLogger.warn(
              `[EconomyResetService] MSG91 email OTP skipped (widget may be SMS-only): ${emailOtpErr?.response?.data?.message || emailOtpErr?.message}`
            );
            emailReqId = null;
          }
        }
      }
    } catch (deliveryErr: any) {
      let errMsg =
        deliveryErr?.response?.data?.message ||
        deliveryErr?.message ||
        'MSG91 OTP delivery failed';
      if (String(errMsg).toLowerCase().includes('web requests are not allowed for this widget')) {
        errMsg =
          'MSG91 blocked this request because "Mobile Integration" is enabled on this Widget ID. Either create a separate Web OTP Widget in MSG91 Dashboard and set ADMIN_MSG91_WIDGET_ID + ADMIN_MSG91_AUTH_TOKEN in .env, OR add MSG91_TEMPLATE_ID in .env for server-side SMS OTP.';
      }
      await AdminAuditLog.create({
        action: 'economy_reset_otp_request',
        actorId: caller._id,
        actorEmail: caller.email,
        status: 'failure',
        ip: meta?.ip,
        userAgent: meta?.userAgent,
        details: { reason: errMsg },
      }).catch(() => {});
      throw new Error(errMsg);
    }

    await SecurityApprovalChallenge.create({
      challengeId,
      actorId: caller._id,
      action: 'USER_ECONOMY_RESET',
      provider,
      emailOtpRequired: Boolean(emailReqId),
      emailReqId,
      mobileReqId,
      mobileOtpHash: localMobileOtpHash,
      expiresAt,
    });

    await AdminAuditLog.create({
      action: 'economy_reset_otp_request',
      actorId: caller._id,
      actorEmail: caller.email,
      status: 'success',
      ip: meta?.ip,
      userAgent: meta?.userAgent,
      details: { challengeId, emailOtpSent: Boolean(emailReqId), mobileOtpSent: true },
    }).catch(() => {});

    const preview = await getEconomyResetPreview();
    return {
      challengeId,
      expiresInMinutes: CHALLENGE_TTL_MINUTES,
      emailOtpSent: Boolean(emailReqId),
      mobileOtpSent: true,
      otpMode: emailReqId ? 'dual_msg91' : 'mobile_msg91',
      preview,
    };
  }

  public async verifyAndExecute(
    userId: string,
    payload: {
      challengeId: string;
      emailCode?: string;
      mobileOtp: string;
      totpCode?: string;
    },
    meta?: { ip?: string; userAgent?: string }
  ): Promise<EconomyResetResult> {
    const caller = await this.assertPrimarySuperAdmin(userId);

    const challengeId = String(payload.challengeId || '').trim();
    const emailCode = String(payload.emailCode || '').replace(/\s+/g, '').trim();
    const mobileOtp = String(payload.mobileOtp || '').replace(/\s+/g, '').trim();

    if (!challengeId || !/^\d{4,8}$/.test(mobileOtp)) {
      throw new Error('challengeId and valid mobileOtp are required');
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

    const requiresEmailOtp = challenge.emailOtpRequired !== false;
    if (requiresEmailOtp && !/^\d{4,8}$/.test(emailCode)) {
      throw new Error('emailCode is required');
    }

    let emailMatch = !requiresEmailOtp;
    let mobileMatch = false;

    if (challenge.provider === 'msg91_widget' || challenge.mobileReqId) {
      mobileMatch = challenge.mobileReqId
        ? await this.verifyMsg91WidgetOtp(challenge.mobileReqId, mobileOtp)
        : false;
      if (requiresEmailOtp) {
        emailMatch = challenge.emailReqId
          ? await this.verifyMsg91WidgetOtp(challenge.emailReqId, emailCode)
          : false;
      }
    } else {
      mobileMatch = challenge.mobileOtpHash
        ? constantTimeHexEqual(
            challenge.mobileOtpHash,
            hashSecurityOtp(challengeId, 'mobile', mobileOtp)
          )
        : false;
      if (requiresEmailOtp) {
        emailMatch = challenge.emailOtpHash
          ? constantTimeHexEqual(
              challenge.emailOtpHash,
              hashSecurityOtp(challengeId, 'email', emailCode)
            )
          : false;
      }
    }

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

      throw new Error(requiresEmailOtp ? 'Invalid email code or mobile OTP' : 'Invalid mobile OTP');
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
