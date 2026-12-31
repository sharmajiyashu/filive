import mongoose, { Schema, Document } from 'mongoose';

export interface IUser extends Document {
  userId?: number;
  beans?: number;
  name?: string;
  firstName?: string;
  lastName?: string;
  email: string;
  password?: string;
  mobile?: string;
  phoneExt?: string;
  whatsapp?: string;
  whatsappCountryCode?: string;
  userRole: 'user' | 'admin';
  bio?: string;
  otp?: string;
  otpExpires?: Date;
  adminRoleId?: mongoose.Types.ObjectId;
  profileImage?: mongoose.Types.ObjectId;
  isBlocked: boolean;
  isActive?: boolean;
  status?: string;
  location?: {
    lat?: number;
    lng?: number;
    address?: string;
    city?: string;
    state?: string;
    zipcode?: string;
  };
  lastLoginAt?: Date;
  signupIp?: string;
  lastLoginIp?: string;
  fcmTokens?: { token: string; deviceType?: string; updatedAt?: Date }[];
  isVerified: boolean;
  isPremium: boolean;
  isVip: boolean;
  vipExpiresAt?: Date;
  vipPlanId?: mongoose.Types.ObjectId;
  gender?: 'Male' | 'Female' | 'Other';
  dob?: Date;
  selfIntroduce?: string;
  height?: string;
  country?: string;
  maritalStatus?: string;
  notificationPreferences: {
    inApp: boolean;
    newMessage: boolean;
    vibrations: boolean;
  };
  privacySettings: {
    hideWealthLevel: boolean;
    hideCharmLevel: boolean;
    anonymousRanking: boolean;
  };
  weight?: string;
  careerId?: mongoose.Types.ObjectId;
  career?: any;
  emotionalStatus?: 'single' | 'divorced' | 'married' | 'secret' | 'inlove';
  nationality?: string;
  hobbies?: (mongoose.Types.ObjectId | any)[];
  album?: mongoose.Types.ObjectId[];
  coins: number;
  wealthCoins: number;
  charmCoins: number;
  countryId?: mongoose.Types.ObjectId;
  countryCode?: string;
  enableVoiceCall: boolean;
  enableVideoCall: boolean;
  voiceCallPrice: number;
  videoCallPrice: number;
  audioCallChargePerMinute: number;
  videoCallChargePerMinute: number;
  hostVerificationCode?: string;
  activeEntry?: mongoose.Types.ObjectId;
  activeFrame?: mongoose.Types.ObjectId;
  activeChatBubble?: mongoose.Types.ObjectId;
  activeTheme?: mongoose.Types.ObjectId;
  activeRide?: mongoose.Types.ObjectId;
  selectedRoleTag?: string | null;
  isBd: boolean;
  isCustomerService?: boolean;
  isCs?: boolean;
  isCoinseller: boolean;
  isCoinsellerActive: boolean;
  coinSellerCoins: number;
  securityDeposit?: number;
  coinsellerJoinedAt?: Date;
  coinsellerCategory?: 'normal' | 'recharge_service' | 'both';
  coinsellerCountries?: string[];
  coinsellerCountryIds?: mongoose.Types.ObjectId[];
  coinsellerRankingExcluded?: boolean;
  coinsellerRankingExcludeReason?: string;
  coinsellerRankingExcludedAt?: Date;
  coinsellerRankingExcludedBy?: mongoose.Types.ObjectId;
  coinSellerPaymentMethods?: {
    country?: string;
    upiId?: string;
    qrCode?: mongoose.Types.ObjectId;
    bankDetails?: {
      accountNumber?: string;
      ifscCode?: string;
      bankName?: string;
      accountHolderName?: string;
      accountType?: string;
      branchName?: string;
    };
    acceptedMethods?: string[];
    selectedGateways?: string[];
    methods?: Array<{
      gateway?: string;
      name?: string;
      type?: string;
      accountInfo?: string;
      details?: any;
      isEnabled?: boolean;
    }>;
    paymentInstructions?: string;
  };
  videoVerificationVideo?: mongoose.Types.ObjectId;
  videoVerificationStatus: 'none' | 'pending' | 'approved' | 'rejected';
  verificationDocumentPhoto?: mongoose.Types.ObjectId;
  verificationVideoDuration?: number;
  verificationSubmittedAt?: Date;
  verificationRejectReason?: string;
  verificationAdminNotes?: string;
  referredBy?: mongoose.Types.ObjectId;
  referralCode?: string;
  referCode?: string;
  instantBlock: boolean;
  deviceBan: boolean;
  deviceId?: string;
  deviceModel?: string;
  blockReason?: string;
  blockedUntil?: Date;
  authProvider?: 'phone' | 'email' | 'google' | 'facebook' | 'apple';
  registerIn?: 'filive' | 'fivo';
  loginIn?: 'filive' | 'fivo';
  appType?: 'filive' | 'fivo';
  googleId?: string;
  facebookId?: string;
  appleId?: string;
  socialProfile?: any;
  isDeleted?: boolean;
  deletedAt?: Date;
  deletionReason?: string;
  deletionFeedback?: string;
  scheduledPermanentDeletionAt?: Date;
  isPermanentlyDeleted?: boolean;
  newHostEligibleAt?: Date;
  callRankingScore?: number;
  currentAuthToken?: string;
  twoFactorEnabled?: boolean;
  twoFactorSecretEncrypted?: string;
  twoFactorTempSecretEncrypted?: string;
  twoFactorEnabledAt?: Date;
  failedLoginAttempts?: number;
  loginLockedUntil?: Date;
  isOnline?: boolean;
  lastActiveAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const UserSchema: Schema = new Schema(
  {
    userId: { type: Number, unique: true, sparse: true },
    name: { type: String },
    firstName: { type: String },
    lastName: { type: String },
    email: { type: String, unique: true, sparse: true },
    password: { type: String },
    mobile: { type: String, unique: true, sparse: true },
    phoneExt: { type: String },
    whatsapp: { type: String },
    whatsappCountryCode: { type: String },
    userRole: { type: String, enum: ['user', 'admin'], default: 'user' },
    bio: { type: String },
    otp: { type: String },
    otpExpires: { type: Date },
    adminRoleId: { type: Schema.Types.ObjectId, ref: 'AdminRole' },
    profileImage: { type: Schema.Types.ObjectId, ref: 'Media' },
    isBlocked: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    status: { type: String, default: 'active' },
    location: {
      lat: { type: Number },
      lng: { type: Number },
      address: { type: String },
      city: { type: String },
      state: { type: String },
      zipcode: { type: String },
    },
    lastLoginAt: { type: Date },
    signupIp: { type: String },
    lastLoginIp: { type: String },
    fcmTokens: [
      {
        token: { type: String, required: true },
        deviceType: { type: String, enum: ['android', 'ios', 'web'] },
        updatedAt: { type: Date, default: () => new Date() },
      },
    ],
    isVerified: { type: Boolean, default: false },
    isPremium: { type: Boolean, default: false },
    isVip: { type: Boolean, default: false },
    vipExpiresAt: { type: Date },
    vipPlanId: { type: Schema.Types.ObjectId, ref: 'VipPlan' },
    gender: { type: String, enum: ['Male', 'Female', 'Other'] },
    dob: { type: Date },
    selfIntroduce: { type: String },
    height: { type: String },
    weight: { type: String },
    careerId: { type: Schema.Types.ObjectId, ref: 'Career' },
    emotionalStatus: { type: String, enum: ['single', 'divorced', 'married', 'secret', 'inlove'] },
    nationality: { type: String },
    hobbies: [{ type: Schema.Types.ObjectId, ref: 'Hobby' }],
    album: [{ type: Schema.Types.ObjectId, ref: 'Media' }],
    country: { type: String },
    countryCode: { type: String, sparse: true, index: true },
    maritalStatus: { type: String },
    notificationPreferences: {
      inApp: { type: Boolean, default: true },
      newMessage: { type: Boolean, default: true },
      vibrations: { type: Boolean, default: true },
    },
    privacySettings: {
      hideWealthLevel: { type: Boolean, default: false },
      hideCharmLevel: { type: Boolean, default: false },
      anonymousRanking: { type: Boolean, default: false },
    },
    coins: { type: Number, default: 0 },
    beans: { type: Number, default: 0 },
    wealthCoins: { type: Number, default: 0 },
    charmCoins: { type: Number, default: 0 },
    countryId: { type: Schema.Types.ObjectId, ref: 'Country' },
    enableVoiceCall: { type: Boolean, default: false },
    enableVideoCall: { type: Boolean, default: false },
    voiceCallPrice: { type: Number, default: 0 },
    videoCallPrice: { type: Number, default: 0 },
    audioCallChargePerMinute: { type: Number, default: 0 },
    videoCallChargePerMinute: { type: Number, default: 0 },
    hostVerificationCode: { type: String, unique: true, sparse: true },
    activeEntry: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
    activeFrame: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
    activeChatBubble: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
    activeTheme: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
    activeRide: { type: Schema.Types.ObjectId, ref: 'StoreItem' },
    selectedRoleTag: { type: String, default: null },
    isBd: { type: Boolean, default: false },
    isCustomerService: { type: Boolean, default: false },
    isCs: { type: Boolean, default: false },
    isCoinseller: { type: Boolean, default: false },
    isCoinsellerActive: { type: Boolean, default: false },
    coinSellerCoins: { type: Number, default: 0 },
    securityDeposit: { type: Number, default: 0 },
    coinsellerJoinedAt: { type: Date },
    coinsellerCategory: { type: String, enum: ['normal', 'recharge_service', 'both'], default: 'recharge_service' },
    coinsellerCountries: [{ type: String }],
    coinsellerCountryIds: [{ type: Schema.Types.ObjectId, ref: 'Country' }],
    coinsellerRankingExcluded: { type: Boolean, default: false },
    coinsellerRankingExcludeReason: { type: String },
    coinsellerRankingExcludedAt: { type: Date },
    coinsellerRankingExcludedBy: { type: Schema.Types.ObjectId, ref: 'AdminUser' },
    coinSellerPaymentMethods: {
      country: { type: String },
      upiId: { type: String },
      qrCode: { type: Schema.Types.ObjectId, ref: 'Media' },
      bankDetails: {
        accountNumber: { type: String },
        ifscCode: { type: String },
        bankName: { type: String },
        accountHolderName: { type: String },
        accountType: { type: String },
        branchName: { type: String },
      },
      acceptedMethods: [{ type: String }],
      selectedGateways: [{ type: String }],
      methods: [
        {
          gateway: { type: String },
          name: { type: String },
          type: { type: String },
          accountInfo: { type: String },
          details: { type: Schema.Types.Mixed },
          isEnabled: { type: Boolean, default: true },
        },
      ],
      paymentInstructions: { type: String },
    },
    videoVerificationVideo: { type: Schema.Types.ObjectId, ref: 'Media' },
    videoVerificationStatus: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
    verificationDocumentPhoto: { type: Schema.Types.ObjectId, ref: 'Media' },
    verificationVideoDuration: { type: Number },
    verificationSubmittedAt: { type: Date },
    verificationRejectReason: { type: String },
    verificationAdminNotes: { type: String },
    referredBy: { type: Schema.Types.ObjectId, ref: 'User' },
    referralCode: { type: String, unique: true, sparse: true },
    referCode: { type: String, sparse: true },
    instantBlock: { type: Boolean, default: false },
    deviceBan: { type: Boolean, default: false },
    deviceId: { type: String, index: true },
    deviceModel: { type: String },
    currentAuthToken: { type: String },
    twoFactorEnabled: { type: Boolean, default: false },
    twoFactorSecretEncrypted: { type: String, select: false },
    twoFactorTempSecretEncrypted: { type: String, select: false },
    twoFactorEnabledAt: { type: Date },
    failedLoginAttempts: { type: Number, default: 0 },
    loginLockedUntil: { type: Date },
    blockReason: { type: String },
    blockedUntil: { type: Date },
    authProvider: { type: String, enum: ['phone', 'email', 'google', 'facebook', 'apple'], default: 'phone' },
    registerIn: { type: String, enum: ['filive', 'fivo'], default: 'filive', index: true },
    loginIn: { type: String, enum: ['filive', 'fivo'], default: 'filive', index: true },
    appType: { type: String, enum: ['filive', 'fivo'], default: 'filive', index: true },
    googleId: { type: String, sparse: true, index: true },
    facebookId: { type: String, sparse: true, index: true },
    appleId: { type: String, sparse: true, index: true },
    socialProfile: { type: Schema.Types.Mixed },
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date },
    deletionReason: { type: String },
    deletionFeedback: { type: String },
    scheduledPermanentDeletionAt: { type: Date },
    isPermanentlyDeleted: { type: Boolean, default: false, index: true },
    newHostEligibleAt: { type: Date, index: true },
    callRankingScore: { type: Number, default: 50, index: true },
    isOnline: { type: Boolean, default: false, index: true },
    lastActiveAt: { type: Date },
  },
  {
    timestamps: true,
  }
);

