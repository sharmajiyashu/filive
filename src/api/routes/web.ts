import { Router, Request, Response } from 'express';
import Container from 'typedi';
import mongoose from 'mongoose';
import User from '../../models/User';
import Media from '../../models/Media';
import Country from '../../models/Country';
import Room from '../../models/Room';
import TeamApplication from '../../models/TeamApplication';
import ContactMessage from '../../models/ContactMessage';
import { CoinService } from '../../services/app/CoinService';
import { PaymentMethodService } from '../../services/app/PaymentMethodService';
import { LevelService } from '../../services/app/LevelService';
import { ExchangeRateService } from '../../services/common/ExchangeRateService';
import { UserService } from '../../services/app/UserService';
import { AuthenticationService } from '../../services/common/AuthenticationService';
import { EmailService } from '../../services/common/emailService';
import { AppSettingService } from '../../services/common/AppSettingService';
import { ResponseWrapper } from '../responseWrapper';
import { PRIMARY_WEBSITE_ADMIN_EMAIL } from '../../constants/adminAccounts';

/**
 * Smart resolver for User ID input:
 * Supports:
 * - "10000028"
 * - "@user_10000028"
 * - "user_10000028"
 * - "#10000028"
 * - "@10000028"
 * - MongoDB ObjectId
 * - Username / email / mobile
 */
