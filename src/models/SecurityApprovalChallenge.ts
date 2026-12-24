import mongoose, { Schema, Document } from 'mongoose';

export interface ISecurityApprovalChallenge extends Document {
  challengeId: string;
  actorId: mongoose.Types.ObjectId;
  action: 'USER_ECONOMY_RESET';
  emailOtpHash: string;
  mobileOtpHash: string;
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
    emailOtpHash: { type: String, required: true },
    mobileOtpHash: { type: String, required: true },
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
