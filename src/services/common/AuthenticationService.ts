import { Container, Inject, Service } from "typedi";
import mongoose from "mongoose";
import axios from "axios";
import crypto from "crypto";
import User, { IUser } from '../../models/User';
import { BannedDevice } from '../../models/BannedDevice';
import Follow from '../../models/Follow';
import bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';
import config from "../../config";
import { EmailService } from "./emailService";
import { AppSettingService } from "./AppSettingService";
import { CONSTANTS } from "../../config/constants";
import { addMinutes } from "date-fns";
import AppLogger from '../../api/loaders/logger';
import { ensureUserReferralCode, getReferralDeepLink } from '../../utils/referral';
import { resolveCountryFromSignals, isoFromDialCode } from '../../utils/phoneCountry';
import { resolveCountryObject } from '../../utils/userLookup';
import OtpDeliveryService, { OtpChannel } from './OtpDeliveryService';
import { normalizeCoinSellerFlags } from '../../utils/activeStorePopulate';
import admin from 'firebase-admin';
import AdminAuditLog from '../../models/AdminAuditLog';
import { isMasterSuperAdminEmail } from '../../constants/adminAccounts';
import {
    buildOtpAuthUri,
    decryptTotpSecret,
    encryptTotpSecret,
    generateTotpSecret,
    verifyTotpCode,
} from '../../utils/totp';


@Service()
export class AuthenticationService {
    constructor(
        @Inject('mongoConnection') private mongoConnection: typeof mongoose,
        @Inject() private emailService: EmailService,
        @Inject() private appSettingService: AppSettingService,
    ) { }

    public async registerActiveSession(userId: string, token: string): Promise<void> {
        try {
            await User.findByIdAndUpdate(userId, { currentAuthToken: token });

            const io = Container.has('io') ? Container.get<any>('io') : null;
            if (io) {
                const userRoom = `user_${userId}`;
                io.to(userRoom).emit('session_terminated', {
                    message: 'You have been logged out because your account was logged in on another device.'
                });
                const sockets = await io.in(userRoom).fetchSockets();
                for (const s of sockets) {
                    s.disconnect(true);
                }
            }
        } catch (err: any) {
            AppLogger.warn(`Failed to register active session for user ${userId}: ${err.message}`);
        }
    }

    private generateToken(userId: string, role: string): string {
        const payload = { userId, role };
        const secret = config.auth.secret;
        const expiresIn =
            role === 'admin' ? CONSTANTS.JWT_ADMIN_ACCESS_EXPIRY : '36500d';
        const token = jwt.sign(payload, secret, { expiresIn }) as string;
        void this.registerActiveSession(userId, token);
        return token;
    }

    /**
     * Checks if the device is banned in BannedDevice collection or across users.
     * Throws DEVICE_BANNED error if device is banned.
     */
    public async assertDeviceNotBanned(deviceId?: string): Promise<void> {
        if (!deviceId || typeof deviceId !== 'string') return;
        const trimmed = deviceId.trim();
        if (!trimmed) return;

        const bannedRecord = await BannedDevice.findOne({ deviceId: trimmed, isActive: true });
        if (bannedRecord) {
            throw new Error(`DEVICE_BANNED: This device has been banned from accessing FiLive (${bannedRecord.reason || 'Device Banned by Admin'}). You cannot create accounts or log in from this device.`);
        }

        const bannedUser = await User.findOne({ deviceId: trimmed, deviceBan: true });
        if (bannedUser) {
            await BannedDevice.findOneAndUpdate(
                { deviceId: trimmed },
                { deviceId: trimmed, bannedByUserId: bannedUser._id, isActive: true, reason: 'Device Banned by Admin' },
                { upsert: true }
            );
            throw new Error(`DEVICE_BANNED: This device has been banned from accessing FiLive. You cannot create accounts or log in from this device.`);
        }
    }

    /** Auto-clears expired temporary blocks; throws ACCOUNT_BLOCKED or DEVICE_BANNED for active restrictions (app users only). */
    private async assertUserNotBlocked(user: IUser, incomingDeviceId?: string): Promise<IUser> {
        if (!user) {
            return user;
        }

        if (user.userRole === 'admin') {
            const isDeactivated = user.isBlocked === true || (user as any).isActive === false || (user as any).status === 'inactive' || (user as any).status === 'disabled' || (user as any).status === 'suspended';
            if (isDeactivated) {
                throw new Error('ACCOUNT_DISABLED: Your administrator staff account has been deactivated or disabled.');
            }
            return user;
        }

        if (user.userRole !== 'user') {
            return user;
        }

        const deviceToCheck = incomingDeviceId || user.deviceId;
        if (deviceToCheck) {
            await this.assertDeviceNotBanned(deviceToCheck);
        }

        if (user.deviceBan) {
            if (deviceToCheck) {
                await BannedDevice.findOneAndUpdate(
                    { deviceId: deviceToCheck.trim() },
                    { deviceId: deviceToCheck.trim(), bannedByUserId: user._id, isActive: true, reason: 'Device Banned by Admin' },
                    { upsert: true }
                );
            }
            throw new Error(`DEVICE_BANNED: Your device has been banned from accessing FiLive (${user.blockReason || 'Device Banned by Admin'}). You cannot log in or register.`);
        }

        if (!user.isBlocked) {
            return user;
        }

        if (user.blockedUntil && new Date(user.blockedUntil).getTime() <= Date.now()) {
            user.isBlocked = false;
            user.blockedUntil = undefined;
            user.blockReason = undefined;
            user.instantBlock = false;
            user.deviceBan = false;
            await user.save();
            return user;
        }

        if (user.isPermanentlyDeleted) {
            throw new Error('ACCOUNT_PERMANENTLY_DELETED: This account was deleted over 30 days ago and has been permanently closed.');
        }

        const reason = user.blockReason || 'Your account has been restricted by Admin';
        const until = user.blockedUntil
            ? ` Until: ${new Date(user.blockedUntil).toISOString()}`
            : ' This restriction is permanent.';
        throw new Error(`ACCOUNT_BLOCKED: ${reason}.${until}`);
    }

    public checkAndHandleDeletedAccount(user: IUser): {
        isPendingDeletion: boolean;
        daysRemaining?: number;
        daysPassed?: number;
        deletionReason?: string;
        deletedAt?: Date;
    } {
        if (user.isPermanentlyDeleted) {
            throw new Error('ACCOUNT_PERMANENTLY_DELETED: This account was deleted over 30 days ago and has been permanently closed.');
        }

        if (user.isDeleted) {
            const now = Date.now();
            const deletedTime = user.deletedAt ? new Date(user.deletedAt).getTime() : now;
            const daysPassed = (now - deletedTime) / (1000 * 60 * 60 * 24);

            if (daysPassed > 30) {
                user.isPermanentlyDeleted = true;
                user.save().catch(() => { });
                throw new Error('ACCOUNT_PERMANENTLY_DELETED: This account was deleted over 30 days ago and has been permanently closed.');
            }

            const daysRemaining = Math.max(1, Math.ceil(30 - daysPassed));
            const daysPassedCount = Math.max(0, Math.floor(daysPassed));

            return {
                isPendingDeletion: true,
                daysRemaining,
                daysPassed: daysPassedCount,
                deletionReason: user.deletionReason || 'User requested account deletion',
                deletedAt: user.deletedAt,
            };
        }

        return { isPendingDeletion: false };
    }

    private generateOTP(digits: number = 4): string {
        // Default OTP is 1234 as per user request
        if (digits === 4) return '1234';

        // Generates a random OTP if not 4 digits (or if we want real random later)
        const min = Math.pow(10, digits - 1);
        const max = Math.pow(10, digits) - 1;
        return Math.floor(min + Math.random() * (max - min + 1)).toString();
    }

    private async recordAdminAudit(params: {
        action: string;
        actorId?: string;
        actorEmail?: string;
        targetId?: string;
        targetEmail?: string;
        status: 'success' | 'failure';
        ip?: string;
        userAgent?: string;
        details?: Record<string, unknown>;
    }): Promise<void> {
        try {
            await AdminAuditLog.create(params);
        } catch (err: any) {
            AppLogger.warn(`Failed to write AdminAuditLog: ${err?.message}`);
        }
    }

