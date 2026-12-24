import dotenv from 'dotenv';
import process from 'process';

const envFound = dotenv.config();
if (!envFound) throw new Error(' ⚠️ No Environment Variable File Found ⚠️ ');

export default {
    port: parseInt(process.env.PORT || '3000', 10),
    auth: {
        secret: process.env.JWT_SECRET || 'H53dLV$Uy?v9#6L',
        accessExpiry: '1h', // 1 hour
        refreshExpiry: '7d', // 7 days
        rememberExpiry: '30d' // 30 days for "Remember Me"
    },
    backend: {
        url: process.env.BACKEND_URL || process.env.APP_URL || ''
    },
    database: {
        mongo: {
            uri: process.env.MONGODB_URI || ''
        }
    },
    google: {
        mapsApiKey: process.env.GOOGLE_MAPS_API_KEY || '',
        clientId: process.env.GOOGLE_CLIENT_ID || '',
        translateApiKey: process.env.GOOGLE_TRANSLATE_API_KEY || ''
    },
    apple: {
        clientId: process.env.APPLE_CLIENT_ID || ''
    },
    /**
     * Facebook Login Configuration
     * Guide & Keytool commands: see src/config/facebook_setup_guide.md
     * Keytool command for Android Key Hash:
     * keytool -exportcert -alias androiddebugkey -keystore ~/.android/debug.keystore | openssl sha1 -binary | openssl base64
     */
    facebook: {
        appId: process.env.FACEBOOK_APP_ID || '1498340645678792',
        appSecret: process.env.FACEBOOK_APP_SECRET || '8655589e4aa5fecbfe334b5668e504af',
        clientToken: process.env.FACEBOOK_CLIENT_TOKEN || 'e3f14dd6a8a2ec550854108adba7e008'
    },
    microsoft: {
        tenantId: process.env.MICROSOFT_TENANT_ID || 'undefined',
        clientId: process.env.MICROSOFT_CLIENT_ID || 'undefined',
        clientSecretValue: process.env.MICROSOFT_CLIENT_SECRET_VALUE || 'undefined'
    },
    email: {
        authFrom: process.env.EMAIL_AUTH || process.env.EMAIL_FROM || process.env.SMTP_USER || '',
        smtp: {
            host: process.env.SMTP_HOST || '',
            port: parseInt(process.env.SMTP_PORT || '465', 10),
            secure: process.env.SMTP_SECURE
                ? process.env.SMTP_SECURE === 'true'
                : parseInt(process.env.SMTP_PORT || '465', 10) === 465, // true for 465, false for other ports
            auth: {
                user: process.env.SMTP_USER || '',
                pass: process.env.SMTP_PASS || ''
            }
        }
    },
    cloudinary: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
        apiKey: process.env.CLOUDINARY_API_KEY || '',
        apiSecret: process.env.CLOUDINARY_API_SECRET || ''
    },
    razorpay: {
        keyId: process.env.RAZORPAY_KEY_ID || '',
        keySecret: process.env.RAZORPAY_KEY_SECRET || '',
        webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || ''
    },
    cashfree: {
        appId: process.env.CASHFREE_APP_ID || '',
        secretKey: process.env.CASHFREE_SECRET_KEY || '',
        mode: process.env.CASHFREE_MODE || 'production',
        apiVersion: process.env.CASHFREE_API_VERSION || '2023-08-01',
    },
    nekpay: {
        gatewayUrl: process.env.NEKPAY_GATEWAY_URL || 'https://api.nekpayment.com',
        mode: process.env.NEKPAY_MODE || 'test',
        mchId: process.env.NEKPAY_MCH_ID || '',
        secretKey: process.env.NEKPAY_SECRET_KEY || '',
        payType: process.env.NEKPAY_PAY_TYPE || '',
        testMchId: process.env.NEKPAY_TEST_MCH_ID || '999100111',
        testSecretKey: process.env.NEKPAY_TEST_SECRET_KEY || '741dc77231d8466aaa352c5ddb52bd07',
        testPayType: process.env.NEKPAY_TEST_PAY_TYPE || '151',
        notifyUrl: process.env.NEKPAY_NOTIFY_URL || '',
        pageUrl: process.env.NEKPAY_PAGE_URL || '',
        callbackIp: process.env.NEKPAY_CALLBACK_IP || '18.138.7.232',
    },
    bladepay: {
        mode: process.env.BLADEPAY_MODE || 'production',
        baseUrl: process.env.BLADEPAY_BASE_URL || '',
        apiToken: process.env.BLADEPAY_API_TOKEN || '',
        testBaseUrl: process.env.BLADEPAY_TEST_BASE_URL || '',
        testApiToken: process.env.BLADEPAY_TEST_API_TOKEN || '',
        notifyUrl: process.env.BLADEPAY_NOTIFY_URL || '',
        returnUrl: process.env.BLADEPAY_RETURN_URL || '',
        usdtCurrency: process.env.BLADEPAY_USDT_CURRENCY || 'USDT',
        usdtBaseUrl: process.env.BLADEPAY_USDT_BASE_URL || '',
        usdtApiToken: process.env.BLADEPAY_USDT_API_TOKEN || '',
    },
    sunpay: {
        mode: process.env.SUNPAY_MODE || 'production',
        baseUrl: process.env.SUNPAY_BASE_URL || '',
        apiToken: process.env.SUNPAY_API_TOKEN || '',
        testBaseUrl: process.env.SUNPAY_TEST_BASE_URL || 'http://localhost:4009',
        testApiToken: process.env.SUNPAY_TEST_API_TOKEN || '',
        notifyUrl: process.env.SUNPAY_NOTIFY_URL || '',
        returnUrl: process.env.SUNPAY_RETURN_URL || '',
    },
    firebase: {
        /** Absolute or relative path to Firebase service account JSON file */
        serviceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '',
        /** Alternative: raw JSON string of the service account (for hosted envs) */
        serviceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON || ''
    },
    digiverification: {
        baseUrl: process.env.DIGIVERIFICATION_BASE_URL || 'https://api.digiverification.com',
        partnerCode: process.env.DIGIVERIFICATION_PARTNER_CODE || 'ESP00116',
        tokenKey: process.env.DIGIVERIFICATION_TOKEN_KEY || '735c6e47fe346bdec8c9fead340e1f911b5fcf9f'
    },
    agora: {
        appId: process.env.AGORA_APP_ID || 'ca641267ba3648fa8c2f2474e9eeac72',
        appCertificate: process.env.AGORA_APP_CERTIFICATE || '256cb89b013645978d1f6af54899d414'
    },
};