function buildUserLookupFilter(rawInput: string) {
  const raw = String(rawInput || '').trim();
  if (!raw) return null;

  const clean = raw.replace(/^[@#]/, '').trim();

  // Look for any 5+ digit number sequence or user_ prefix number
  const matchNum = clean.match(/^(?:user[_-]?)?(\d+)$/i) || clean.match(/(\d{4,})/);
  const numericId = matchNum ? Number(matchNum[1]) : (/^\d+$/.test(raw) ? Number(raw) : null);

  const orList: any[] = [];

  if (numericId && !isNaN(numericId)) {
    orList.push({ userId: numericId });
  }

  if (mongoose.Types.ObjectId.isValid(raw)) {
    orList.push({ _id: new mongoose.Types.ObjectId(raw) });
  }

  const escapedRaw = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedClean = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  orList.push(
    { name: { $regex: `^${escapedRaw}$`, $options: 'i' } },
    { name: { $regex: `^${escapedClean}$`, $options: 'i' } },
    { email: raw },
    { mobile: raw },
    { referralCode: { $regex: `^${escapedClean}$`, $options: 'i' } }
  );

  return { $or: orList };
}

async function findUserByFlexibleInput(rawInput: string) {
  const filter = buildUserLookupFilter(rawInput);
  if (!filter) return null;
  return await User.findOne(filter);
}

export default (router: Router) => {
  const coinService = Container.get(CoinService);
  const paymentMethodService = Container.get(PaymentMethodService);

  /**
   * GET /v1/api/web/stats
   * Returns live dynamic statistics for the public website
   */
  router.get('/stats', async (req: Request, res: Response) => {
    try {
      // 1. Total registered users (excluding soft-deleted)
      const registeredUsers = await User.countDocuments({ isDeleted: { $ne: true } });

      // 2. Active rooms or total rooms count
      const activeRoomsCount = await Room.countDocuments({ status: 'live' });
      const totalRoomsCount = await Room.countDocuments();
      const activeRooms = activeRoomsCount > 0 ? activeRoomsCount : (totalRoomsCount > 0 ? totalRoomsCount : 100);

      // 3. Active creators / verified hosts
      const activeCreatorsCount = await User.countDocuments({
        isDeleted: { $ne: true },
        $or: [{ isHost: true }, { isVerified: true }, { userRole: 'host' }]
      });
      const activeCreators = activeCreatorsCount > 0 ? activeCreatorsCount : Math.max(1, Math.floor(registeredUsers * 0.15));

      // 4. Countries supported
      const countriesCount = await Country.countDocuments({ isActive: true });
      const countriesSupported = countriesCount > 0 ? countriesCount : 25;

      return ResponseWrapper.success(res, {
        registeredUsers,
        activeRooms,
        activeCreators,
        countriesSupported,
      }, 'Live website statistics fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /v1/api/web/countries
   * Returns active countries with flags and currency details for auto/manual selection
   */
  router.get('/countries', async (req: Request, res: Response) => {
    try {
      const countries = await Country.find({ isActive: true })
        .select('name code flag currencySymbol currencyCode exchangeRate phoneCode')
        .lean();

      const priority = ['IN', 'US', 'AE', 'GB', 'SA', 'CA', 'AU', 'SG', 'DE', 'FR'];
      const sorted = countries.sort((a: any, b: any) => {
        const idxA = priority.indexOf((a.code || '').toUpperCase());
        const idxB = priority.indexOf((b.code || '').toUpperCase());
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        if (idxA !== -1) return -1;
        if (idxB !== -1) return 1;
        return (a.name || '').localeCompare(b.name || '');
      });

      return ResponseWrapper.success(res, sorted, 'Active countries fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /v1/api/web/packages
   * Public coin packages for users with local currency conversion (sorted by coins)
   */
  router.get('/packages', async (req: Request, res: Response) => {
    try {
      const country = (req.query.countryCode || req.query.countryId || req.query.country || '')?.toString();
      const result = await coinService.getPackages(country, 'website');
      return ResponseWrapper.success(res, result, 'Packages fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /v1/api/web/user/lookup
   * Lookup user by numeric userId (e.g. 10000028, @user_10000028), MongoDB _id, or username
   */
  router.get('/user/lookup', async (req: Request, res: Response) => {
    try {
      const raw = (req.query.userId || req.query.id || req.query.search || '')?.toString().trim();
      if (!raw) {
        return ResponseWrapper.error(res, new Error('User ID is required'), 400);
      }

      const query = buildUserLookupFilter(raw);
      if (!query) {
        return ResponseWrapper.error(res, new Error('Invalid User ID format'), 400);
      }

      const user: any = await User.findOne(query)
        .select('userId name email mobile profileImage profileImageUrl country countryCode countryId nationality richCoins coins isVerified isBlocked isCoinseller')
        .lean();

      if (!user) {
        return ResponseWrapper.error(res, new Error('User not found with this Filive ID'), 404);
      }

      if (user.isBlocked) {
        return ResponseWrapper.error(res, new Error('This account is suspended'), 403);
      }

      // Resolve avatar cleanly (supports populated Media, embedded URL, or profileImageUrl)
      let avatarUrl: string | null = null;
      if (user.profileImage) {
        if (typeof user.profileImage === 'object' && user.profileImage.url) {
          avatarUrl = user.profileImage.url;
        } else if (typeof user.profileImage === 'string' && user.profileImage.startsWith('http')) {
          avatarUrl = user.profileImage;
        } else if (mongoose.Types.ObjectId.isValid(String(user.profileImage))) {
          const media = await Media.findById(user.profileImage).lean();
          avatarUrl = media?.url || null;
        }
      }

      if (!avatarUrl && user.profileImageUrl?.url) {
        avatarUrl = user.profileImageUrl.url;
      }

      // Display name formatting
      let displayName = user.name || '';
      if (!displayName || /^\d{7,}$/.test(displayName)) {
        displayName = `User ${user.userId || ''}`.trim() || 'FiLive User';
      }

      // Resolve user's country & richLevel so website can auto-select region & filter gateways
      const exchangeService = ExchangeRateService.getInstance();
      const countryIdentifier =
        user.countryId?.toString() ||
        (user.countryCode || '').toString() ||
        (user.country || '').toString() ||
        (user.nationality || '').toString() ||
        (user.mobile || '').toString();
      const resolvedCountry = await exchangeService.resolveCountry(countryIdentifier || 'IN');

      const levelService = Container.get(LevelService);
      const richInfo = await levelService.getLevelInfoForCoins(
        Number(user.richCoins || user.coins || 0),
        'rich'
      );
      const richLevel = Number(richInfo?.currentLevel?.levelNumber || 0);

      return ResponseWrapper.success(
        res,
        {
          id: user._id,
          userId: user.userId,
          name: displayName,
          avatar: avatarUrl,
          country: resolvedCountry?.name || user.country || 'Global',
          countryCode: resolvedCountry?.code || user.countryCode || 'IN',
          richLevel,
          isVerified: user.isVerified || false,
          isCoinseller: Boolean(user.isCoinseller),
        },
        'User found successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /v1/api/web/payment-methods
   * Active payment gateways for web
   */
  router.get('/payment-methods', async (req: Request, res: Response) => {
    try {
      const lookupUserIdRaw = req.query.userId?.toString().trim();
      let countryCode = req.query.countryCode?.toString() || 'IN';
      if (lookupUserIdRaw) {
        const lookedUp = await findUserByFlexibleInput(lookupUserIdRaw);
        if (lookedUp) {
          countryCode =
            (await paymentMethodService.resolveUserCountryCode(
              lookedUp._id.toString(),
              req.query.countryCode?.toString()
            )) || countryCode;
        }
      }
      const audienceRaw = (req.query.audience || 'website').toString().toLowerCase();
      const audience = ['seller', 'coinseller', 'coin_seller', 'coin-seller', 'trader'].includes(audienceRaw)
        ? 'seller'
        : 'website';
      const amountRaw = req.query.amount !== undefined ? Number(req.query.amount) : undefined;
      const amount = amountRaw !== undefined && Number.isFinite(amountRaw) && amountRaw > 0 ? amountRaw : undefined;
      const result = await paymentMethodService.getAvailablePaymentMethods(
        countryCode,
        audience,
        'web',
        undefined,
        amount
      );
      return ResponseWrapper.success(res, result, 'Payment methods fetched successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/razorpay/create-order
   * Create Razorpay order for specified user
   */
  router.post('/razorpay/create-order', async (req: Request, res: Response) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const packageId = req.body.packageId || req.body.package_id || req.body.id;
      const countryCode = (req.body.countryCode || req.body.country_code || req.headers['x-country-code']) as
        | string
        | undefined;
      if (!userId) return ResponseWrapper.error(res, new Error('userId is required'), 400);
      if (!packageId) return ResponseWrapper.error(res, new Error('packageId is required'), 400);

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.createRazorpayOrder(
        resolvedUserId,
        packageId,
        'website',
        'web',
        countryCode
      );
      return ResponseWrapper.success(res, result, 'Razorpay order created successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/razorpay/verify-payment
   * Verify signature and credit coins
   */
  router.post('/razorpay/verify-payment', async (req: Request, res: Response) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const packageId = req.body.packageId || req.body.package_id || req.body.id;
      const razorpayOrderId = req.body.razorpayOrderId || req.body.razorpay_order_id || req.body.orderId || req.body.order_id;
      const razorpayPaymentId = req.body.razorpayPaymentId || req.body.razorpay_payment_id || req.body.paymentId || req.body.payment_id;
      const razorpaySignature = req.body.razorpaySignature || req.body.razorpay_signature || req.body.signature;

      if (!userId || !packageId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        return ResponseWrapper.error(
          res,
          new Error('userId, packageId, razorpayOrderId, razorpayPaymentId, and razorpaySignature are required'),
          400
        );
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.verifyRazorpayPayment(
        resolvedUserId,
        packageId,
        razorpayOrderId,
        razorpayPaymentId,
        razorpaySignature,
        'website'
      );
      return ResponseWrapper.success(res, result, 'Payment verified and coins added successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/cashfree/create-order
   */
  router.post('/cashfree/create-order', async (req: Request, res: Response) => {
    try {
      const { userId, packageId } = req.body;
      const countryCode = (req.body.countryCode || req.body.country_code || req.headers['x-country-code']) as
        | string
        | undefined;
      if (!userId || !packageId) {
        return ResponseWrapper.error(res, new Error('userId and packageId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.createCashfreeOrder(
        resolvedUserId,
        packageId,
        'website',
        'web',
        countryCode
      );
      return ResponseWrapper.success(res, result, 'Cashfree order created successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/cashfree/verify-payment
   */
  router.post('/cashfree/verify-payment', async (req: Request, res: Response) => {
    try {
      const { userId, orderId, packageId } = req.body;
      if (!userId || !orderId) {
        return ResponseWrapper.error(res, new Error('userId and orderId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.verifyCashfreePayment(resolvedUserId, orderId, packageId, 'website');
      return ResponseWrapper.success(res, result, result.message || 'Payment verified successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/nekpay/create-order
   * Create NEKpay order for specified user from website
   */
  router.post('/nekpay/create-order', async (req: Request, res: Response) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const packageId = req.body.packageId || req.body.package_id || req.body.id;
      const payType = req.body.payType || req.body.pay_type;
      const pageUrl = req.body.pageUrl || req.body.page_url;
      const countryCode = (req.body.countryCode || req.body.country_code || req.headers['x-country-code']) as
        | string
        | undefined;
      if (!userId || !packageId) {
        return ResponseWrapper.error(res, new Error('userId and packageId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.createNekPayOrder(
        resolvedUserId,
        packageId,
        'website',
        'web',
        { payType, pageUrl, countryCode }
      );
      return ResponseWrapper.success(res, result, 'NEKpay order created successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/nekpay/verify-payment
   * Verify NEKpay order status and credit coins for website recharge
   */
  router.post('/nekpay/verify-payment', async (req: Request, res: Response) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const orderId = req.body.orderId || req.body.mchOrderNo || req.body.mch_order_no || req.body.order_id;
      const packageId = req.body.packageId || req.body.package_id;
      if (!userId || !orderId) {
        return ResponseWrapper.error(res, new Error('userId and orderId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.verifyNekPayPayment(resolvedUserId, orderId, packageId, 'website');
      return ResponseWrapper.success(res, result, result.message || 'Payment verified successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  const handleWebAggregatorCreateOrder = async (
    req: Request,
    res: Response,
    forcedGateway?: 'bladepay' | 'usdt' | 'sunpay'
  ) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const packageId = req.body.packageId || req.body.package_id || req.body.id;
      const rawGw = String(req.body.gateway || '').toLowerCase();
      const gateway: 'bladepay' | 'usdt' | 'sunpay' =
        forcedGateway || (rawGw === 'usdt' ? 'usdt' : rawGw === 'sunpay' ? 'sunpay' : 'bladepay');
      const audience = gateway === 'usdt' ? 'seller' : (req.body.audience || 'website');
      const returnUrl = req.body.returnUrl || req.body.return_url;
      const countryCode = (req.body.countryCode || req.body.country_code || req.headers['x-country-code']) as
        | string
        | undefined;
      if (!userId || !packageId) {
        return ResponseWrapper.error(res, new Error('userId and packageId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.createBladePayOrder(resolvedUserId, packageId, audience, 'web', {
        gateway,
        countryCode,
        returnUrl,
      });
      const label = gateway === 'sunpay' ? 'SunPay' : gateway === 'usdt' ? 'USDT Crypto' : 'BladePay';
      return ResponseWrapper.success(res, result, `${label} order created successfully`);
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  const handleWebAggregatorVerifyPayment = async (
    req: Request,
    res: Response,
    forcedGateway?: 'bladepay' | 'usdt' | 'sunpay'
  ) => {
    try {
      const userId = req.body.userId || req.body.user_id;
      const orderId = req.body.orderId || req.body.merchantOrderNo || req.body.orderNo || req.body.order_id;
      const packageId = req.body.packageId || req.body.package_id;
      const rawGw = String(req.body.gateway || '').toLowerCase();
      const gateway: 'bladepay' | 'usdt' | 'sunpay' | undefined =
        forcedGateway || (rawGw === 'usdt' ? 'usdt' : rawGw === 'sunpay' ? 'sunpay' : rawGw === 'bladepay' ? 'bladepay' : undefined);
      if (!userId || !orderId) {
        return ResponseWrapper.error(res, new Error('userId and orderId are required'), 400);
      }

      const user = await findUserByFlexibleInput(String(userId));
      if (!user) return ResponseWrapper.error(res, new Error('User not found with this ID'), 404);

      const resolvedUserId = user._id.toString();
      const result = await coinService.verifyBladePayPayment(
        resolvedUserId,
        orderId,
        packageId,
        gateway === 'usdt' ? 'seller' : 'website',
        gateway
      );
      return ResponseWrapper.success(res, result, result.message || 'Payment verified successfully');
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  };

  router.post('/bladepay/create-order', (req: Request, res: Response) =>
    handleWebAggregatorCreateOrder(req, res)
  );
  router.post('/bladepay/verify-payment', (req: Request, res: Response) =>
    handleWebAggregatorVerifyPayment(req, res)
  );
  router.post('/sunpay/create-order', (req: Request, res: Response) =>
    handleWebAggregatorCreateOrder(req, res, 'sunpay')
  );
  router.post('/sunpay/verify-payment', (req: Request, res: Response) =>
    handleWebAggregatorVerifyPayment(req, res, 'sunpay')
  );

  /**
   * POST /v1/api/web/team-application
   * Apply to join the team / business inquiry from website
   */
  router.post('/team-application', async (req: Request, res: Response) => {
    try {
      const { name, email, inquiry_type, inquiryType, audience_size, audienceSize, message } = req.body;
      if (!name || !email || !message) {
        return ResponseWrapper.error(res, new Error('Full name, email, and message are required'), 400);
      }

      const type = (inquiry_type || inquiryType || 'host').toString().toLowerCase();
      const validTypes = ['host', 'agency', 'partner'];
      const resolvedType = validTypes.includes(type) ? type : 'host';

      const application = await TeamApplication.create({
        name: String(name).trim(),
        email: String(email).trim().toLowerCase(),
        inquiryType: resolvedType,
        audienceSize: String(audience_size || audienceSize || '').trim(),
        message: String(message).trim(),
        status: 'pending',
      });

      // Dispatch lead notification email to filive@gmail.com
      try {
        const appSettingService = Container.get(AppSettingService);
        const emailService = Container.get(EmailService);
        const settings = await appSettingService.getSettings();
        if (settings.website_contact_notifications_enabled !== false) {
          const destinationEmail = settings.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL;
          await emailService.sendWebEnquiryEmail({
            to: destinationEmail,
            type: 'team_application',
            name: application.name,
            email: application.email,
            inquiryType: application.inquiryType,
            audienceSize: application.audienceSize,
            message: application.message,
          });
        }
      } catch (mailErr) {
        console.error('Failed to dispatch team application notification email:', mailErr);
      }

      return ResponseWrapper.success(
        res,
        application,
        'Your application has been received successfully! Our team will reach out soon.'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/contact
   * Submit Contact Us inquiry from website
   */
  router.post('/contact', async (req: Request, res: Response) => {
    try {
      const { name, email, subject, message } = req.body;
      if (!name || !email || !message) {
        return ResponseWrapper.error(res, new Error('Name, email, and message are required'), 400);
      }

      const contact = await ContactMessage.create({
        name: String(name).trim(),
        email: String(email).trim().toLowerCase(),
        subject: String(subject || '').trim(),
        message: String(message).trim(),
        status: 'pending',
      });

      // Dispatch lead notification email to filive@gmail.com
      try {
        const appSettingService = Container.get(AppSettingService);
        const emailService = Container.get(EmailService);
        const settings = await appSettingService.getSettings();
        if (settings.website_contact_notifications_enabled !== false) {
          const destinationEmail = settings.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL;
          await emailService.sendWebEnquiryEmail({
            to: destinationEmail,
            type: 'contact',
            name: contact.name,
            email: contact.email,
            subject: contact.subject,
            message: contact.message,
          });
        }
      } catch (mailErr) {
        console.error('Failed to dispatch contact message notification email:', mailErr);
      }

      return ResponseWrapper.success(
        res,
        contact,
        'Thank you! Your message has been sent successfully. Our team will get back to you shortly.'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/account/send-delete-otp
   * Send 4-digit OTP to user's registered mobile for web account deletion verification
   */
  router.post('/account/send-delete-otp', async (req: Request, res: Response) => {
    try {
      const { userId, mobile } = req.body || {};
      const identifier = String(userId || mobile || '').trim();
      if (!identifier) {
        return ResponseWrapper.error(res, new Error('User ID or registered mobile is required'), 400);
      }

      const user = await findUserByFlexibleInput(identifier);
      if (!user) {
        return ResponseWrapper.error(res, new Error('No FiLive account found with this ID or Phone number'), 404);
      }

      if (user.isDeleted) {
        return ResponseWrapper.error(
          res,
          new Error('This account is already scheduled for deletion. You can recover it by logging into the app within 30 days.'),
          400
        );
      }

      if (!user.mobile) {
        return ResponseWrapper.error(
          res,
          new Error('No mobile number is registered with this account. Please use Direct Web Deletion Confirmation below.'),
          400
        );
      }

      const authService = Container.get(AuthenticationService);
      const otpRes = await authService.userSendOTP(user.mobile);

      const rawMobile = user.mobile;
      const maskedMobile =
        rawMobile.length > 5
          ? rawMobile.slice(0, 3) + '****' + rawMobile.slice(-3)
          : '***' + rawMobile.slice(-2);

      return ResponseWrapper.success(
        res,
        {
          userId: user.userId,
          maskedMobile,
          otpSent: true,
          debugOtp: process.env.NODE_ENV !== 'production' ? otpRes.otp : undefined,
        },
        `Verification code sent to registered mobile (${maskedMobile})`
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * POST /v1/api/web/account/delete-request
   * Direct or OTP-verified account deletion request from the website
   */
  router.post('/account/delete-request', async (req: Request, res: Response) => {
    try {
      const { userId, mobile, otp, reason, feedback, confirmDeletion } = req.body || {};
      const identifier = String(userId || mobile || '').trim();

      if (!identifier) {
        return ResponseWrapper.error(res, new Error('FiLive User ID or registered mobile is required'), 400);
      }

      if (!confirmDeletion) {
        return ResponseWrapper.error(res, new Error('Please check the confirmation box to authorize account deletion'), 400);
      }

      const user = await findUserByFlexibleInput(identifier);
      if (!user) {
        return ResponseWrapper.error(res, new Error('No FiLive account found with this ID or Mobile number'), 404);
      }

      if (user.isDeleted) {
        return ResponseWrapper.success(
          res,
          {
            userId: user.userId,
            name: user.name,
            scheduledPermanentDeletionAt: user.scheduledPermanentDeletionAt,
            daysRemaining: 30,
            alreadyDeleted: true,
          },
          'This account is already scheduled for permanent deletion.'
        );
      }

      // If OTP is provided, verify it
      if (otp && user.mobile) {
        const trimmedOtp = String(otp).trim();
        const isValid = user.otp === trimmedOtp && user.otpExpires && new Date(user.otpExpires) > new Date();
        if (!isValid) {
          return ResponseWrapper.error(res, new Error('Invalid or expired verification OTP code'), 400);
        }
      }

      // Perform deletion using UserService
      const userService = Container.get(UserService);
      const deletionResult = await userService.deleteAccount(
        user._id.toString(),
        reason || 'Deleted via Website Portal',
        feedback || 'Website self-service deletion'
      );

      // Create audit log in ContactMessage collection
      try {
        await ContactMessage.create({
          name: user.name || `User #${user.userId}`,
          email: user.email || 'noreply@filive.in',
          subject: `[Web Account Deletion] User #${user.userId}`,
          message: `Account deletion executed via website. Reason: ${reason || 'Not specified'}. Feedback: ${feedback || 'None'}. Scheduled permanent date: ${deletionResult.scheduledPermanentDeletionAt}`,
          status: 'processed',
        });
      } catch (logErr) {
        console.warn('Failed to record deletion audit in ContactMessage:', logErr);
      }

      // Send notification email
      try {
        const appSettingService = Container.get(AppSettingService);
        const emailService = Container.get(EmailService);
        const settings = await appSettingService.getSettings();
        if (settings.website_contact_notifications_enabled !== false) {
          const destinationEmail = settings.website_enquiry_email || PRIMARY_WEBSITE_ADMIN_EMAIL;
          await emailService.sendWebEnquiryEmail({
            to: destinationEmail,
            type: 'contact',
            name: user.name || `User ${user.userId}`,
            email: user.email || destinationEmail,
            subject: `Account Deletion Request Executed: User #${user.userId}`,
            message: `User #${user.userId} (${user.name || 'N/A'}, Phone: ${user.mobile || 'N/A'}) has requested account deletion on filive.in.\nReason: ${reason || 'N/A'}\nScheduled Deletion Date: ${deletionResult.scheduledPermanentDeletionAt}`,
          });
        }
      } catch (mailErr) {
        console.warn('Failed to dispatch deletion alert email:', mailErr);
      }

      return ResponseWrapper.success(
        res,
        {
          userId: user.userId,
          name: user.name,
          scheduledPermanentDeletionAt: deletionResult.scheduledPermanentDeletionAt,
          daysRemaining: deletionResult.daysRemaining || 30,
          success: true,
        },
        'Your FiLive account has been successfully scheduled for deletion. You have a 30-day grace period to recover your account.'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  const DEFAULT_PLAY_STORE_URL =
    'https://play.google.com/store/apps/details?id=com.app.filive&pcampaignid=web_share';

  const buildDownloadLinksPayload = (settings: Record<string, any>) => ({
    play_store_url:
      settings.play_store_url !== undefined
        ? String(settings.play_store_url || '').trim()
        : DEFAULT_PLAY_STORE_URL,
    app_store_url: String(settings.app_store_url || '').trim(),
    appgallery_url: String(settings.appgallery_url || '').trim(),
  });

  /**
   * GET /v1/api/web/download-links
   * Public endpoint returning app store / play store download URLs for the website
   */
  router.get('/download-links', async (req: Request, res: Response) => {
    try {
      const appSettingService = Container.get(AppSettingService);
      const settings = await appSettingService.getSettings();
      return ResponseWrapper.success(
        res,
        buildDownloadLinksPayload(settings),
        'Download links fetched successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });

  /**
   * GET /v1/api/web/legal
   * Get dynamic legal documents (Privacy Policy, User Agreement) for public website
   */
  router.get('/legal', async (req: Request, res: Response) => {
    try {
      const appSettingService = Container.get(AppSettingService);
      const settings = await appSettingService.getSettings();
      const downloadLinks = buildDownloadLinksPayload(settings);
      return ResponseWrapper.success(
        res,
        {
          privacy_policy_content: settings.privacy_policy_content || '',
          privacy_policy_updated_at: settings.privacy_policy_updated_at || '17 November 2026',
          privacy_policy_url: settings.privacy_policy_url || 'https://filive.in/privacy-policy',
          user_agreement_content: settings.user_agreement_content || '',
          user_agreement_updated_at: settings.user_agreement_updated_at || '17 November 2026',
          user_agreement_url: settings.terms_conditions_url || 'https://filive.in/user-agreement',
          refund_policy_content: settings.refund_policy_content || '',
          refund_policy_updated_at: settings.refund_policy_updated_at || '17 November 2026',
          refund_policy_url: settings.refund_policy_url || 'https://filive.in/refund-policy',
          child_safety_policy_content: settings.child_safety_policy_content || '',
          child_safety_policy_updated_at: settings.child_safety_policy_updated_at || '17 November 2026',
          child_safety_policy_url: settings.child_safety_policy_url || 'https://filive.in/child-safety',
          delete_account_url: settings.delete_account_url || 'https://filive.in/delete-account',
          about_us_title: settings.about_us_title || 'About FiLive',
          about_us_content: settings.about_us_content || '',
          company_name: settings.company_name || 'FiLive Entertainment Private Limited',
          official_website_url: settings.official_website_url || 'https://filive.in',
          contact_us_email: settings.contact_us_email || 'support@filive.in',
          contact_us_phone: settings.contact_us_phone || '',
          contact_us_address: settings.contact_us_address || '',
          ...downloadLinks,
        },
        'Website legal policies fetched successfully'
      );
    } catch (error: any) {
      return ResponseWrapper.error(res, error);
    }
  });
};
