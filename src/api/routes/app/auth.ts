import { Router, Request, Response } from 'express';
import Container from "typedi";
import { AuthenticationService } from "../../../services/common/AuthenticationService";
import { ResponseWrapper } from '../../responseWrapper';
import { validate } from '../../validators';
import { sendOtpSchema, verifyOtpSchema, userRegisterSchema, userLoginSchema, googleLoginSchema, facebookLoginSchema } from '../../validators/auth';
import { appAuthMiddleware } from '../../middleware/appAuthMiddleware';
import { UserService } from '../../../services/app/UserService';
import User from '../../../models/User';
import { countryCodeFromIpHeaders, extractClientIp, resolveIpCountryFromRequest } from '../../../utils/phoneCountry';
import { normalizeCoinSellerFlags } from '../../../utils/activeStorePopulate';
import { attachUserCountryAndAge } from '../../../utils/userLookup';

export default (router: Router) => {
    const authService = Container.get(AuthenticationService);

    /**
     * @swagger
     * /app/auth/send-otp:
     *   post:
     *     summary: Send OTP to mobile
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - extension
     *               - mobile
     *             properties:
     *               extension:
     *                 type: string
     *               mobile:
     *                 type: string
     *               countryId:
     *                 type: string
     *               countryCode:
     *                 type: string
     *                 description: ISO country code from SIM/network
     *     responses:
     *       200:
     *         description: OTP sent successfully
     */
    const getDeviceSignals = (req: Request) => {
        const deviceId = (req.body.deviceId || req.headers['x-device-id'] || req.headers['device-id'] || '').toString().trim();
        const deviceModel = (req.body.deviceModel || req.headers['x-device-model'] || '').toString().trim();
        return { deviceId, deviceModel };
    };

    router.post('/auth/send-otp',
        validate(sendOtpSchema, 'body'),
        async (req: Request, res: Response) => {
            try {
                const { extension, mobile, countryId, countryCode, referredBy, channel } = req.body;
                const { deviceId, deviceModel } = getDeviceSignals(req);
                const fullMobile = `${extension}${mobile}`;
                const result = await authService.userSendOTP(fullMobile, countryId, referredBy, {
                    countryCode,
                    extension,
                    ipCountry: countryCodeFromIpHeaders(req.headers) || undefined,
                    deviceId,
                    deviceModel,
                    channel: channel || 'auto',
                });
                return ResponseWrapper.success(res, result, result.message || 'OTP sent successfully');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    router.post('/auth/resend-otp',
        async (req: Request, res: Response) => {
            try {
                const { extension, mobile, email, channel } = req.body;
                const fullMobile = mobile ? `${extension || ''}${mobile}` : undefined;
                const result = await authService.resendOtp({
                    email,
                    mobile: fullMobile,
                    extension,
                    channel: channel || 'auto'
                });
                return ResponseWrapper.success(res, result, result.message || 'OTP resent successfully');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    /**
     * @swagger
     * /app/auth/verify-otp:
     *   post:
     *     summary: Verify mobile OTP
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - extension
     *               - mobile
     *               - otp
     *             properties:
     *               extension:
     *                 type: string
     *               mobile:
     *                 type: string
     *               otp:
     *                 type: string
     *     responses:
     *       200:
     *         description: OTP verified successfully
     */
    router.post('/auth/verify-otp',
        validate(verifyOtpSchema, 'body'),
        async (req: Request, res: Response) => {
            try {
                const { extension, mobile, otp, countryId, countryCode } = req.body;
                const { deviceId, deviceModel } = getDeviceSignals(req);
                const fullMobile = `${extension}${mobile}`;
                const result = await authService.userVerifyOTP(
                    fullMobile,
                    otp,
                    deviceId,
                    deviceModel,
                    'filive',
                    {
                        countryId,
                        countryCode,
                        extension,
                        ipCountry: countryCodeFromIpHeaders(req.headers) || undefined,
                    }
                );
                return ResponseWrapper.success(res, result, 'OTP verified successfully');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    /**
     * @swagger
     * /app/auth/firebase-phone-login:
     *   post:
     *     summary: Login/Signup using verified Firebase Phone Auth ID Token
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - idToken
     *             properties:
     *               idToken:
     *                 type: string
     *               referralCode:
     *                 type: string
     *     responses:
     *       200:
     *         description: Firebase phone login successful
     */
    router.post('/auth/check-phone', async (req: Request, res: Response) => {
        try {
            const { extension, mobile } = req.body || {};
            const result = await authService.checkPhoneAvailability(extension || '91', mobile);
            return ResponseWrapper.success(res, result, 'Phone availability checked successfully');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    router.post('/auth/login', async (req: Request, res: Response) => {
        try {
            const { identifier, email, mobile, extension, password, appType, countryId, countryCode } = req.body || {};
            const resolvedIdent = (identifier || email || (mobile ? `${extension || ''}${mobile}` : '')).toString().trim();
            if (!resolvedIdent || !password) {
                return ResponseWrapper.error(res, 'Phone/email and password are required', 400);
            }
            const { deviceId, deviceModel } = getDeviceSignals(req);
            const result = await authService.userLogin(
                resolvedIdent,
                password.toString(),
                appType === 'fivo' ? 'fivo' : 'filive',
                deviceId,
                deviceModel,
                {
                    countryId,
                    countryCode,
                    extension,
                    ipCountry: countryCodeFromIpHeaders(req.headers) || undefined,
                }
            );
            return ResponseWrapper.success(res, result, 'Login successful');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    router.post('/auth/forgot-password', async (req: Request, res: Response) => {
        try {
            const { email, mobile, extension, channel } = req.body || {};
            const result = await authService.userForgotPassword({
                email,
                mobile,
                extension,
                channel: channel || 'auto',
            });
            return ResponseWrapper.success(res, result, result.message || 'Password reset OTP sent successfully');
        } catch (error: any) {
            return ResponseWrapper.error(res, error, 400);
        }
    });

    router.post('/auth/verify-reset-otp', async (req: Request, res: Response) => {
        try {
            const { email, mobile, extension, otp, accessToken } = req.body || {};
            const result = await authService.verifyResetPasswordOtp({
                email,
                mobile,
                extension,
                otp,
                accessToken,
            });
            return ResponseWrapper.success(res, result, 'OTP verified successfully');
        } catch (error: any) {
            return ResponseWrapper.error(res, error, 400);
        }
    });

    router.post('/auth/reset-password', async (req: Request, res: Response) => {
        try {
            const { email, mobile, extension, otp, accessToken, newPassword } = req.body || {};
            const result = await authService.userResetPassword({
                email,
                mobile,
                extension,
                otp,
                accessToken,
                newPassword,
            });
            return ResponseWrapper.success(res, result, 'Password reset successfully. You can now sign in with your new password.');
        } catch (error: any) {
            return ResponseWrapper.error(res, error, 400);
        }
    });

    router.post('/auth/firebase-phone-login', async (req: Request, res: Response) => {
        try {
            const { idToken, referralCode, countryId, countryCode, extension } = req.body || {};
            const { deviceId, deviceModel } = getDeviceSignals(req);
            const result = await authService.userVerifyFirebaseToken(
                idToken,
                deviceId,
                deviceModel,
                referralCode,
                'filive',
                {
                    countryId,
                    countryCode,
                    extension,
                    ipCountry: countryCodeFromIpHeaders(req.headers) || undefined,
                }
            );
            return ResponseWrapper.success(res, result, 'Firebase phone login successful');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    router.post('/auth/msg91-phone-login', async (req: Request, res: Response) => {
        try {
            const { accessToken, extension, mobile, referralCode, countryId, countryCode } = req.body || {};
            const { deviceId, deviceModel } = getDeviceSignals(req);
            const result = await authService.userVerifyMsg91Token({
                accessToken,
                extension,
                mobile,
                countryId,
                countryCode,
                ipCountry: countryCodeFromIpHeaders(req.headers) || undefined,
                deviceId,
                deviceModel,
                referralCode,
            });
            return ResponseWrapper.success(res, result, 'MSG91 phone login successful');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    /**
     * Browser-based Google OAuth 2.0 Start (SHA-1 independent fallback/primary flow)
     * GET /v1/api/app/auth/google/start
     */
    router.get('/auth/google/start', async (req: Request, res: Response) => {
        try {
            const callbackUrl = req.query.callbackUrl?.toString();
            const redirectUri = req.query.redirectUri?.toString();
            const authUrl = await authService.buildGoogleOAuthUrl({
                callbackUrl,
                redirectUri,
            });
            return res.redirect(302, authUrl);
        } catch (error: any) {
            const redirectBase =
                req.query.redirectUri?.toString() === 'fivo://google-auth'
                    ? 'fivo://google-auth'
                    : 'filive://google-auth';
            const msg = encodeURIComponent(error?.message || 'Google login unavailable');
            return res.redirect(302, `${redirectBase}?error=${msg}`);
        }
    });

    /**
     * Browser-based Google OAuth 2.0 Callback
     * GET /v1/api/app/auth/google/callback
     */
    router.get('/auth/google/callback', async (req: Request, res: Response) => {
        try {
            const { redirectUrl } = await authService.handleGoogleOAuthCallback({
                code: req.query.code?.toString(),
                state: req.query.state?.toString(),
                error: req.query.error?.toString(),
                error_description: req.query.error_description?.toString(),
            });
            const safeEscaped = redirectUrl.replace(/"/g, '&quot;');
            const jsUrl = JSON.stringify(redirectUrl);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Returning to FiLive...</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; min-height: 100vh; margin: 0; align-items: center; justify-content: center; background: #120b24; color: #fff; text-align: center; padding: 24px; }
    .card { max-width: 360px; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.14); border-radius: 20px; padding: 28px 22px; }
    .btn { display: inline-block; margin-top: 16px; padding: 12px 24px; border-radius: 999px; background: linear-gradient(90deg,#7C6FCD,#EF0083); color: #fff; text-decoration: none; font-weight: 700; font-size: 14px; }
    p { font-size: 13px; color: rgba(255,255,255,0.75); margin: 8px 0 0; }
  </style>
</head>
<body>
  <div class="card">
    <h2 style="margin:0;font-size:18px;">Google Sign-In Complete</h2>
    <p>Redirecting back to FiLive...</p>
    <a class="btn" href="${safeEscaped}">Continue to FiLive</a>
  </div>
  <script>
    window.location.replace(${jsUrl});
  </script>
</body>
</html>`);
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    /**
     * Exchange Google OAuth handoff token for verified social user data
     * POST /v1/api/app/auth/google/handoff
     */
    router.post('/auth/google/handoff', async (req: Request, res: Response) => {
        try {
            const handoff = (req.body?.handoff || req.query?.handoff || '').toString();
            const data = authService.exchangeGoogleOAuthHandoff(handoff);
            return ResponseWrapper.success(res, data, 'Google OAuth handoff verified');
        } catch (error: any) {
            return ResponseWrapper.error(res, error, 400);
        }
    });

    /**
     * @swagger
     * /app/auth/google:
     *   post:
     *     summary: Google Login and Sign up
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               idToken:
     *                 type: string
     *               accessToken:
     *                 type: string
     *               email:
     *                 type: string
     *               name:
     *                 type: string
     *               googleId:
     *                 type: string
     *               photoUrl:
     *                 type: string
     *               countryId:
     *                 type: string
     *               countryCode:
     *                 type: string
     *               referredBy:
     *                 type: string
     *     responses:
     *       200:
     *         description: Google authentication successful
     */
    router.post('/auth/google',
        validate(googleLoginSchema, 'body'),
        async (req: Request, res: Response) => {
            try {
                const { idToken, accessToken, serverAuthCode, email, name, googleId, photoUrl, countryId, countryCode, lat, lng, referredBy, extension, deviceLocale, localeCountryCode, timezoneName, timezoneOffsetMinutes } = req.body;
                const { deviceId, deviceModel } = getDeviceSignals(req);
                const clientIp = extractClientIp(req) || undefined;
                const ipCountry = (await resolveIpCountryFromRequest(req)) || undefined;
                const parsedLat = lat != null ? Number(lat) : (req.body.location?.lat != null ? Number(req.body.location.lat) : undefined);
                const parsedLng = lng != null ? Number(lng) : (req.body.location?.lng != null ? Number(req.body.location.lng) : undefined);
                const parsedTzOffset = timezoneOffsetMinutes != null ? Number(timezoneOffsetMinutes) : undefined;
                const result = await authService.googleAuth({
                    idToken,
                    accessToken,
                    serverAuthCode,
                    email,
                    name,
                    googleId,
                    photoUrl,
                    countryId,
                    countryCode,
                    lat: Number.isFinite(parsedLat) ? parsedLat : undefined,
                    lng: Number.isFinite(parsedLng) ? parsedLng : undefined,
                    referredBy,
                    extension,
                    ipCountry,
                    clientIp,
                    deviceLocale,
                    localeCountryCode,
                    timezoneName,
                    timezoneOffsetMinutes: Number.isFinite(parsedTzOffset) ? parsedTzOffset : undefined,
                    deviceId,
                    deviceModel,
                });
                return ResponseWrapper.success(res, result, 'Google authentication successful');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    /**
     * @swagger
     * /app/auth/facebook:
     *   post:
     *     summary: Facebook Login and Sign up
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               accessToken:
     *                 type: string
     *               email:
     *                 type: string
     *               name:
     *                 type: string
     *               facebookId:
     *                 type: string
     *               photoUrl:
     *                 type: string
     *               countryId:
     *                 type: string
     *               countryCode:
     *                 type: string
     *               referredBy:
     *                 type: string
     *     responses:
     *       200:
     *         description: Facebook authentication successful
     */
    router.post('/auth/facebook',
        validate(facebookLoginSchema, 'body'),
        async (req: Request, res: Response) => {
            try {
                const { accessToken, email, name, facebookId, photoUrl, countryId, countryCode, referredBy, extension } = req.body;
                const { deviceId, deviceModel } = getDeviceSignals(req);
                const ipCountry = (await resolveIpCountryFromRequest(req)) || undefined;
                const result = await authService.facebookAuth({
                    accessToken,
                    email,
                    name,
                    facebookId,
                    photoUrl,
                    countryId,
                    countryCode,
                    referredBy,
                    extension,
                    ipCountry,
                    deviceId,
                    deviceModel,
                });
                return ResponseWrapper.success(res, result, 'Facebook authentication successful');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    /**
     * @swagger
     * /app/auth/social-login:
     *   post:
     *     summary: Unified Social Login (Google or Facebook)
     *     tags: [Auth]
     *     requestBody:
     *       required: true
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             required:
     *               - provider
     *             properties:
     *               provider:
     *                 type: string
     *                 enum: [google, facebook]
     *               idToken:
     *                 type: string
     *               accessToken:
     *                 type: string
     *               email:
     *                 type: string
     *               name:
     *                 type: string
     *               socialId:
     *                 type: string
     *               photoUrl:
     *                 type: string
     *     responses:
     *       200:
     *         description: Social authentication successful
     */
    router.post('/auth/social-login', async (req: Request, res: Response) => {
        try {
            const provider = (req.body.provider || req.body.loginType || '').toString().toLowerCase().trim();
            const idToken = req.body.idToken || (provider === 'google' ? req.body.token : undefined);
            const accessToken = req.body.accessToken || (provider !== 'google' ? req.body.token : undefined) || (provider === 'google' ? req.body.token : undefined);
            const serverAuthCode = req.body.serverAuthCode;
            const email = req.body.email;
            const name = req.body.name;
            const socialId = req.body.socialId || req.body.googleId || req.body.facebookId || req.body.appleId;
            const photoUrl = req.body.photoUrl || req.body.avatar;
            const countryId = req.body.countryId;
            const countryCode = req.body.countryCode;
            const referredBy = req.body.referredBy || req.body.referralCode;
            const extension = req.body.extension;
            const deviceLocale = req.body.deviceLocale;
            const localeCountryCode = req.body.localeCountryCode;
            const timezoneName = req.body.timezoneName;
            const parsedTzOffset = req.body.timezoneOffsetMinutes != null ? Number(req.body.timezoneOffsetMinutes) : undefined;
            const timezoneOffsetMinutes = Number.isFinite(parsedTzOffset) ? parsedTzOffset : undefined;
            const clientIp = extractClientIp(req) || undefined;
            const ipCountry = (await resolveIpCountryFromRequest(req)) || undefined;
            const { deviceId, deviceModel } = getDeviceSignals(req);

            if (provider === 'google') {
                const parsedLat = req.body.lat != null ? Number(req.body.lat) : (req.body.location?.lat != null ? Number(req.body.location.lat) : undefined);
                const parsedLng = req.body.lng != null ? Number(req.body.lng) : (req.body.location?.lng != null ? Number(req.body.location.lng) : undefined);
                const result = await authService.googleAuth({
                    idToken,
                    accessToken,
                    serverAuthCode,
                    email,
                    name,
                    googleId: socialId,
                    photoUrl,
                    countryId,
                    countryCode,
                    lat: Number.isFinite(parsedLat) ? parsedLat : undefined,
                    lng: Number.isFinite(parsedLng) ? parsedLng : undefined,
                    referredBy,
                    extension,
                    ipCountry,
                    clientIp,
                    deviceLocale,
                    localeCountryCode,
                    timezoneName,
                    timezoneOffsetMinutes,
                    deviceId,
                    deviceModel,
                });
                return ResponseWrapper.success(res, result, 'Google authentication successful');
            } else if (provider === 'facebook') {
                const result = await authService.facebookAuth({
                    accessToken: accessToken || idToken,
                    email,
                    name,
                    facebookId: socialId,
                    photoUrl,
                    countryId,
                    countryCode,
                    referredBy,
                    extension,
                    ipCountry,
                    clientIp,
                    deviceLocale,
                    localeCountryCode,
                    timezoneName,
                    timezoneOffsetMinutes,
                    deviceId,
                    deviceModel,
                });
                return ResponseWrapper.success(res, result, 'Facebook authentication successful');
            } else if (provider === 'apple') {
                const result = await authService.appleAuth({
                    identityToken: idToken,
                    authorizationCode: accessToken,
                    email,
                    name,
                    appleId: socialId,
                    photoUrl,
                    countryId,
                    countryCode,
                    referredBy,
                    extension,
                    ipCountry,
                    clientIp,
                    deviceLocale,
                    localeCountryCode,
                    timezoneName,
                    timezoneOffsetMinutes,
                    deviceId,
                    deviceModel,
                });
                return ResponseWrapper.success(res, result, 'Apple authentication successful');
            } else {
                return ResponseWrapper.error(res, `Invalid social provider '${provider}'. Supported: google, facebook, apple`);
            }
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    /**
     * @swagger
     * /app/auth/apple:
     *   post:
     *     summary: Apple Login and Sign up
     *     tags: [Auth]
     */
    router.post('/auth/apple', async (req: Request, res: Response) => {
        try {
            const { identityToken, idToken, authorizationCode, accessToken, email, name, appleId, photoUrl, countryId, countryCode, referredBy, extension, deviceLocale, localeCountryCode, timezoneName, timezoneOffsetMinutes } = req.body;
            const { deviceId, deviceModel } = getDeviceSignals(req);
            const clientIp = extractClientIp(req) || undefined;
            const ipCountry = (await resolveIpCountryFromRequest(req)) || undefined;
            const parsedTzOffset = timezoneOffsetMinutes != null ? Number(timezoneOffsetMinutes) : undefined;
            const result = await authService.appleAuth({
                identityToken: identityToken || idToken,
                authorizationCode: authorizationCode || accessToken,
                email,
                name,
                appleId,
                photoUrl,
                countryId,
                countryCode,
                referredBy,
                extension,
                ipCountry,
                clientIp,
                deviceLocale,
                localeCountryCode,
                timezoneName,
                timezoneOffsetMinutes: Number.isFinite(parsedTzOffset) ? parsedTzOffset : undefined,
                deviceId,
                deviceModel,
            });
            return ResponseWrapper.success(res, result, 'Apple authentication successful');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    /**
     * @swagger
     * /app/auth/social-settings:
     *   get:
     *     summary: Get Client Public Social Authentication Keys & Toggles
     *     tags: [Auth]
     *     responses:
     *       200:
     *         description: Social authentication configuration for mobile client
     */
    router.get('/auth/social-settings', async (req: Request, res: Response) => {
        try {
            const settings = await authService.getSocialAuthSettings();
            return ResponseWrapper.success(res, settings, 'Social settings fetched successfully');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    /**
     * @swagger
     * /app/auth/logout:
     *   post:
     *     summary: User logout
     *     tags: [Auth]
     *     security:
     *       - bearerAuth: []
     *     requestBody:
     *       content:
     *         application/json:
     *           schema:
     *             type: object
     *             properties:
     *               fcmToken:
     *                 type: string
     *     responses:
     *       200:
     *         description: Logged out successfully
     */
        router.get('/auth/me',
        appAuthMiddleware,
        async (req: Request, res: Response) => {
            try {
                const userId = req.user?.id;
                const user = await User.findById(userId).populate('profileImage').populate('countryId');
                if (!user) {
                    return ResponseWrapper.error(res, 'User not found', 404);
                }
                const userObj = await attachUserCountryAndAge(normalizeCoinSellerFlags(user.toObject ? user.toObject() : { ...user }));
                return ResponseWrapper.success(res, userObj, 'Current user profile fetched successfully');
            } catch (error: any) {
                return ResponseWrapper.error(res, error);
            }
        });

    router.post('/auth/fcm-token', appAuthMiddleware, async (req: Request, res: Response) => {
        try {
            const userId = req.user?.id;
            const { token, fcmToken, deviceType, sendWelcome, isLogin } = req.body || {};
            const targetToken = token || fcmToken;
            if (!targetToken) {
                return ResponseWrapper.error(res, 'FCM token is required', 400);
            }
            const userService = Container.get(UserService);
            const shouldWelcome = Boolean(sendWelcome || isLogin);
            const result = await userService.registerFcmToken(userId, targetToken, deviceType, shouldWelcome);
            return ResponseWrapper.success(res, result, result.message);
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });

    router.post('/auth/logout', async (req: Request, res: Response) => {
        try {
            const userId = req.user?.id;
            const { fcmToken } = req.body || {};
            if (userId) {
                await authService.logout(userId, fcmToken);
            }
            return ResponseWrapper.success(res, null, 'Logged out successfully');
        } catch (error: any) {
            return ResponseWrapper.error(res, error);
        }
    });
}


