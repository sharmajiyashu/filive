import { Service } from 'typedi';
import mongoose from 'mongoose';
import PayoutMethod, { IPayoutField } from '../../models/PayoutMethod';
import AppLogger from '../../api/loaders/logger';

@Service()
export class PayoutMethodService {
  private normalizeFeeConfig(
    data: { feeType?: string; feeValue?: any; feePercent?: any },
    fallbackFeeType: 'percentage' | 'fixed' | 'both' = 'percentage'
  ) {
    const rawType = (data.feeType ?? fallbackFeeType).toString().toLowerCase();
    const feeType: 'percentage' | 'fixed' | 'both' =
      rawType === 'fixed' ? 'fixed' : rawType === 'both' ? 'both' : 'percentage';

    const rawVal = data.feeValue !== undefined ? Number(data.feeValue) : undefined;
    const rawPct = data.feePercent !== undefined ? Number(data.feePercent) : undefined;

    if (feeType === 'fixed') {
      const fixedVal = Math.max(0, Number.isFinite(rawVal) ? rawVal! : 0);
      return { feeType, feeValue: fixedVal, feePercent: 0 };
    }
    if (feeType === 'both') {
      const fixedVal = Math.max(0, Number.isFinite(rawVal) ? rawVal! : 0);
      const pctVal = Math.max(0, Number.isFinite(rawPct) ? rawPct! : 0);
      return { feeType, feeValue: fixedVal, feePercent: pctVal };
    }
    const pctVal = Math.max(
      0,
      Number.isFinite(rawPct) ? rawPct! : (Number.isFinite(rawVal) ? rawVal! : 0)
    );
    return { feeType, feeValue: pctVal, feePercent: pctVal };
  }

  /**
   * Create a new Payout Method (Admin)
   */
  public async createPayoutMethod(data: {
    name: string;
    media?: string;
    countries: string[];
    fields: IPayoutField[];
    minAmount?: number;
    maxAmount?: number;
    instructions?: string;
    feeType?: 'percentage' | 'fixed' | 'both';
    feeValue?: number;
    feePercent?: number;
    isActive?: boolean;
  }) {
    AppLogger.info(`[PayoutMethodService: createPayoutMethod] Creating payout method: ${data.name}`);

    // Parse fields if received as JSON string from form-data
    let parsedFields = data.fields;
    if (typeof parsedFields === 'string') {
      try {
        parsedFields = JSON.parse(parsedFields);
      } catch (e) {
        parsedFields = [];
      }
    }

    // Parse countries if string
    let parsedCountries = data.countries;
    if (typeof parsedCountries === 'string') {
      try {
        parsedCountries = JSON.parse(parsedCountries);
      } catch (e) {
        parsedCountries = (data.countries as any).split(',').map((c: string) => c.trim().toUpperCase());
      }
    }
    if (Array.isArray(parsedCountries)) {
      parsedCountries = parsedCountries.map((c) => c.toUpperCase());
    }

    const { feeType, feeValue, feePercent } = this.normalizeFeeConfig(data, 'percentage');

    const payload: any = {
      name: data.name,
      countries: parsedCountries || [],
      fields: parsedFields || [],
      minAmount: data.minAmount !== undefined ? Number(data.minAmount) : 0,
      maxAmount: data.maxAmount !== undefined ? Number(data.maxAmount) : 100000,
      instructions: data.instructions || '',
      feeType,
      feeValue,
      feePercent,
      isActive: data.isActive !== undefined ? Boolean(data.isActive) : true,
    };

    if (data.media && mongoose.Types.ObjectId.isValid(data.media)) {
      payload.media = new mongoose.Types.ObjectId(data.media);
    }

    return await PayoutMethod.create(payload);
  }

  /**
   * Update existing Payout Method (Admin)
   */
  public async updatePayoutMethod(id: string, data: any) {
    AppLogger.info(`[PayoutMethodService: updatePayoutMethod] Updating payout method ID: ${id}`);

    if (typeof data.fields === 'string') {
      try {
        data.fields = JSON.parse(data.fields);
      } catch (e) {}
    }

    if (typeof data.countries === 'string') {
      try {
        data.countries = JSON.parse(data.countries);
      } catch (e) {
        data.countries = data.countries.split(',').map((c: string) => c.trim().toUpperCase());
      }
    }
    if (Array.isArray(data.countries)) {
      data.countries = data.countries.map((c: string) => c.toUpperCase());
    }

    if (data.feeType !== undefined || data.feeValue !== undefined || data.feePercent !== undefined) {
      const existing = await PayoutMethod.findById(id).select('feeType feeValue feePercent').lean();
      const merged = {
        feeType: data.feeType ?? existing?.feeType ?? 'percentage',
        feeValue: data.feeValue !== undefined ? data.feeValue : existing?.feeValue,
        feePercent: data.feePercent !== undefined ? data.feePercent : existing?.feePercent,
      };
      const normalized = this.normalizeFeeConfig(merged, (existing?.feeType as any) || 'percentage');
      data.feeType = normalized.feeType;
      data.feeValue = normalized.feeValue;
      data.feePercent = normalized.feePercent;
    }

    if (data.media && mongoose.Types.ObjectId.isValid(data.media)) {
      data.media = new mongoose.Types.ObjectId(data.media);
    }

    const method = await PayoutMethod.findByIdAndUpdate(id, data, { new: true }).populate('media');
    if (!method) throw new Error('Payout method not found');
    return method;
  }

  /**
   * Get all Payout Methods with pagination and search (Admin)
   */
  public async getAdminPayoutMethods(page: number = 1, limit: number = 20, search?: string) {
    const skip = (page - 1) * limit;
    const query: any = {};

    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { countries: { $regex: search, $options: 'i' } },
      ];
    }

    const methods = await PayoutMethod.find(query)
      .populate('media')
      .skip(skip)
      .limit(limit)
      .sort({ createdAt: -1 });

    const total = await PayoutMethod.countDocuments(query);
    return {
      data: methods,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Get Payout Method by ID
   */
  public async getPayoutMethodById(id: string) {
    const method = await PayoutMethod.findById(id).populate('media');
    if (!method) throw new Error('Payout method not found');
    return method;
  }

  /**
   * Delete Payout Method (Admin)
   */
  public async deletePayoutMethod(id: string) {
    AppLogger.info(`[PayoutMethodService: deletePayoutMethod] Deleting payout method ID: ${id}`);
    const method = await PayoutMethod.findByIdAndDelete(id);
    if (!method) throw new Error('Payout method not found');
    return true;
  }

  /**
   * Get active payout methods filtered by Country Code (App API)
   * Supports specific country code (e.g. IN, KH, US) or wildcard 'ALL'
   */
  public async getActivePayoutMethodsByCountry(countryCode?: string) {
    const query: any = { isActive: true };

    if (countryCode && countryCode.trim() !== '') {
      const code = countryCode.trim().toUpperCase();
      query.countries = { $in: [code, 'ALL', '*'] };
    }

    return await PayoutMethod.find(query).populate('media').sort({ name: 1 });
  }
}