    async adminLogin(
        email: string,
        password: string,
        options?: { totpCode?: string; ip?: string; userAgent?: string }
    ): Promise<{ token: string; user: any }> {
        const cleanedEmail = (email || '').trim().toLowerCase();
        const user = await User.findOne({
            email: cleanedEmail,
            userRole: 'admin'
        })
            .select('+twoFactorSecretEncrypted')
            .populate('profileImage')
            .populate('adminRoleId');

        if (!user || !user.password) {
            await this.recordAdminAudit({
                action: 'admin_login',
                actorEmail: cleanedEmail,
                status: 'failure',
                ip: options?.ip,
                userAgent: options?.userAgent,
                details: { reason: 'account_not_found' },
            });
            throw new Error('Invalid email or password');
        }

        if (user.loginLockedUntil && new Date(user.loginLockedUntil).getTime() > Date.now()) {
            const unlockAt = new Date(user.loginLockedUntil).toISOString();
            await this.recordAdminAudit({
                action: 'admin_login',
                actorId: user._id.toString(),
                actorEmail: cleanedEmail,
                status: 'failure',
                ip: options?.ip,
                userAgent: options?.userAgent,
                details: { reason: 'account_locked', unlockAt },
            });
            throw new Error(`ACCOUNT_LOCKED: Too many failed login attempts. Try again after ${unlockAt}.`);
        }

        const isPasswordValid = await bcrypt.compare(password, user.password);
        if (!isPasswordValid) {
            const attempts = (user.failedLoginAttempts || 0) + 1;
            user.failedLoginAttempts = attempts;
            if (attempts >= 5) {
                user.loginLockedUntil = addMinutes(new Date(), 15);
            }
            await user.save();
            await this.recordAdminAudit({
                action: 'admin_login',
                actorId: user._id.toString(),
                actorEmail: cleanedEmail,
                status: 'failure',
                ip: options?.ip,
                userAgent: options?.userAgent,
                details: { reason: 'invalid_password', attempts },
            });
            throw new Error('Invalid email or password');
        }

        const isDeactivated = user.isBlocked === true || (user as any).isActive === false || (user as any).status === 'inactive' || (user as any).status === 'disabled' || (user as any).status === 'suspended';
        if (isDeactivated) {
            await this.recordAdminAudit({
                action: 'admin_login',
                actorId: user._id.toString(),
                actorEmail: cleanedEmail,
                status: 'failure',
                ip: options?.ip,
                userAgent: options?.userAgent,
                details: { reason: 'account_disabled' },
            });
            throw new Error('ACCOUNT_DISABLED: Your staff account has been deactivated or disabled by administrator.');
        }

        if (user.adminRoleId) {
            const role = user.adminRoleId as any;
            if (role && role.isActive === false) {
                throw new Error('ROLE_DISABLED: The administrative role assigned to your account is currently disabled.');
            }
        }

        if (user.twoFactorEnabled) {
            const suppliedCode = (options?.totpCode || '').trim();
            if (!suppliedCode) {
                throw new Error('2FA_REQUIRED: Google Authenticator 6-digit code is required');
            }
            let validTotp = false;
            try {
                if (user.twoFactorSecretEncrypted) {
                    const secret = decryptTotpSecret(user.twoFactorSecretEncrypted);
                    validTotp = verifyTotpCode(secret, suppliedCode, 1);
                }
            } catch {
                validTotp = false;
            }
            if (!validTotp) {
                const attempts = (user.failedLoginAttempts || 0) + 1;
                user.failedLoginAttempts = attempts;
                if (attempts >= 5) {
                    user.loginLockedUntil = addMinutes(new Date(), 15);
                }
                await user.save();
                await this.recordAdminAudit({
                    action: 'admin_login_2fa',
                    actorId: user._id.toString(),
                    actorEmail: cleanedEmail,
                    status: 'failure',
                    ip: options?.ip,
                    userAgent: options?.userAgent,
                    details: { reason: 'invalid_totp', attempts },
                });
                throw new Error('Invalid Google Authenticator 2FA code');
            }
        }

        const token = this.generateToken(user._id.toString(), user.userRole);

        // Persist active token synchronously so previous admin sessions are invalidated immediately
        user.currentAuthToken = token;
        user.lastLoginAt = new Date();
        user.failedLoginAttempts = 0;
        user.loginLockedUntil = undefined;
        await user.save();

        await this.recordAdminAudit({
            action: 'admin_login',
            actorId: user._id.toString(),
            actorEmail: cleanedEmail,
            status: 'success',
            ip: options?.ip,
            userAgent: options?.userAgent,
            details: { twoFactorUsed: Boolean(user.twoFactorEnabled) },
        });

        const cleanedUserEmail = (user.email || '').trim().toLowerCase();
        const roleName = ((user.adminRoleId as any)?.name || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
        const isRoleSuperAdmin = (user.adminRoleId as any)?.isSuperAdmin === true || roleName === 'SUPERADMIN';
        const isMasterSuperAdmin = isMasterSuperAdminEmail(cleanedUserEmail);
        const isSuperAdmin = isMasterSuperAdmin || isRoleSuperAdmin;

        const roleObj = user.adminRoleId && typeof user.adminRoleId === 'object' ? user.adminRoleId : null;

        const userObj: any = normalizeCoinSellerFlags((user as any).toObject ? (user as any).toObject() : user);
        delete userObj.password;
        delete userObj.twoFactorSecretEncrypted;
        delete userObj.twoFactorTempSecretEncrypted;
        delete userObj.currentAuthToken;

        const enhancedUser = {
            ...userObj,
            isSuperAdmin,
            twoFactorEnabled: Boolean(user.twoFactorEnabled),
            adminRole: roleObj
                ? {
                    _id: (roleObj as any)._id,
                    id: (roleObj as any)._id,
                    name: (roleObj as any).name,
                    description: (roleObj as any).description,
                    permissions: (roleObj as any).permissions || [],
                    isActive: (roleObj as any).isActive !== false,
                }
                : null,
            permissions: (roleObj as any)?.permissions || [],
            isActive: !user.isBlocked,
            status: user.isBlocked ? 'inactive' : 'active',
        };

        return { token, user: enhancedUser };
    }

    async userRegister(data: {
        name: string;
        email?: string;
        mobile?: string;
        password?: string;
        gender?: 'Male' | 'Female' | 'Other';
        dob?: Date | string;
        appType?: 'filive' | 'fivo';
        referredBy?: string;
        deviceId?: string;
        deviceModel?: string;
        countryId?: string;
        countryCode?: string;
        extension?: string;
        ipCountry?: string;
        location?: {
            lat?: number;
            lng?: number;
            address?: string;
            city?: string;
            state?: string;
            zipcode?: string;
        }
    }): Promise<{ token: string; user: IUser; isNewUser: boolean }> {
        if (!data.email && !data.mobile) {
            throw new Error('Email or mobile number is required');
        }
        const conds: any[] = [];
        if (data.email && data.email.trim()) conds.push({ email: data.email.toLowerCase().trim() });
        if (data.mobile && data.mobile.trim()) conds.push({ mobile: data.mobile.trim() });

        if (conds.length > 0) {
            const existingUser = await User.findOne({ $or: conds });
            if (existingUser) {
                throw new Error('User with this email or mobile already exists');
            }
        }

        if (data.deviceId) {
            await this.assertDeviceNotBanned(data.deviceId);
        }

        const hashedPassword = data.password ? await bcrypt.hash(data.password, 10) : undefined;
        const appType: 'filive' | 'fivo' = data.appType === 'fivo' ? 'fivo' : 'filive';

        let referrerObjId: mongoose.Types.ObjectId | undefined = undefined;
        if (data.referredBy && data.referredBy.trim() !== '') {
            const refStr = data.referredBy.trim();
            let referrerUser = null;
            if (mongoose.Types.ObjectId.isValid(refStr)) {
                referrerUser = await User.findById(refStr);
            }
            if (!referrerUser) {
                const searchNum = Number(refStr);
                const searchConds: any[] = [{ referralCode: refStr }, { referCode: refStr }];
                if (!isNaN(searchNum)) searchConds.push({ userId: searchNum });
                referrerUser = await User.findOne({ $or: searchConds });
            }
            if (referrerUser) {
                referrerObjId = referrerUser._id;
            }
        }

        const rawPhone = data.mobile ? data.mobile.trim() : '';
        const phoneDigits = rawPhone.replace(/\D/g, '');
        const hasDialPrefix = rawPhone.startsWith('+') || phoneDigits.length >= 11;
        const resolvedCountry = await resolveCountryFromSignals({
            countryId: data.countryId,
            countryCode: data.countryCode,
            extension: data.extension || (hasDialPrefix ? phoneDigits : undefined),
            ipCountry: data.ipCountry,
        });
        const countryIso =
            resolvedCountry?.country ||
            (data.countryCode && !/^\+?\d+$/.test(data.countryCode.trim())
                ? data.countryCode.trim().toUpperCase()
                : undefined) ||
            isoFromDialCode(data.extension || (hasDialPrefix ? phoneDigits : undefined)) ||
            undefined;

        const user = await User.create({
            name: data.name,
            email: data.email ? data.email.toLowerCase().trim() : undefined,
            mobile: data.mobile ? data.mobile.trim() : undefined,
            gender: data.gender,
            dob: data.dob ? new Date(data.dob) : undefined,
            password: hashedPassword,
            userRole: 'user',
            authProvider: data.email ? 'email' : 'phone',
            countryId: resolvedCountry?.countryId,
            country: countryIso,
            countryCode: countryIso,
            nationality: countryIso,
            registerIn: appType,
            loginIn: appType,
            appType: appType,
            deviceId: data.deviceId,
            deviceModel: data.deviceModel,
            location: data.location,
            referredBy: referrerObjId,
            lastLoginAt: new Date(),
        });
        await user.populate('countryId');

        const { referralCode } = await ensureUserReferralCode(user);
        const token = this.generateToken(user._id.toString(), user.userRole);

        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });

        const regUserObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(regUserObj);