UserSchema.index({ createdAt: -1 });
UserSchema.index({ isBlocked: 1 });
UserSchema.index({ isCoinseller: 1, isCoinsellerActive: 1 });
UserSchema.index({ isCoinseller: 1, coinsellerCategory: 1, coinsellerRankingExcluded: 1 });
UserSchema.index({ beans: -1 });
UserSchema.index({ callRankingScore: -1 });
UserSchema.index({ newHostEligibleAt: -1 });

UserSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'] as any, function (this: any, next: any) {
  const update = this.getUpdate() as any;
  if (!update) return next();

  const sanitizeFields = (obj: any) => {
    if (!obj || typeof obj !== 'object') return;
    for (const key of ['email', 'mobile', 'whatsapp', 'hostVerificationCode', 'referralCode', 'referCode']) {
      if (key in obj) {
        if (typeof obj[key] === 'string' && obj[key].trim() === '') {
          delete obj[key];
        } else if (obj[key] === null || obj[key] === undefined) {
          delete obj[key];
        }
      }
    }
  };

  sanitizeFields(update);
  if (update['$set']) sanitizeFields(update['$set']);
  next();
});

UserSchema.pre('save', async function (next) {
  const user = this as any;

  // Sanitize empty strings on unique/sparse fields to prevent duplicate key errors
  if (typeof user.email === 'string') {
    const trimmedEmail = user.email.trim();
    if (!trimmedEmail) {
      user.email = undefined;
    } else {
      user.email = trimmedEmail.toLowerCase();
    }
  }
  if (typeof user.mobile === 'string') {
    const trimmedMobile = user.mobile.trim();
    if (!trimmedMobile) {
      user.mobile = undefined;
    } else {
      user.mobile = trimmedMobile;
    }
  }
  if (typeof user.whatsapp === 'string') {
    const trimmedWhatsapp = user.whatsapp.trim();
    if (!trimmedWhatsapp) {
      user.whatsapp = undefined;
    } else {
      user.whatsapp = trimmedWhatsapp;
    }
  }
  if (typeof user.hostVerificationCode === 'string' && !user.hostVerificationCode.trim()) {
    user.hostVerificationCode = undefined;
  }
  if (typeof user.referralCode === 'string' && !user.referralCode.trim()) {
    user.referralCode = undefined;
  }
  if (typeof user.referCode === 'string' && !user.referCode.trim()) {
    user.referCode = undefined;
  }

  if (!user.userId) {
    // 8-digit fixed public User ID starting at 10000001
    const highestUser: any = await mongoose.models.User.findOne({ userId: { $gte: 10000001, $lte: 99999999 } })
      .sort({ userId: -1 })
      .lean();

    let nextUserId = 10000001;
    if (highestUser && highestUser.userId && highestUser.userId >= 10000001) {
      nextUserId = Number(highestUser.userId) + 1;
    }

    // Ensure uniqueness even if accounts were deleted or gaps exist
    let unique = false;
    let attempts = 0;
    while (!unique && attempts < 100) {
      const exists = await mongoose.models.User.findOne({ userId: nextUserId });
      if (!exists) {
        user.userId = nextUserId;
        unique = true;
      } else {
        nextUserId++;
      }
      attempts++;
    }

    if (!unique) {
      // Fallback 8-digit random generator (10000000 to 99999999)
      user.userId = Math.floor(10000000 + Math.random() * 90000000);
    }
  }

  if (!user.hostVerificationCode) {
    user.hostVerificationCode = Math.random().toString(36).substring(2, 8).toUpperCase();
  }

  next();
});

export default mongoose.model<IUser>('User', UserSchema);
