/**
 * Zod 4 applies `.default()` through `.partial()` / `.optional()`.
 * Update schemas must not inject create-time defaults for omitted fields.
 */
import { createVendorSchema, updateVendorSchema } from './vendor.validation';

const baseCreate = {
  vendorName: 'Fresh Farms',
  category: 'Fruits & Vegetables' as const,
  contact: { name: 'Ravi Kumar', phone: '9876543210', email: 'ravi@freshfarms.in' },
  address: { line1: '12 Market Road', city: 'Chennai', state: 'TN', pincode: '600001' },
};

describe('vendor update schemas — no default injection', () => {
  it('create still applies tax/payment/lead defaults when omitted', () => {
    const parsed = createVendorSchema.parse(baseCreate);
    expect(parsed.taxInfo).toEqual({ gstin: '', pan: '' });
    expect(parsed.paymentTerms).toBe('net15');
    expect(parsed.leadTimeDays).toBe(2);
  });

  it('create preserves explicitly supplied valid values', () => {
    const parsed = createVendorSchema.parse({
      ...baseCreate,
      taxInfo: { gstin: '33AAAAA0000A1Z5', pan: 'AAAAA0000A' },
      paymentTerms: 'net30',
      leadTimeDays: 5,
    });
    expect(parsed.taxInfo).toEqual({ gstin: '33AAAAA0000A1Z5', pan: 'AAAAA0000A' });
    expect(parsed.paymentTerms).toBe('net30');
    expect(parsed.leadTimeDays).toBe(5);
  });

  it('name-only update parses to exactly { vendorName }', () => {
    const parsed = updateVendorSchema.parse({ vendorName: 'New Name' });
    expect(parsed).toEqual({ vendorName: 'New Name' });
    expect(parsed).not.toHaveProperty('taxInfo');
    expect(parsed).not.toHaveProperty('paymentTerms');
    expect(parsed).not.toHaveProperty('leadTimeDays');
  });

  it('rejects empty vendor updates', () => {
    const result = updateVendorSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

describe('vendor updateVendor $set only supplied fields', () => {
  const findById = jest.fn();
  const findByIdAndUpdate = jest.fn();
  const exists = jest.fn();

  beforeEach(() => {
    jest.resetModules();
    findById.mockReset();
    findByIdAndUpdate.mockReset();
    exists.mockReset().mockResolvedValue(null);
  });

  it('does not $set taxInfo/paymentTerms/leadTimeDays when only name changes', async () => {
    jest.doMock('./vendor.models', () => ({
      Vendor: {
        findById: (...args: unknown[]) => findById(...args),
        findByIdAndUpdate: (...args: unknown[]) => findByIdAndUpdate(...args),
        exists: (...args: unknown[]) => exists(...args),
      },
      PurchaseOrder: {},
      VendorGRN: {},
      VendorContract: {},
      VendorRating: {},
      VendorInvoice: {},
      VendorPayment: {},
      VendorQCCheck: {},
      Certificate: {},
      VendorInventoryItem: {},
      VendorAlert: {},
      Shipment: {},
      ProcurementApproval: {},
      VendorNotification: {},
      RTV: {},
      SystemLog: {},
    }));

    findById.mockReturnValue({
      lean: async () => ({
        _id: '507f1f77bcf86cd799439011',
        archived: false,
        vendorName: 'Fresh Farms',
        category: 'Fruits & Vegetables',
        contact: baseCreate.contact,
        address: baseCreate.address,
        taxInfo: { gstin: '33AAAAA0000A1Z5', pan: 'AAAAA0000A' },
        paymentTerms: 'net45',
        leadTimeDays: 7,
      }),
    });
    findByIdAndUpdate.mockReturnValue({
      lean: async () => ({ vendorName: 'New Name', name: 'New Name' }),
    });

    const { updateVendor } = await import('./vendor.service');
    const updates = updateVendorSchema.parse({ vendorName: 'New Name' });
    await updateVendor('507f1f77bcf86cd799439011', updates);

    expect(findByIdAndUpdate).toHaveBeenCalled();
    const [, updateDoc] = findByIdAndUpdate.mock.calls[0];
    expect(updateDoc.$set).toEqual({ vendorName: 'New Name', name: 'New Name' });
    expect(updateDoc.$set).not.toHaveProperty('taxInfo.gstin');
    expect(updateDoc.$set).not.toHaveProperty('taxInfo.pan');
    expect(updateDoc.$set).not.toHaveProperty('paymentTerms');
    expect(updateDoc.$set).not.toHaveProperty('leadTimeDays');
  });
});