        return {
            token,
            isNewUser: true,
            user: {
                ...regUserObj,
                referralCode,
                followersCount,
                followingCount
            } as any
        };
    }

    private async applyMissingCountry(
        user: IUser,
        signals?: {
            countryId?: string;
            countryCode?: string;
            extension?: string;
            phoneNumber?: string;
            ipCountry?: string;
            localeCountryCode?: string;
            deviceLocale?: string;
            timezoneName?: string;
            timezoneOffsetMinutes?: number;
        }
    ): Promise<boolean> {
        const hasId = Boolean(user.countryId);
        const hasCountry = Boolean(user.country && String(user.country).trim() !== '');
        const hasCode = Boolean(user.countryCode && String(user.countryCode).trim() !== '');
        const hasNat = Boolean(user.nationality && String(user.nationality).trim() !== '');
        if (hasId && hasCountry && hasCode && hasNat) return false;

        const rawPhone = signals?.phoneNumber ? String(signals.phoneNumber).trim() : '';
        const phoneDigits = rawPhone.replace(/\D/g, '');
        const hasDialPrefix = rawPhone.startsWith('+') || phoneDigits.length >= 11;

        const rawSignalCode = signals?.countryCode ? String(signals.countryCode).trim() : '';
        const isNumericSignalCode = /^\+?\d+$/.test(rawSignalCode);
        const cleanSignalCode = rawSignalCode && !isNumericSignalCode ? rawSignalCode.toUpperCase() : undefined;
        const dialExt = signals?.extension
            || (isNumericSignalCode ? rawSignalCode.replace(/\D/g, '') : undefined)
            || (hasDialPrefix ? phoneDigits : undefined);

        const existingRaw = [
            typeof user.country === 'string' ? user.country.trim() : '',
            user.countryCode ? String(user.countryCode).trim() : '',
            user.nationality ? String(user.nationality).trim() : '',
        ].find((v) => v && !/^\+?\d+$/.test(v));

        const resolved = await resolveCountryFromSignals({
            countryId: signals?.countryId || (user.countryId ? String((user.countryId as any)?._id || user.countryId) : undefined),
            countryCode: cleanSignalCode || existingRaw,
            extension: dialExt,
            ipCountry: signals?.ipCountry,
            localeCountryCode: signals?.localeCountryCode,
            deviceLocale: signals?.deviceLocale,
            timezoneName: signals?.timezoneName,
            timezoneOffsetMinutes: signals?.timezoneOffsetMinutes,
        });

        const fallbackCode = resolved?.country
            || cleanSignalCode
            || isoFromDialCode(dialExt)
            || existingRaw;

        let changed = false;
        if (!hasId && resolved?.countryId) {
            user.countryId = resolved.countryId;
            changed = true;
        }
        if (!hasCountry && fallbackCode) {
            user.country = fallbackCode;
            changed = true;
        }
        if (!hasCode && fallbackCode) {
            user.countryCode = fallbackCode;
            changed = true;
        }
        if (!hasNat && fallbackCode) {
            user.nationality = fallbackCode;
            changed = true;
        }
        return changed;
    }

    private async formatAuthCountryFields(userObj: any): Promise<void> {
        if (!userObj || typeof userObj !== 'object') return;
        const formatted = await resolveCountryObject(userObj);
        if (formatted) {
            userObj.country = formatted;
            userObj.countryId = formatted;
            userObj.countryCode = formatted.code || userObj.countryCode || null;
            userObj.country_flag = formatted.flag || null;
            userObj.nationality = formatted.name || userObj.nationality || formatted.code || null;
        }
    }

    private buildMobileCandidates(raw: string): string[] {
        const cleaned = (raw || '').toString().replace(/[\s\-\+]/g, '');
        if (!cleaned) return [];
        return Array.from(new Set([
            raw.trim(),
            cleaned,
            `+${cleaned}`,
            cleaned.slice(-10),
            `91${cleaned.slice(-10)}`,
            `+91${cleaned.slice(-10)}`,
        ].filter(Boolean)));
    }

    /**
     * Checks whether a mobile number is already registered and whether a login password is set.
     */
    async checkPhoneAvailability(extension: string, mobile: string): Promise<{
        exists: boolean;
        hasPassword: boolean;
        isBlocked: boolean;
        isDeleted: boolean;
        name: string;
    }> {
        const extDigits = (extension || '').toString().replace(/\D/g, '');
        const mobileDigits = (mobile || '').toString().replace(/\D/g, '');
        if (mobileDigits.length < 7 || mobileDigits.length > 15) {
            throw new Error('Mobile number must be 7 to 15 digits');
        }
        const candidates = Array.from(new Set([
            ...this.buildMobileCandidates(`${extDigits}${mobileDigits}`),
            mobileDigits,
            `+${extDigits}${mobileDigits}`,
            `${extDigits}${mobileDigits}`,
        ].filter(Boolean)));
        const user = await User.findOne({
            userRole: 'user',
            isPermanentlyDeleted: { $ne: true },
            mobile: { $in: candidates },
        }).select('name password isBlocked isDeleted');

        return {
            exists: Boolean(user),
            hasPassword: Boolean(user?.password && user.password.length > 0),
            isBlocked: Boolean(user?.isBlocked),
            isDeleted: Boolean(user?.isDeleted),
            name: user?.name || '',
        };
    }

    async userLogin(
        identifier: string,
        password: string,
        appType: 'filive' | 'fivo' = 'filive',
        deviceId?: string,
        deviceModel?: string,
        countrySignals?: { countryId?: string; countryCode?: string; extension?: string; ipCountry?: string }
    ): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        const cleanIdent = (identifier || '').trim();
        const mobileCandidates = this.buildMobileCandidates(cleanIdent);
        const user = await User.findOne({
            userRole: 'user',
            isPermanentlyDeleted: { $ne: true },
            $or: [
                { email: cleanIdent.toLowerCase() },
                ...(mobileCandidates.length > 0 ? [{ mobile: { $in: mobileCandidates } }] : [])
            ]
        }).populate('profileImage').populate('countryId');

        if (!user || !user.password) {
            throw new Error('Invalid phone/email or password');
        }

        const isPasswordValid = await bcrypt.compare(password, user.password);
        if (!isPasswordValid) {
            throw new Error('Invalid phone/email or password');
        }

        if (deviceId) {
            await this.assertDeviceNotBanned(deviceId);
            user.deviceId = deviceId;
        }
        if (deviceModel) {
            user.deviceModel = deviceModel;
        }

        await this.assertUserNotBlocked(user, deviceId);
        const deletionStatus = this.checkAndHandleDeletedAccount(user);

        if (!user.registerIn) {
            user.registerIn = appType;
        }
        user.loginIn = appType;
        user.appType = appType;
        await this.applyMissingCountry(user, { ...countrySignals, phoneNumber: user.mobile });
        user.lastLoginAt = new Date();
        await user.save();
        await user.populate('countryId');

        const token = this.generateToken(user._id.toString(), user.userRole);

        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(referralCode);

        const userObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(userObj);
        const hasPassword = Boolean(user.password && user.password.length > 0);
        delete userObj.password;
        if (typeof userObj.beans === 'number') userObj.beans = Math.round(userObj.beans);
        if (typeof userObj.coins === 'number') userObj.coins = Math.round(userObj.coins);

        return {
            token,
            isNewUser: false,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...userObj,
                hasPassword,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode,
                referCode: referralCode,
                deepLink,
                followersCount,
                followingCount
            } as any
        };
    }

    async userVerifyEmail(email: string, otp: string): Promise<{ token: string; user: IUser }> {
        const user = await User.findOne({
            email,
            otp,
            otpExpires: { $gt: new Date() }
        }).populate('profileImage').populate('countryId');

        if (!user) {
            throw new Error('Invalid or expired OTP');
        }

        await this.assertUserNotBlocked(user);

        user.otp = undefined;
        user.otpExpires = undefined;
        user.lastLoginAt = new Date();
        await user.save();

        const token = this.generateToken(user._id.toString(), user.userRole);

        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });

        const userObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(userObj);
        if (typeof userObj.beans === 'number') {
            userObj.beans = Math.round(userObj.beans);
        }
        if (typeof userObj.coins === 'number') {
            userObj.coins = Math.round(userObj.coins);
        }

        return {
            token,
            user: {
                ...userObj,
                followersCount,
                followingCount
            } as any
        };
    }

    async userSendOTP(
        mobile: string,
        countryId?: string,
        referredBy?: string,
        extras?: {
            countryCode?: string;
            extension?: string;
            ipCountry?: string;
            deviceId?: string;
            deviceModel?: string;
            appType?: 'filive' | 'fivo';
            channel?: OtpChannel;
        }
    ): Promise<{ otp: string; channel: string; fallbackUsed: boolean; message: string }> {
        if (extras?.deviceId) {
            await this.assertDeviceNotBanned(extras.deviceId);
        }

        const candidateNumbers = this.buildMobileCandidates(mobile);
        let user = await User.findOne({
            mobile: { $in: candidateNumbers.length > 0 ? candidateNumbers : [mobile] }
        });
        if (user) {
            await this.assertUserNotBlocked(user, extras?.deviceId);
        }

        const otp = this.generateOTP(4);
        const otpExpires = addMinutes(new Date(), CONSTANTS.OTP_EXPIRY_MINUTES);
        const rawSignalCode = extras?.countryCode ? String(extras.countryCode).trim() : '';
        const cleanSignalCode = rawSignalCode && !/^\+?\d+$/.test(rawSignalCode)
            ? rawSignalCode.toUpperCase()
            : undefined;
        const resolvedCountry = await resolveCountryFromSignals({
            countryId,
            countryCode: cleanSignalCode,
            extension: extras?.extension || (/^\+?\d+$/.test(rawSignalCode) ? rawSignalCode.replace(/\D/g, '') : undefined),
            ipCountry: extras?.ipCountry,
        });

        if (!user) {
            let referrerObjId: mongoose.Types.ObjectId | undefined = undefined;
            if (referredBy && referredBy.trim() !== '') {
                const refStr = referredBy.trim();
                let referrerUser = null;
                if (mongoose.Types.ObjectId.isValid(refStr)) {
                    referrerUser = await User.findById(refStr);
                }
                if (!referrerUser) {
                    const searchNum = Number(refStr);
                    const searchConds: any[] = [
                        { referralCode: refStr },
                        { referCode: refStr }
                    ];
                    if (!isNaN(searchNum)) {
                        searchConds.push({ userId: searchNum });
                    }
                    referrerUser = await User.findOne({ $or: searchConds });
                }
                if (referrerUser) {
                    referrerObjId = referrerUser._id;
                }
            }

            const fallbackCode = resolvedCountry?.country || cleanSignalCode || isoFromDialCode(extras?.extension) || undefined;
            const appType: 'filive' | 'fivo' = extras?.appType === 'fivo' ? 'fivo' : 'filive';
            // Register new user with this mobile
            user = await User.create({
                name: 'User',
                mobile,
                otp,
                otpExpires,
                userRole: 'user',
                authProvider: 'phone',
                deviceId: extras?.deviceId,
                deviceModel: extras?.deviceModel,
                countryId: resolvedCountry?.countryId,
                country: resolvedCountry?.country || fallbackCode,
                countryCode: fallbackCode,
                nationality: resolvedCountry?.country || fallbackCode,
                referredBy: referrerObjId,
                registerIn: appType,
                loginIn: appType,
                appType: appType,
            });

            await ensureUserReferralCode(user);
        } else {
            // Update existing user with new OTP
            user.otp = otp;
            user.otpExpires = otpExpires;
            if (extras?.deviceId) {
                user.deviceId = extras.deviceId;
            }
            if (extras?.deviceModel) {
                user.deviceModel = extras.deviceModel;
            }
            await this.applyMissingCountry(user, {
                countryId,
                countryCode: cleanSignalCode,
                extension: extras?.extension,
                phoneNumber: user.mobile || mobile,
                ipCountry: extras?.ipCountry,
            });
            if (!user.authProvider) {
                user.authProvider = 'phone';
            }
            if (extras?.appType) {
                user.loginIn = extras.appType;
                user.appType = extras.appType;
                if (!user.registerIn) {
                    user.registerIn = extras.appType;
                }
            }
            await user.save();
        }

        // Dispatch OTP via dual WhatsApp + SMS system with automatic fallback
        const deliveryResult = await OtpDeliveryService.deliverOtp({
            mobile,
            otp,
            extension: extras?.extension || '91',
            preferredChannel: extras?.channel || 'auto'
        });

        return {
            otp,
            channel: deliveryResult.channel,
            fallbackUsed: deliveryResult.fallbackUsed,
            message: deliveryResult.message
        };
    }

    async userVerifyOTP(
        mobile: string,
        otp: string,
        deviceId?: string,
        deviceModel?: string,
        appType: 'filive' | 'fivo' = 'filive',
        countrySignals?: { countryId?: string; countryCode?: string; extension?: string; ipCountry?: string }
    ): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (deviceId) {
            await this.assertDeviceNotBanned(deviceId);
        }

        const cleanMobile = mobile.replace(/[\s\-\+]/g, '');
        const candidateNumbers = Array.from(new Set([
            mobile,
            cleanMobile,
            `+${cleanMobile}`,
            cleanMobile.slice(-10),
            `91${cleanMobile.slice(-10)}`,
            `+91${cleanMobile.slice(-10)}`
        ]));

        const user = await User.findOne({
            mobile: { $in: candidateNumbers },
            otp,
            otpExpires: { $gt: new Date() }
        }).populate('profileImage').populate('countryId');

        if (!user) {
            throw new Error('Invalid or expired OTP');
        }

        await this.assertUserNotBlocked(user, deviceId);
        const deletionStatus = this.checkAndHandleDeletedAccount(user);

        // Clear OTP after successful verification
        const isNewUserVerification = !!user.referredBy;
        const isNewUser = (!user.lastLoginAt) || isNewUserVerification || (user.name === 'User' && !user.dob && !user.profileImage);
        const referrerId = user.referredBy ? user.referredBy.toString() : null;

        user.otp = undefined;
        user.otpExpires = undefined;
        user.referredBy = undefined; // Process only once
        user.lastLoginAt = new Date();
        if (deviceId) {
            user.deviceId = deviceId;
        }
        if (deviceModel) {
            user.deviceModel = deviceModel;
        }
        await this.applyMissingCountry(user, { ...countrySignals, phoneNumber: user.mobile || mobile });
        if (!user.registerIn) {
            user.registerIn = appType;
        }
        user.loginIn = appType;
        user.appType = appType;
        await user.save();
        await user.populate('countryId');

        if (isNewUserVerification && referrerId) {
            try {
                const { CoinService } = require('../app/CoinService');
                const coinService: any = Container.get(CoinService);
                await coinService.processReferralReward(referrerId, user._id.toString());
            } catch (err) {
                AppLogger.error(`Error rewarding referrer ${referrerId}: ${err}`);
            }
        }

        // Send in-app welcome message to user's official chat
        try {
            const { ChatService } = require('../app/ChatService');
            const chatService: any = Container.get(ChatService);
            const displayName = user.name || 'Friend';
            chatService.sendSystemMessage(
                user._id.toString(),
                `Welcome back, ${displayName}! 👋`,
                `Glad to see you back on FiLive! Join your favorite live rooms and connect with friends.`,
                { type: 'welcome_back' }
            ).catch((e: any) => AppLogger.warn(`[AuthenticationService] System welcome chat skipped: ${e?.message}`));
        } catch (e: any) {
            AppLogger.warn(`[AuthenticationService] Could not trigger system welcome: ${e?.message}`);
        }

        const token = this.generateToken(user._id.toString(), user.userRole);

        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(referralCode);

        const userObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(userObj);
        if (typeof userObj.beans === 'number') {
            userObj.beans = Math.round(userObj.beans);
        }
        if (typeof userObj.coins === 'number') {
            userObj.coins = Math.round(userObj.coins);
        }

        return {
            token,
            isNewUser,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...userObj,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode,
                referCode: referralCode,
                deepLink,
                followersCount,
                followingCount
            } as any
        };
    }

    /**
     * Completes login/signup for an already-verified phone number and issues a JWT session token.
     */
    private async completeVerifiedPhoneLogin(
        phoneNumber: string,
        deviceId?: string,
        deviceModel?: string,
        referralCode?: string,
        appType: 'filive' | 'fivo' = 'filive',
        countrySignals?: { countryId?: string; countryCode?: string; extension?: string; ipCountry?: string }
    ): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        const cleanMobile = phoneNumber.replace(/[\s\-\+]/g, '');
        const candidateNumbers = this.buildMobileCandidates(phoneNumber);

        let user = await User.findOne({
            mobile: { $in: candidateNumbers }
        }).populate('profileImage').populate('countryId');

        let isNewUser = false;

        if (!user) {
            isNewUser = true;
            user = new User({
                mobile: phoneNumber.startsWith('+') ? phoneNumber : `+${cleanMobile}`,
                name: 'User',
                authProvider: 'phone',
                isOnline: false,
                coins: 0,
                beans: 0,
                loginIn: appType,
                registerIn: appType,
                appType: appType,
                deviceId: deviceId || undefined,
                deviceModel: deviceModel || undefined,
            });

            if (referralCode) {
                const referrer = await User.findOne({
                    $or: [
                        { referralCode: referralCode.trim() },
                        { referralLink: { $regex: referralCode.trim(), $options: 'i' } }
                    ]
                });
                if (referrer) {
                    user.referredBy = referrer._id;
                }
            }

            await this.applyMissingCountry(user, { ...countrySignals, phoneNumber: user.mobile || phoneNumber });
            await user.save();
        }

        await this.assertUserNotBlocked(user, deviceId);
        const deletionStatus = this.checkAndHandleDeletedAccount(user);

        const referrerId = user.referredBy ? user.referredBy.toString() : null;
        user.referredBy = undefined;
        user.lastLoginAt = new Date();
        if (deviceId) user.deviceId = deviceId;
        if (deviceModel) user.deviceModel = deviceModel;
        if (!user.registerIn) user.registerIn = appType;
        user.loginIn = appType;
        user.appType = appType;
        await this.applyMissingCountry(user, { ...countrySignals, phoneNumber: user.mobile || phoneNumber });
        await user.save();
        await user.populate('countryId');

        if (isNewUser && referrerId) {
            try {
                const { CoinService } = require('../app/CoinService');
                const coinService: any = Container.get(CoinService);
                await coinService.processReferralReward(referrerId, user._id.toString());
            } catch (err) {
                AppLogger.error(`Error rewarding referrer ${referrerId}: ${err}`);
            }
        }

        const token = this.generateToken(user._id.toString(), user.userRole);
        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode: userRefCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(userRefCode);

        const userObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(userObj);
        const hasPassword = Boolean(user.password && user.password.length > 0);
        delete userObj.password;
        if (typeof userObj.beans === 'number') userObj.beans = Math.round(userObj.beans);
        if (typeof userObj.coins === 'number') userObj.coins = Math.round(userObj.coins);

        return {
            token,
            isNewUser,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...userObj,
                hasPassword,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode: userRefCode,
                referCode: userRefCode,
                deepLink,
                followersCount,
                followingCount
            } as any
        };
    }

    private async verifyMsg91AccessToken(accessToken: string): Promise<string> {
        const cleanToken = (accessToken || '').toString().trim();
        if (!cleanToken) {
            throw new Error('MSG91 access token is required');
        }

        const settings = await this.appSettingService.getSettings();
        const msg91AuthKey = (settings.msg91_auth_key || process.env.MSG91_AUTH_KEY || '').toString().trim();
        if (!msg91AuthKey) {
            throw new Error('MSG91_AUTH_KEY is not configured on the server');
        }

        let verifiedPhone = '';
        try {
            const response = await axios.post(
                'https://control.msg91.com/api/v5/widget/verifyAccessToken',
                {
                    authkey: msg91AuthKey,
                    'access-token': cleanToken,
                },
                {
                    headers: {
                        'Content-Type': 'application/json',
                        authkey: msg91AuthKey,
                    },
                    timeout: 10000,
                }
            );

            const resData = response.data || {};
            if (resData.type !== 'success' && resData.status !== 'success') {
                throw new Error(resData.message || 'MSG91 verification failed');
            }

            const rawMessage = resData.message;
            if (typeof rawMessage === 'string') {
                const digits = rawMessage.replace(/\D/g, '');
                if (digits.length >= 7 && digits.length <= 15) {
                    verifiedPhone = `+${digits}`;
                }
            } else if (rawMessage && typeof rawMessage === 'object') {
                const msgMobile = (rawMessage.mobile || rawMessage.identifier || rawMessage.phone || '').toString();
                const digits = msgMobile.replace(/\D/g, '');
                if (digits.length >= 7 && digits.length <= 15) {
                    verifiedPhone = `+${digits}`;
                }
            }
        } catch (err: any) {
            AppLogger.error(`[AuthenticationService] MSG91 Access Token verification failed: ${err?.response?.data?.message || err?.message}`);
            throw new Error(err?.response?.data?.message || err?.message || 'Invalid or expired MSG91 OTP token');
        }

        if (!verifiedPhone) {
            throw new Error('Verified phone number could not be resolved from MSG91 token');
        }

        return verifiedPhone;
    }

    /**
     * Verifies MSG91 SendOTP Widget access token, finds/creates user, and issues application JWT session token.
     */
    async userVerifyMsg91Token(payload: {
        accessToken: string;
        extension?: string;
        mobile?: string;
        countryId?: string;
        countryCode?: string;
        ipCountry?: string;
        deviceId?: string;
        deviceModel?: string;
        referralCode?: string;
        appType?: 'filive' | 'fivo';
    }): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (payload.deviceId) {
            await this.assertDeviceNotBanned(payload.deviceId);
        }

        let verifiedPhone = '';
        try {
            verifiedPhone = await this.verifyMsg91AccessToken(payload.accessToken);
        } catch (err: any) {
            if (payload.mobile && err?.message === 'Verified phone number could not be resolved from MSG91 token') {
                const extDigits = (payload.extension || '').toString().replace(/\D/g, '');
                const mobileDigits = payload.mobile.toString().replace(/\D/g, '');
                if (mobileDigits.length >= 7) {
                    verifiedPhone = `+${extDigits}${mobileDigits}`;
                } else {
                    throw err;
                }
            } else {
                throw err;
            }
        }

        return this.completeVerifiedPhoneLogin(
            verifiedPhone,
            payload.deviceId,
            payload.deviceModel,
            payload.referralCode,
            payload.appType || 'filive',
            {
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
            }
        );
    }

    /**
     * Verifies Firebase Phone Auth ID Token, finds/creates user, and issues application JWT session token.
     */
    async userVerifyFirebaseToken(
        idToken: string,
        deviceId?: string,
        deviceModel?: string,
        referralCode?: string,
        appType: 'filive' | 'fivo' = 'filive',
        countrySignals?: { countryId?: string; countryCode?: string; extension?: string; ipCountry?: string }
    ): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (!idToken || !idToken.trim()) {
            throw new Error('Firebase ID Token is required');
        }

        if (deviceId) {
            await this.assertDeviceNotBanned(deviceId);
        }

        let decodedToken: admin.auth.DecodedIdToken;
        try {
            decodedToken = await admin.auth().verifyIdToken(idToken.trim());
        } catch (err: any) {
            AppLogger.error(`[AuthenticationService] Firebase ID Token verification failed: ${err.message}`);
            throw new Error('Invalid or expired Firebase verification token');
        }

        const phoneNumber = decodedToken.phone_number;
        if (!phoneNumber) {
            throw new Error('Firebase token does not contain a verified phone number');
        }

        return this.completeVerifiedPhoneLogin(
            phoneNumber,
            deviceId,
            deviceModel,
            referralCode,
            appType,
            countrySignals
        );
    }

    private async findUserForPasswordReset(input: {
        email?: string;
        mobile?: string;
        extension?: string;
    }): Promise<IUser> {
        const cleanEmail = (input.email || '').trim().toLowerCase();
        const extDigits = (input.extension || '').toString().replace(/\D/g, '');
        const mobileDigits = (input.mobile || '').toString().replace(/\D/g, '');

        if (!cleanEmail && mobileDigits.length < 7) {
            throw new Error('Valid phone number or email is required');
        }

        let user: IUser | null = null;
        if (mobileDigits.length >= 7) {
            const candidates = Array.from(new Set([
                ...this.buildMobileCandidates(`${extDigits}${mobileDigits}`),
                mobileDigits,
                `+${extDigits}${mobileDigits}`,
                `${extDigits}${mobileDigits}`,
            ].filter(Boolean)));
            user = await User.findOne({
                userRole: 'user',
                isPermanentlyDeleted: { $ne: true },
                mobile: { $in: candidates },
            });
        } else {
            user = await User.findOne({
                userRole: 'user',
                isPermanentlyDeleted: { $ne: true },
                email: cleanEmail,
            });
        }

        if (!user) {
            throw new Error('No account found with this phone number or email');
        }

        await this.assertUserNotBlocked(user);
        return user;
    }

    private async assertPasswordResetVerification(
        user: IUser,
        data: { otp?: string; accessToken?: string }
    ): Promise<void> {
        const accessToken = (data.accessToken || '').toString().trim();
        if (accessToken) {
            const verifiedPhone = await this.verifyMsg91AccessToken(accessToken);
            const verifiedDigits = verifiedPhone.replace(/\D/g, '');
            const userCandidates = this.buildMobileCandidates(user.mobile || '')
                .map((c) => c.replace(/\D/g, ''))
                .filter(Boolean);
            const matches =
                userCandidates.includes(verifiedDigits) ||
                (verifiedDigits.length >= 10 &&
                    userCandidates.some((c) => c.endsWith(verifiedDigits.slice(-10))));
            if (!matches) {
                throw new Error('OTP phone number does not match this account');
            }
            return;
        }

        const cleanOtp = (data.otp || '').toString().trim();
        if (!cleanOtp || !user.otp || user.otp !== cleanOtp) {
            throw new Error('Invalid OTP');
        }
        if (!user.otpExpires || new Date() > new Date(user.otpExpires)) {
            throw new Error('OTP has expired. Please request a new one');
        }
    }

    async userForgotPassword(
        input: string | { email?: string; mobile?: string; extension?: string; channel?: OtpChannel }
    ): Promise<{ otp?: string; channel: string; fallbackUsed: boolean; message: string }> {
        const params = typeof input === 'string' ? { email: input } : (input || {});
        const user = await this.findUserForPasswordReset(params);

        const otp = Math.floor(100000 + Math.random() * 900000).toString();
        const otpExpires = addMinutes(new Date(), CONSTANTS.OTP_EXPIRY_MINUTES);

        user.otp = otp;
        user.otpExpires = otpExpires;
        await user.save();

        if (params.mobile && user.mobile) {
            const extDigits = (params.extension || '91').toString().replace(/\D/g, '') || '91';
            const deliveryResult = await OtpDeliveryService.deliverOtp({
                mobile: user.mobile,
                otp,
                extension: extDigits,
                preferredChannel: params.channel || 'auto',
            });
            return {
                channel: deliveryResult.channel,
                fallbackUsed: deliveryResult.fallbackUsed,
                message: deliveryResult.message || 'Password reset OTP sent successfully',
                otp: process.env.NODE_ENV !== 'production' ? otp : undefined,
            };
        }

        const targetEmail = (params.email || user.email || '').trim().toLowerCase();
        if (targetEmail) {
            try {
                await this.emailService.sendAuthOtpEmail({
                    to: targetEmail,
                    secret: otp,
                    purpose: 'RESET_PASSWORD',
                });
            } catch (error) {
                AppLogger.error(`Failed to send password reset email to ${targetEmail}: ${error}`);
            }
        }

        return {
            channel: 'email',
            fallbackUsed: false,
            message: 'Password reset OTP sent successfully',
            otp: process.env.NODE_ENV !== 'production' ? otp : undefined,
        };
    }

    async verifyResetPasswordOtp(data: {
        email?: string;
        mobile?: string;
        extension?: string;
        otp?: string;
        accessToken?: string;
    }): Promise<{ verified: boolean }> {
        const user = await this.findUserForPasswordReset(data);
        await this.assertPasswordResetVerification(user, data);
        return { verified: true };
    }

    async userResetPassword(data: {
        email?: string;
        mobile?: string;
        extension?: string;
        otp?: string;
        accessToken?: string;
        newPassword: string;
    }): Promise<{ hasPassword: boolean }> {
        const newPassword = (data.newPassword || '').toString();
        if (newPassword.length < 6) {
            throw new Error('Password must be at least 6 characters long');
        }

        const user = await this.findUserForPasswordReset(data);
        await this.assertPasswordResetVerification(user, data);

        const hashedPassword = await bcrypt.hash(newPassword, 10);
        user.password = hashedPassword;
        user.otp = undefined;
        user.otpExpires = undefined;

        await user.save();
        return { hasPassword: true };
    }

    async verifyToken(token: string): Promise<IUser> {
        try {
            const decoded = jwt.verify(token, config.auth.secret, { ignoreExpiration: true }) as { userId: string };

            const user = await User.findById(decoded.userId);

            if (!user) {
                throw new Error('User not found');
            }

            if (
                (user.userRole === 'user' || user.userRole === 'admin') &&
                user.currentAuthToken &&
                user.currentAuthToken !== token
            ) {
                throw new Error('SESSION_TERMINATED: Your account was logged in on another device.');
            }

            return await this.assertUserNotBlocked(user);
        } catch (error: any) {
            if (typeof error?.message === 'string' && (error.message.startsWith('ACCOUNT_BLOCKED:') || error.message.startsWith('SESSION_TERMINATED:'))) {
                throw error;
            }
            throw new Error('Invalid or expired token');
        }
    }

    async resendOtp(data: { email?: string; mobile?: string; extension?: string; channel?: OtpChannel }): Promise<{ otp: string; channel: string; fallbackUsed: boolean; message: string }> {
        if (!data.email && !data.mobile) {
            throw new Error('Email or mobile is required');
        }

        const query = data.email ? { email: data.email } : { mobile: data.mobile };
        const user = await User.findOne(query);

        if (!user) {
            throw new Error('User not found');
        }

        const otp = this.generateOTP(4);
        const otpExpires = addMinutes(new Date(), CONSTANTS.OTP_EXPIRY_MINUTES);

        user.otp = otp;
        user.otpExpires = otpExpires;
        await user.save();

        if (data.email) {
            try {
                await this.emailService.sendAuthOtpEmail({
                    to: data.email,
                    secret: otp,
                    purpose: 'EMAIL_VERIFICATION'
                });
            } catch (error) {
                AppLogger.error(`Failed to resend OTP email to ${data.email}: ${error}`);
            }
            return { otp, channel: 'email', fallbackUsed: false, message: 'OTP resent to email' };
        } else {
            const deliveryResult = await OtpDeliveryService.deliverOtp({
                mobile: data.mobile!,
                otp,
                extension: data.extension || '91',
                preferredChannel: data.channel || 'auto'
            });

            return {
                otp,
                channel: deliveryResult.channel,
                fallbackUsed: deliveryResult.fallbackUsed,
                message: deliveryResult.message
            };
        }
    }

    /**
     * Build Google Web OAuth 2.0 authorization URL (SHA-1 independent browser flow)
     */
    async buildGoogleOAuthUrl(params: {
        callbackUrl?: string;
        redirectUri?: string;
    }): Promise<string> {
        const settings = await this.appSettingService.getSettings();
        if (settings.google_login_enabled === false) {
            throw new Error('Google login is currently disabled by administrator');
        }

        const clientId = (
            settings.google_client_id ||
            config.google.clientId ||
            '44206032482-lg0n8nouesd1qhdq25i8bvigd12q9dai.apps.googleusercontent.com'
        )
            .toString()
            .trim();
        const clientSecret = (
            settings.google_client_secret ||
            process.env.GOOGLE_CLIENT_SECRET ||
            ''
        )
            .toString()
            .trim();

        if (!clientId || !clientSecret) {
            throw new Error(
                'Google Web OAuth is not configured. Please set Google Web Client ID and Client Secret in Admin Panel -> App Settings.'
            );
        }

        const defaultCallbackUrl =
            (process.env.GOOGLE_OAUTH_CALLBACK_URL || '').trim() ||
            'https://filive.in/api/v1/api/app/auth/google/callback';

        const requestedCallback = (params.callbackUrl || '').trim();
        const allowedCallbacks = new Set<string>([
            'https://filive.in/api/v1/api/app/auth/google/callback',
            'https://www.filive.in/api/v1/api/app/auth/google/callback',
            'https://filive.in/v1/api/app/auth/google/callback',
            'https://www.filive.in/v1/api/app/auth/google/callback',
            defaultCallbackUrl,
        ]);
        if (config.backend.url) {
            const base = config.backend.url.replace(/\/$/, '');
            allowedCallbacks.add(`${base}/v1/api/app/auth/google/callback`);
            allowedCallbacks.add(`${base}/api/v1/api/app/auth/google/callback`);
        }

        let callbackUrl = defaultCallbackUrl;
        if (requestedCallback) {
            if (
                allowedCallbacks.has(requestedCallback) ||
                /^https?:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2)(:\d+)?\/(api\/)?v1\/api\/app\/auth\/google\/callback$/i.test(
                    requestedCallback
                )
            ) {
                callbackUrl = requestedCallback;
            }
        }

        const requestedRedirect = (params.redirectUri || '').trim();
        const redirectUri =
            requestedRedirect === 'fivo://google-auth'
                ? 'fivo://google-auth'
                : 'filive://google-auth';

        const stateToken = jwt.sign(
            {
                type: 'google_oauth_state',
                callbackUrl,
                redirectUri,
                clientId,
                nonce: crypto.randomBytes(12).toString('hex'),
            },
            config.auth.secret,
            { expiresIn: '10m' }
        );

        const query = new URLSearchParams({
            client_id: clientId,
            redirect_uri: callbackUrl,
            response_type: 'code',
            scope: 'openid email profile',
            prompt: 'select_account',
            state: stateToken,
        });

        return `https://accounts.google.com/o/oauth2/v2/auth?${query.toString()}`;
    }

    /**
     * Handle Google Web OAuth callback: exchange code for tokens & build app deep-link redirect
     */
    async handleGoogleOAuthCallback(query: {
        code?: string;
        state?: string;
        error?: string;
        error_description?: string;
    }): Promise<{ redirectUrl: string }> {
        let redirectUri = 'filive://google-auth';
        let callbackUrl =
            (process.env.GOOGLE_OAUTH_CALLBACK_URL || '').trim() ||
            'https://filive.in/api/v1/api/app/auth/google/callback';
        let stateClientId = '';

        try {
            if (query.state) {
                const decodedState = jwt.verify(query.state, config.auth.secret) as any;
                if (decodedState?.type === 'google_oauth_state') {
                    if (
                        decodedState.redirectUri === 'filive://google-auth' ||
                        decodedState.redirectUri === 'fivo://google-auth'
                    ) {
                        redirectUri = decodedState.redirectUri;
                    }
                    if (typeof decodedState.callbackUrl === 'string' && decodedState.callbackUrl) {
                        callbackUrl = decodedState.callbackUrl;
                    }
                    if (typeof decodedState.clientId === 'string') {
                        stateClientId = decodedState.clientId;
                    }
                }
            }
        } catch (err: any) {
            AppLogger.warn(`Google OAuth callback state verification failed: ${err?.message}`);
            return {
                redirectUrl: `${redirectUri}?error=${encodeURIComponent('Google sign-in session expired. Please try again.')}`,
            };
        }

        if (query.error) {
            if (query.error === 'access_denied') {
                return { redirectUrl: `${redirectUri}?cancelled=1` };
            }
            const errMsg = query.error_description || query.error;
            return {
                redirectUrl: `${redirectUri}?error=${encodeURIComponent(errMsg)}`,
            };
        }

        if (!query.code) {
            return {
                redirectUrl: `${redirectUri}?error=${encodeURIComponent('Missing Google authorization code.')}`,
            };
        }

        const settings = await this.appSettingService.getSettings();
        const clientId = (
            stateClientId ||
            settings.google_client_id ||
            config.google.clientId ||
            '44206032482-lg0n8nouesd1qhdq25i8bvigd12q9dai.apps.googleusercontent.com'
        )
            .toString()
            .trim();
        const clientSecret = (
            settings.google_client_secret ||
            process.env.GOOGLE_CLIENT_SECRET ||
            ''
        )
            .toString()
            .trim();

        if (!clientId || !clientSecret) {
            return {
                redirectUrl: `${redirectUri}?error=${encodeURIComponent('Google Web OAuth is not configured on server.')}`,
            };
        }

        try {
            const tokenParams = new URLSearchParams({
                code: query.code,
                client_id: clientId,
                client_secret: clientSecret,
                redirect_uri: callbackUrl,
                grant_type: 'authorization_code',
            });

            const tokenRes = await axios.post(
                'https://oauth2.googleapis.com/token',
                tokenParams.toString(),
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    timeout: 10000,
                }
            );

            const idToken = (tokenRes.data?.id_token || '').toString().trim();
            const accessToken = (tokenRes.data?.access_token || '').toString().trim();

            if (!idToken && !accessToken) {
                return {
                    redirectUrl: `${redirectUri}?error=${encodeURIComponent('Google did not return an authentication token.')}`,
                };
            }

            let socialId = '';
            let email = '';
            let name = '';
            let photoUrl = '';

            if (idToken) {
                try {
                    const infoRes = await axios.get(
                        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
                        { timeout: 8000 }
                    );
                    socialId = (infoRes.data?.sub || infoRes.data?.user_id || '').toString();
                    email = (infoRes.data?.email || '').toString().toLowerCase().trim();
                    name = (infoRes.data?.name || infoRes.data?.given_name || '').toString();
                    photoUrl = (infoRes.data?.picture || '').toString();
                } catch (_) {}
            }

            if ((!socialId || !email) && accessToken) {
                const userinfoRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    timeout: 8000,
                });
                socialId = socialId || (userinfoRes.data?.sub || '').toString();
                email = email || (userinfoRes.data?.email || '').toString().toLowerCase().trim();
                name = name || (userinfoRes.data?.name || '').toString();
                photoUrl = photoUrl || (userinfoRes.data?.picture || '').toString();
            }

            const handoffToken = jwt.sign(
                {
                    type: 'google_oauth_handoff',
                    socialId,
                    email,
                    name,
                    photoUrl,
                    idToken,
                    accessToken,
                },
                config.auth.secret,
                { expiresIn: '3m' }
            );

            return {
                redirectUrl: `${redirectUri}?handoff=${encodeURIComponent(handoffToken)}`,
            };
        } catch (err: any) {
            const detail =
                err?.response?.data?.error_description ||
                err?.response?.data?.error ||
                err?.message ||
                'Google token exchange failed';
            AppLogger.warn(`Google OAuth token exchange failed: ${detail}`);
            return {
                redirectUrl: `${redirectUri}?error=${encodeURIComponent(String(detail))}`,
            };
        }
    }

    /**
     * Exchange short-lived Google OAuth handoff token for verified social user credentials
     */
    exchangeGoogleOAuthHandoff(handoffToken: string): {
        socialId: string;
        email: string;
        name: string;
        photoUrl: string;
        idToken: string;
        accessToken: string;
    } {
        if (!handoffToken || !handoffToken.trim()) {
            throw new Error('Missing handoff token');
        }
        const decoded = jwt.verify(handoffToken.trim(), config.auth.secret) as any;
        if (!decoded || decoded.type !== 'google_oauth_handoff') {
            throw new Error('Invalid or expired Google sign-in session');
        }
        return {
            socialId: String(decoded.socialId || ''),
            email: String(decoded.email || ''),
            name: String(decoded.name || ''),
            photoUrl: String(decoded.photoUrl || ''),
            idToken: String(decoded.idToken || ''),
            accessToken: String(decoded.accessToken || ''),
        };
    }

    /**
     * Google Login & Signup Verification
     */
    async googleAuth(payload: {
        idToken?: string;
        accessToken?: string;
        serverAuthCode?: string;
        email?: string;
        name?: string;
        googleId?: string;
        photoUrl?: string;
        countryId?: string;
        countryCode?: string;
        lat?: number;
        lng?: number;
        referredBy?: string;
        extension?: string;
        ipCountry?: string;
        clientIp?: string;
        deviceLocale?: string;
        localeCountryCode?: string;
        timezoneName?: string;
        timezoneOffsetMinutes?: number;
        deviceId?: string;
        deviceModel?: string;
        appType?: 'filive' | 'fivo';
    }): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (payload.deviceId) {
            await this.assertDeviceNotBanned(payload.deviceId);
        }

        const settings = await this.appSettingService.getSettings();
        if (settings.google_login_enabled === false) {
            throw new Error('Google login is currently disabled by administrator');
        }

        let resolvedGoogleId = payload.googleId;
        let resolvedEmail = payload.email?.toLowerCase().trim();
        let resolvedName = payload.name;
        let resolvedPhotoUrl = payload.photoUrl;

        let idTokenToVerify = payload.idToken?.trim() || '';
        let accessTokenToVerify = payload.accessToken?.trim() || '';

        const verifyWithIdToken = async (idToken: string): Promise<boolean> => {
            if (!idToken) return false;
            try {
                const response = await axios.get(
                    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`,
                    { timeout: 8000 }
                );
                const gData = response.data;
                if (gData && (gData.sub || gData.user_id)) {
                    resolvedGoogleId = gData.sub || gData.user_id;
                    resolvedEmail = gData.email ? gData.email.toLowerCase().trim() : resolvedEmail;
                    resolvedName = gData.name || gData.given_name || resolvedName;
                    resolvedPhotoUrl = gData.picture || resolvedPhotoUrl;
                    return true;
                }
            } catch (err: any) {
                AppLogger.warn(`Google tokeninfo verification failed: ${err?.response?.data?.error_description || err?.message}`);
            }
            return false;
        };

        const verifyWithAccessToken = async (accessToken: string): Promise<boolean> => {
            if (!accessToken) return false;
            try {
                const userinfoRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    timeout: 8000,
                });
                const uData = userinfoRes.data;
                if (uData && uData.sub) {
                    resolvedGoogleId = uData.sub;
                    resolvedEmail = uData.email ? uData.email.toLowerCase().trim() : resolvedEmail;
                    resolvedName = uData.name || resolvedName;
                    resolvedPhotoUrl = uData.picture || resolvedPhotoUrl;
                    return true;
                }
            } catch (e: any) {
                AppLogger.warn(`Google userinfo verification failed: ${e?.message}`);
            }
            return false;
        };

        let verified = false;

        // 1. Exchange native SDK serverAuthCode with Client ID + Client Secret when provided
        if (payload.serverAuthCode && payload.serverAuthCode.trim() !== '') {
            const clientId = (
                settings.google_client_id ||
                config.google.clientId ||
                '44206032482-lg0n8nouesd1qhdq25i8bvigd12q9dai.apps.googleusercontent.com'
            ).toString().trim();
            const clientSecret = (
                settings.google_client_secret ||
                process.env.GOOGLE_CLIENT_SECRET ||
                ''
            ).toString().trim();

            if (clientId && clientSecret) {
                try {
                    const tokenParams = new URLSearchParams({
                        code: payload.serverAuthCode.trim(),
                        client_id: clientId,
                        client_secret: clientSecret,
                        redirect_uri: '',
                        grant_type: 'authorization_code',
                    });
                    const tokenRes = await axios.post(
                        'https://oauth2.googleapis.com/token',
                        tokenParams.toString(),
                        {
                            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                            timeout: 10000,
                        }
                    );
                    const exchangedId = (tokenRes.data?.id_token || '').toString().trim();
                    const exchangedAccess = (tokenRes.data?.access_token || '').toString().trim();
                    if (exchangedId) idTokenToVerify = exchangedId;
                    if (exchangedAccess) accessTokenToVerify = exchangedAccess;
                    verified = await verifyWithIdToken(idTokenToVerify);
                    if (!verified && exchangedAccess) {
                        verified = await verifyWithAccessToken(exchangedAccess);
                    }
                } catch (err: any) {
                    AppLogger.warn(`Google serverAuthCode exchange failed: ${err?.response?.data?.error_description || err?.message}`);
                }
            }
        }

        // 2. Fallback to ID token / Access token verification if serverAuthCode was absent or already consumed
        if (!verified) {
            verified = await verifyWithIdToken(idTokenToVerify);
        }

        if (!verified) {
            await verifyWithAccessToken(accessTokenToVerify);
        }

        if (!resolvedGoogleId && !resolvedEmail) {
            throw new Error('Unable to authenticate with Google. Invalid or expired token.');
        }

        // Look for existing user by Google ID or by Email
        const searchConditions: any[] = [];
        if (resolvedGoogleId) {
            searchConditions.push({ googleId: resolvedGoogleId });
        }
        if (resolvedEmail) {
            searchConditions.push({ email: resolvedEmail });
        }

        let user = await User.findOne({ $or: searchConditions })
            .populate('profileImage')
            .populate('countryId');

        let isNewUser = false;

        let deletionStatus: any = { isPendingDeletion: false };
        if (user) {
            await this.assertUserNotBlocked(user, payload.deviceId);
            deletionStatus = this.checkAndHandleDeletedAccount(user);

            // Update user details if needed
            let hasChanges = false;
            if (payload.deviceId && (!user.deviceId || user.deviceId !== payload.deviceId)) {
                user.deviceId = payload.deviceId;
                if (payload.deviceModel) user.deviceModel = payload.deviceModel;
                hasChanges = true;
            }
            if (resolvedGoogleId && !user.googleId) {
                user.googleId = resolvedGoogleId;
                hasChanges = true;
            }
            if (!user.authProvider) {
                user.authProvider = 'google';
                hasChanges = true;
            }
            if ((!user.name || user.name === 'User') && resolvedName) {
                user.name = resolvedName;
                hasChanges = true;
            }

            if (!user.countryId || !(user.country && String(user.country).trim())) {
                const resolvedCountry = await resolveCountryFromSignals({
                    countryId: payload.countryId,
                    countryCode: payload.countryCode,
                    extension: payload.extension,
                    ipCountry: payload.ipCountry,
                    localeCountryCode: payload.localeCountryCode,
                    deviceLocale: payload.deviceLocale,
                    timezoneName: payload.timezoneName,
                    timezoneOffsetMinutes: payload.timezoneOffsetMinutes,
                    lat: payload.lat,
                    lng: payload.lng,
                });
                if (resolvedCountry?.countryId) {
                    user.countryId = resolvedCountry.countryId;
                    user.country = resolvedCountry.country;
                    user.countryCode = resolvedCountry.country;
                    user.nationality = resolvedCountry.country;
                    hasChanges = true;
                }
            }

            if (payload.clientIp) {
                user.lastLoginIp = payload.clientIp;
                if (!user.signupIp) user.signupIp = payload.clientIp;
            }
            if (user.videoVerificationStatus === 'approved' && !user.isVerified) {
                user.isVerified = true;
                hasChanges = true;
            } else if (user.videoVerificationStatus !== 'approved' && user.isVerified) {
                user.isVerified = false;
                hasChanges = true;
            }

            if (payload.appType) {
                user.loginIn = payload.appType;
                user.appType = payload.appType;
                if (!user.registerIn) {
                    user.registerIn = payload.appType;
                }
                hasChanges = true;
            }
            user.lastLoginAt = new Date();
            await user.save();
            await user.populate('countryId');
        } else {
            // New user registration via Google
            isNewUser = true;

            const resolvedCountry = await resolveCountryFromSignals({
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
                localeCountryCode: payload.localeCountryCode,
                deviceLocale: payload.deviceLocale,
                timezoneName: payload.timezoneName,
                timezoneOffsetMinutes: payload.timezoneOffsetMinutes,
                lat: payload.lat,
                lng: payload.lng,
            });

            let referrerObjId: mongoose.Types.ObjectId | undefined = undefined;
            if (payload.referredBy && payload.referredBy.trim() !== '') {
                const refStr = payload.referredBy.trim();
                let referrerUser = null;
                if (mongoose.Types.ObjectId.isValid(refStr)) {
                    referrerUser = await User.findById(refStr);
                }
                if (!referrerUser) {
                    const searchNum = Number(refStr);
                    const searchConds: any[] = [
                        { referralCode: refStr },
                        { referCode: refStr }
                    ];
                    if (!isNaN(searchNum)) {
                        searchConds.push({ userId: searchNum });
                    }
                    referrerUser = await User.findOne({ $or: searchConds });
                }
                if (referrerUser) {
                    referrerObjId = referrerUser._id;
                }
            }

            const appType: 'filive' | 'fivo' = payload.appType === 'fivo' ? 'fivo' : 'filive';
            user = await User.create({
                name: resolvedName || 'Google User',
                email: resolvedEmail || undefined,
                googleId: resolvedGoogleId,
                authProvider: 'google',
                userRole: 'user',
                deviceId: payload.deviceId,
                deviceModel: payload.deviceModel,
                isVerified: false,
                countryId: resolvedCountry?.countryId,
                country: resolvedCountry?.country,
                countryCode: resolvedCountry?.country,
                nationality: resolvedCountry?.country,
                signupIp: payload.clientIp,
                lastLoginIp: payload.clientIp,
                lastLoginAt: new Date(),
                registerIn: appType,
                loginIn: appType,
                appType: appType,
                socialProfile: {
                    provider: 'google',
                    id: resolvedGoogleId,
                    photoUrl: resolvedPhotoUrl,
                }
            });

            await user.populate('countryId');
            await ensureUserReferralCode(user);

            // Process referral reward
            if (referrerObjId) {
                try {
                    const { CoinService } = require('../app/CoinService');
                    const coinService: any = Container.get(CoinService);
                    await coinService.processReferralReward(referrerObjId.toString(), user._id.toString());
                } catch (err) {
                    AppLogger.error(`Error rewarding referrer ${referrerObjId}: ${err}`);
                }
            }
        }

        const token = this.generateToken(user._id.toString(), user.userRole);
        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(referralCode);

        const rawUserObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(rawUserObj);
        const hasPassword = Boolean(rawUserObj.password);
        delete rawUserObj.password;

        return {
            token,
            isNewUser,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...rawUserObj,
                hasPassword,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode,
                referCode: referralCode,
                deepLink,
                followersCount,
                followingCount,
            } as any,
        };
    }

    /**
     * Facebook Login & Signup Verification
     */
    async facebookAuth(payload: {
        accessToken: string;
        email?: string;
        name?: string;
        facebookId?: string;
        photoUrl?: string;
        countryId?: string;
        countryCode?: string;
        lat?: number;
        lng?: number;
        referredBy?: string;
        extension?: string;
        ipCountry?: string;
        clientIp?: string;
        deviceLocale?: string;
        localeCountryCode?: string;
        timezoneName?: string;
        timezoneOffsetMinutes?: number;
        deviceId?: string;
        deviceModel?: string;
        appType?: 'filive' | 'fivo';
    }): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (payload.deviceId) {
            await this.assertDeviceNotBanned(payload.deviceId);
        }

        const settings = await this.appSettingService.getSettings();
        if (settings.facebook_login_enabled === false) {
            throw new Error('Facebook login is currently disabled by administrator');
        }

        let resolvedFacebookId = payload.facebookId;
        let resolvedEmail = payload.email?.toLowerCase().trim();
        let resolvedName = payload.name;
        let resolvedPhotoUrl = payload.photoUrl;

        // Verify Facebook Access Token via Graph API
        if (payload.accessToken && payload.accessToken.trim() !== '') {
            try {
                const fbUrl = `https://graph.facebook.com/me?fields=id,name,email,picture.type(large)&access_token=${encodeURIComponent(payload.accessToken)}`;
                const response = await axios.get(fbUrl, { timeout: 8000 });
                const fbData = response.data;
                if (fbData && fbData.id) {
                    resolvedFacebookId = fbData.id;
                    resolvedName = fbData.name || resolvedName;
                    resolvedEmail = fbData.email ? fbData.email.toLowerCase().trim() : resolvedEmail;
                    resolvedPhotoUrl = fbData.picture?.data?.url || resolvedPhotoUrl;
                }
            } catch (err: any) {
                AppLogger.warn(`Facebook graph API verification failed: ${err?.response?.data?.error?.message || err?.message}`);
                if (!resolvedFacebookId) {
                    throw new Error('Invalid or expired Facebook access token.');
                }
            }
        }

        if (!resolvedFacebookId && !resolvedEmail) {
            throw new Error('Unable to authenticate with Facebook. Invalid token or credentials.');
        }

        // Look for existing user by Facebook ID or by Email
        const searchConditions: any[] = [];
        if (resolvedFacebookId) {
            searchConditions.push({ facebookId: resolvedFacebookId });
        }
        if (resolvedEmail) {
            searchConditions.push({ email: resolvedEmail });
        }

        let user = await User.findOne({ $or: searchConditions })
            .populate('profileImage')
            .populate('countryId');

        let isNewUser = false;

        let deletionStatus: any = { isPendingDeletion: false };
        if (user) {
            await this.assertUserNotBlocked(user, payload.deviceId);
            deletionStatus = this.checkAndHandleDeletedAccount(user);

            // Update user details if needed
            let hasChanges = false;
            if (payload.deviceId && (!user.deviceId || user.deviceId !== payload.deviceId)) {
                user.deviceId = payload.deviceId;
                if (payload.deviceModel) user.deviceModel = payload.deviceModel;
                hasChanges = true;
            }
            if (resolvedFacebookId && !user.facebookId) {
                user.facebookId = resolvedFacebookId;
                hasChanges = true;
            }
            if (!user.authProvider) {
                user.authProvider = 'facebook';
                hasChanges = true;
            }
            if ((!user.name || user.name === 'User') && resolvedName) {
                user.name = resolvedName;
                hasChanges = true;
            }
            if (user.videoVerificationStatus === 'approved' && !user.isVerified) {
                user.isVerified = true;
                hasChanges = true;
            } else if (user.videoVerificationStatus !== 'approved' && user.isVerified) {
                user.isVerified = false;
                hasChanges = true;
            }

            await this.applyMissingCountry(user, {
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
            });
            if (payload.clientIp) {
                user.lastLoginIp = payload.clientIp;
                if (!user.signupIp) user.signupIp = payload.clientIp;
            }
            user.lastLoginAt = new Date();
            await user.save();
            await user.populate('countryId');
        } else {
            // New user registration via Facebook
            isNewUser = true;

            const resolvedCountry = await resolveCountryFromSignals({
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
                localeCountryCode: payload.localeCountryCode,
                deviceLocale: payload.deviceLocale,
                timezoneName: payload.timezoneName,
                timezoneOffsetMinutes: payload.timezoneOffsetMinutes,
                lat: payload.lat,
                lng: payload.lng,
            });

            let referrerObjId: mongoose.Types.ObjectId | undefined = undefined;
            if (payload.referredBy && payload.referredBy.trim() !== '') {
                const refStr = payload.referredBy.trim();
                let referrerUser = null;
                if (mongoose.Types.ObjectId.isValid(refStr)) {
                    referrerUser = await User.findById(refStr);
                }
                if (!referrerUser) {
                    const searchNum = Number(refStr);
                    const searchConds: any[] = [
                        { referralCode: refStr },
                        { referCode: refStr }
                    ];
                    if (!isNaN(searchNum)) {
                        searchConds.push({ userId: searchNum });
                    }
                    referrerUser = await User.findOne({ $or: searchConds });
                }
                if (referrerUser) {
                    referrerObjId = referrerUser._id;
                }
            }

            const appType: 'filive' | 'fivo' = payload.appType === 'fivo' ? 'fivo' : 'filive';
            user = await User.create({
                name: resolvedName || 'Facebook User',
                email: resolvedEmail || undefined,
                facebookId: resolvedFacebookId,
                authProvider: 'facebook',
                userRole: 'user',
                deviceId: payload.deviceId,
                deviceModel: payload.deviceModel,
                isVerified: false,
                countryId: resolvedCountry?.countryId,
                country: resolvedCountry?.country,
                countryCode: resolvedCountry?.country,
                nationality: resolvedCountry?.country,
                signupIp: payload.clientIp,
                lastLoginIp: payload.clientIp,
                lastLoginAt: new Date(),
                registerIn: appType,
                loginIn: appType,
                appType: appType,
                socialProfile: {
                    provider: 'facebook',
                    id: resolvedFacebookId,
                    photoUrl: resolvedPhotoUrl,
                }
            });

            await user.populate('countryId');
            await ensureUserReferralCode(user);

            // Process referral reward
            if (referrerObjId) {
                try {
                    const { CoinService } = require('../app/CoinService');
                    const coinService: any = Container.get(CoinService);
                    await coinService.processReferralReward(referrerObjId.toString(), user._id.toString());
                } catch (err) {
                    AppLogger.error(`Error rewarding referrer ${referrerObjId}: ${err}`);
                }
            }
        }

        const token = this.generateToken(user._id.toString(), user.userRole);
        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(referralCode);

        const rawUserObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(rawUserObj);
        const hasPassword = Boolean(rawUserObj.password);
        delete rawUserObj.password;

        return {
            token,
            isNewUser,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...rawUserObj,
                hasPassword,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode,
                referCode: referralCode,
                deepLink,
                followersCount,
                followingCount,
            } as any,
        };
    }

    /**
     * Apple Login & Signup Verification
     */
    async appleAuth(payload: {
        identityToken?: string;
        authorizationCode?: string;
        email?: string;
        name?: string;
        appleId?: string;
        photoUrl?: string;
        countryId?: string;
        countryCode?: string;
        lat?: number;
        lng?: number;
        referredBy?: string;
        extension?: string;
        ipCountry?: string;
        clientIp?: string;
        deviceLocale?: string;
        localeCountryCode?: string;
        timezoneName?: string;
        timezoneOffsetMinutes?: number;
        deviceId?: string;
        deviceModel?: string;
        appType?: 'filive' | 'fivo';
    }): Promise<{ token: string; user: IUser; isNewUser: boolean; isPendingDeletion?: boolean; deletionDetails?: any }> {
        if (payload.deviceId) {
            await this.assertDeviceNotBanned(payload.deviceId);
        }

        let resolvedAppleId = payload.appleId;
        let resolvedEmail = payload.email?.toLowerCase().trim();
        let resolvedName = payload.name;
        let resolvedPhotoUrl = payload.photoUrl;

        // If identityToken (JWT) is provided, decode payload to extract Apple sub / email
        if (payload.identityToken && payload.identityToken.trim() !== '') {
            try {
                const parts = payload.identityToken.split('.');
                if (parts.length === 3) {
                    const decodedPayload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
                    if (decodedPayload.sub) {
                        resolvedAppleId = decodedPayload.sub;
                    }
                    if (decodedPayload.email && !resolvedEmail) {
                        resolvedEmail = decodedPayload.email.toLowerCase().trim();
                    }
                }
            } catch (err: any) {
                AppLogger.warn(`Apple identityToken decode error: ${err?.message}`);
            }
        }

        if (!resolvedAppleId && !resolvedEmail) {
            throw new Error('Unable to authenticate with Apple. Invalid or missing Apple user identity.');
        }

        const searchConditions: any[] = [];
        if (resolvedAppleId) {
            searchConditions.push({ appleId: resolvedAppleId });
        }
        if (resolvedEmail) {
            searchConditions.push({ email: resolvedEmail });
        }

        let user = await User.findOne({ $or: searchConditions })
            .populate('profileImage')
            .populate('countryId');

        let isNewUser = false;

        let deletionStatus: any = { isPendingDeletion: false };
        if (user) {
            await this.assertUserNotBlocked(user, payload.deviceId);
            deletionStatus = this.checkAndHandleDeletedAccount(user);

            if (payload.deviceId && (!user.deviceId || user.deviceId !== payload.deviceId)) {
                user.deviceId = payload.deviceId;
                if (payload.deviceModel) user.deviceModel = payload.deviceModel;
            }
            if (resolvedAppleId && !user.appleId) {
                user.appleId = resolvedAppleId;
            }
            if (resolvedName && (!user.name || user.name === 'User' || user.name === 'Apple User')) {
                user.name = resolvedName;
            }
            if (!user.authProvider) {
                user.authProvider = 'apple';
            }
            await this.applyMissingCountry(user, {
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
            });
            if (payload.clientIp) {
                user.lastLoginIp = payload.clientIp;
                if (!user.signupIp) user.signupIp = payload.clientIp;
            }
            user.lastLoginAt = new Date();
            await user.save();
            await user.populate('countryId');
        } else {
            isNewUser = true;

            const resolvedCountry = await resolveCountryFromSignals({
                countryId: payload.countryId,
                countryCode: payload.countryCode,
                extension: payload.extension,
                ipCountry: payload.ipCountry,
                localeCountryCode: payload.localeCountryCode,
                deviceLocale: payload.deviceLocale,
                timezoneName: payload.timezoneName,
                timezoneOffsetMinutes: payload.timezoneOffsetMinutes,
                lat: payload.lat,
                lng: payload.lng,
            });

            let referrerObjId: mongoose.Types.ObjectId | undefined = undefined;
            if (payload.referredBy && payload.referredBy.trim() !== '') {
                const refStr = payload.referredBy.trim();
                let referrerUser = null;
                if (mongoose.Types.ObjectId.isValid(refStr)) {
                    referrerUser = await User.findById(refStr);
                }
                if (!referrerUser) {
                    const searchNum = Number(refStr);
                    const searchConds: any[] = [
                        { referralCode: refStr },
                        { referCode: refStr }
                    ];
                    if (!isNaN(searchNum)) {
                        searchConds.push({ userId: searchNum });
                    }
                    referrerUser = await User.findOne({ $or: searchConds });
                }
                if (referrerUser) {
                    referrerObjId = referrerUser._id;
                }
            }

            const appType: 'filive' | 'fivo' = payload.appType === 'fivo' ? 'fivo' : 'filive';
            user = await User.create({
                name: resolvedName || (resolvedEmail ? resolvedEmail.split('@')[0] : 'Apple User'),
                email: resolvedEmail || undefined,
                appleId: resolvedAppleId,
                authProvider: 'apple',
                userRole: 'user',
                deviceId: payload.deviceId,
                deviceModel: payload.deviceModel,
                isVerified: false,
                countryId: resolvedCountry?.countryId,
                country: resolvedCountry?.country,
                countryCode: resolvedCountry?.country,
                nationality: resolvedCountry?.country,
                signupIp: payload.clientIp,
                lastLoginIp: payload.clientIp,
                lastLoginAt: new Date(),
                referredBy: referrerObjId,
                registerIn: appType,
                loginIn: appType,
                appType: appType,
                socialProfile: {
                    provider: 'apple',
                    id: resolvedAppleId,
                    photoUrl: resolvedPhotoUrl,
                }
            });
            await user.populate('countryId');

            if (referrerObjId) {
                try {
                    const { CoinService } = require('../app/CoinService');
                    const coinService: any = Container.get(CoinService);
                    await coinService.processReferralReward(referrerObjId.toString(), user._id.toString());
                } catch (err) {
                    AppLogger.error(`Error rewarding referrer ${referrerObjId}: ${err}`);
                }
            }
        }

        const token = this.generateToken(user._id.toString(), user.userRole);
        const followersCount = await Follow.countDocuments({ followingId: user._id, status: 'accepted' });
        const followingCount = await Follow.countDocuments({ followerId: user._id, status: 'accepted' });
        const { referralCode } = await ensureUserReferralCode(user);
        const deepLink = await getReferralDeepLink(referralCode);

        const rawUserObj: any = normalizeCoinSellerFlags(user.toObject());
        await this.formatAuthCountryFields(rawUserObj);
        const hasPassword = Boolean(rawUserObj.password);
        delete rawUserObj.password;

        return {
            token,
            isNewUser,
            isPendingDeletion: deletionStatus.isPendingDeletion,
            deletionDetails: deletionStatus,
            user: {
                ...rawUserObj,
                hasPassword,
                isDeleted: user.isDeleted,
                deletionReason: user.deletionReason,
                deletionDetails: deletionStatus,
                referralCode,
                referCode: referralCode,
                deepLink,
                followersCount,
                followingCount,
            } as any,
        };
    }

    /**
     * Get Client Safe Social Authentication Settings for Mobile App
     */
    async getSocialAuthSettings() {
        const settings = await this.appSettingService.getSettings();
        return {
            google: {
                enabled: settings.google_login_enabled !== false,
                clientId: settings.google_client_id || '',
                androidClientId: settings.google_android_client_id || '',
                iosClientId: settings.google_ios_client_id || '',
            },
            facebook: {
                enabled: settings.facebook_login_enabled !== false,
                appId: settings.facebook_app_id || '',
                clientToken: settings.facebook_client_token || '',
            },
            apple: {
                enabled: true,
            },
            phone: {
                enabled: settings.phone_login_enabled !== false,
            },
            msg91: {
                widgetId: settings.msg91_widget_id || '',
                tokenAuth: settings.msg91_auth_token || '',
                otpLength: Number(settings.msg91_otp_length || 6),
            },
            email: {
                enabled: settings.email_login_enabled !== false,
            },
        };
    }

    async getAdminTwoFactorStatus(userId: string) {
        const user = await User.findById(userId).select('twoFactorEnabled twoFactorEnabledAt email');
        if (!user || user.userRole === 'user') {
            throw new Error('Admin account not found');
        }
        return {
            enabled: Boolean(user.twoFactorEnabled),
            enabledAt: user.twoFactorEnabledAt || null,
            email: user.email,
        };
    }

    async setupAdminTwoFactor(userId: string, reqMeta?: { ip?: string; userAgent?: string }) {
        const user = await User.findById(userId);
        if (!user || user.userRole !== 'admin') {
            throw new Error('Admin account not found');
        }

        const secret = generateTotpSecret();
        user.twoFactorTempSecretEncrypted = encryptTotpSecret(secret);
        await user.save();

        await this.recordAdminAudit({
            action: 'admin_2fa_setup',
            actorId: user._id.toString(),
            actorEmail: user.email,
            status: 'success',
            ip: reqMeta?.ip,
            userAgent: reqMeta?.userAgent,
        });

        return {
            manualEntryKey: secret,
            otpauthUri: buildOtpAuthUri({
                secret,
                email: user.email,
                issuer: 'FiLive Admin',
            }),
            issuer: 'FiLive Admin',
        };
    }

    async enableAdminTwoFactor(
        userId: string,
        totpCode: string,
        reqMeta?: { ip?: string; userAgent?: string }
    ) {
        const user = await User.findById(userId).select('+twoFactorTempSecretEncrypted');
        if (!user || user.userRole !== 'admin') {
            throw new Error('Admin account not found');
        }
        if (!user.twoFactorTempSecretEncrypted) {
            throw new Error('2FA setup has not been initiated. Call setup first.');
        }

        const plainSecret = decryptTotpSecret(user.twoFactorTempSecretEncrypted);
        if (!verifyTotpCode(plainSecret, totpCode, 1)) {
            await this.recordAdminAudit({
                action: 'admin_2fa_enable',
                actorId: user._id.toString(),
                actorEmail: user.email,
                status: 'failure',
                ip: reqMeta?.ip,
                userAgent: reqMeta?.userAgent,
                details: { reason: 'invalid_totp' },
            });
            throw new Error('Invalid Google Authenticator 6-digit code');
        }

        user.twoFactorSecretEncrypted = user.twoFactorTempSecretEncrypted;
        user.twoFactorTempSecretEncrypted = undefined;
        user.twoFactorEnabled = true;
        user.twoFactorEnabledAt = new Date();
        await user.save();

        await this.recordAdminAudit({
            action: 'admin_2fa_enable',
            actorId: user._id.toString(),
            actorEmail: user.email,
            status: 'success',
            ip: reqMeta?.ip,
            userAgent: reqMeta?.userAgent,
        });

        return {
            enabled: true,
            enabledAt: user.twoFactorEnabledAt,
        };
    }

    async disableAdminTwoFactor(
        userId: string,
        password: string,
        totpCode: string,
        reqMeta?: { ip?: string; userAgent?: string }
    ) {
        const user = await User.findById(userId).select('+twoFactorSecretEncrypted');
        if (!user || user.userRole !== 'admin' || !user.password) {
            throw new Error('Admin account not found');
        }
        if (!user.twoFactorEnabled || !user.twoFactorSecretEncrypted) {
            throw new Error('2FA is not currently enabled');
        }

        const validPass = await bcrypt.compare(password || '', user.password);
        if (!validPass) {
            throw new Error('Current password is incorrect');
        }

        const plainSecret = decryptTotpSecret(user.twoFactorSecretEncrypted);
        if (!verifyTotpCode(plainSecret, totpCode, 1)) {
            throw new Error('Invalid Google Authenticator 6-digit code');
        }

        user.twoFactorEnabled = false;
        user.twoFactorSecretEncrypted = undefined;
        user.twoFactorTempSecretEncrypted = undefined;
        user.twoFactorEnabledAt = undefined;
        await user.save();

        await this.recordAdminAudit({
            action: 'admin_2fa_disable',
            actorId: user._id.toString(),
            actorEmail: user.email,
            status: 'success',
            ip: reqMeta?.ip,
            userAgent: reqMeta?.userAgent,
        });

        return { enabled: false };
    }

    async logout(userId: string, fcmToken?: string): Promise<void> {
        const user = await User.findById(userId);
        if (!user) return;

        user.isOnline = false;
        user.lastActiveAt = new Date();
        user.currentAuthToken = undefined;
        if (fcmToken && user.fcmTokens) {
            user.fcmTokens = user.fcmTokens.filter(t => t.token !== fcmToken);
        }
        await user.save();
    }
}


