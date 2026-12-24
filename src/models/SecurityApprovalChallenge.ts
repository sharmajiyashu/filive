import mongoose, { Schema, Document } from 'mongoose';

export interface ISecurityApprovalChallenge extends Document {
  challengeId: string;
  actorId: mongoose.Types.ObjectId;
  action: 'USER_ECONOMY_RESET';
  provider?: 'msg91_widget' | 'local';
  emailOtpRequired?: boolean;
  mobileOtpRequired?: boolean;
  emailReqId?: string | null;
  mobileReqId?: string | null;
  emailOtpHash?: string;
  mobileOtpHash?: string;
  attempts: number;
  expiresAt: Date;
  consumedAt?: Date | null;
  createdAt: Date;
}

const SecurityApprovalChallengeSchema: Schema = new Schema(
  {
    challengeId: { type: String, required: true, unique: true, index: true },
    actorId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    action: { type: String, enum: ['USER_ECONOMY_RESET'], required: true },
    provider: { type: String, enum: ['msg91_widget', 'local'], default: 'local' },
    emailOtpRequired: { type: Boolean, default: true },
    mobileOtpRequired: { type: Boolean, default: true },
    emailReqId: { type: String, default: null },
    mobileReqId: { type: String, default: null },
    emailOtpHash: { type: String, required: false },
    mobileOtpHash: { type: String, required: false },
    attempts: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
    consumedAt: { type: Date, default: null },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

SecurityApprovalChallengeSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<ISecurityApprovalChallenge>(
  'SecurityApprovalChallenge',
  SecurityApprovalChallengeSchema
);
