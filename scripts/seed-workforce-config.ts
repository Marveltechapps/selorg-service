import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const MONGO_URI = process.env.MONGO_URI || '';
if (!MONGO_URI) { console.error('MONGO_URI not set'); process.exit(1); }

// ─── Schemas ──────────────────────────────────────────────────────────────────

const EarningRuleSchema = new mongoose.Schema(
  { name: String, appliesTo: String, component: String, condition: String, amount: String, scope: String, version: String, statusLabel: String, statusTone: String, conflictWith: String },
  { timestamps: true, collection: 'admin_earning_rules' }
);

const ShiftTemplateSchema = new mongoose.Schema(
  { name: String, appliesTo: String, hours: String, days: String, breakTime: String, headcountTarget: String, scope: String, statusLabel: String, statusTone: String },
  { timestamps: true, collection: 'admin_shift_templates' }
);

const EarningRule = mongoose.model('SeedEarningRule', EarningRuleSchema);
const ShiftTemplate = mongoose.model('SeedShiftTemplate', ShiftTemplateSchema);

// ─── Seed data ────────────────────────────────────────────────────────────────

const EARNING_RULES = [
  { name: 'Base delivery',     appliesTo: 'Rider',  component: 'Base order earning',      condition: 'Every completed delivery',         amount: '₹32',           scope: 'Global',           version: 'v4', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Distance slab',     appliesTo: 'Rider',  component: 'Distance component',       condition: 'Distance over 3 km',               amount: '₹6 per km',     scope: 'Bengaluru',        version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Peak hour',         appliesTo: 'Rider',  component: 'Peak incentive',           condition: '18:00–21:00',                      amount: '₹15 per order', scope: 'Global',           version: 'v3', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Late penalty',      appliesTo: 'Rider',  component: 'Deduction',                condition: 'Delivery over promise by 10 min',  amount: '₹10',           scope: 'Global',           version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Base pick',         appliesTo: 'Picker', component: 'Base order earning',       condition: 'Every completed pick',             amount: '₹15',           scope: 'Global',           version: 'v5', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Item component',    appliesTo: 'Picker', component: 'Item component',           condition: 'Over 20 items in an order',        amount: '₹0.50 per item',scope: 'Global',           version: 'v2', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Accuracy bonus',    appliesTo: 'Picker', component: 'Performance incentive',    condition: 'Accuracy above 98%',               amount: '₹400 per week', scope: 'Global',           version: 'v3', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift completion',  appliesTo: 'Picker', component: 'Bonus',                    condition: 'Full shift completed',             amount: '₹120',          scope: 'DS-02 Koramangala',version: 'v1', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Mis-pick deduction',appliesTo: 'Picker', component: 'Deduction',                condition: 'Wrong item scanned',               amount: '₹20',           scope: 'Global',           version: 'v1', statusLabel: 'Active', statusTone: 'green' },
];

const SHIFT_TEMPLATES = [
  { name: 'Shift 1 · Early', appliesTo: 'Picker', hours: '06:00 – 14:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '8 per store',  scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 2 · Peak',  appliesTo: 'Picker', hours: '14:00 – 22:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '12 per store', scope: 'All dark stores', statusLabel: 'Active', statusTone: 'green' },
  { name: 'Shift 3 · Night', appliesTo: 'Picker', hours: '22:00 – 06:00', days: 'Mon–Sun', breakTime: '45 min', headcountTarget: '4 per store',  scope: 'DS-01, DS-02',    statusLabel: 'Active', statusTone: 'green' },
  { name: 'Rider Day',       appliesTo: 'Rider',  hours: '08:00 – 16:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '24 per city',  scope: 'Bengaluru',       statusLabel: 'Active', statusTone: 'green' },
  { name: 'Rider Evening',   appliesTo: 'Rider',  hours: '16:00 – 00:00', days: 'Mon–Sun', breakTime: '30 min', headcountTarget: '30 per city',  scope: 'Bengaluru',       statusLabel: 'Active', statusTone: 'green' },
  { name: 'Weekend Surge',   appliesTo: 'Rider',  hours: '11:00 – 21:00', days: 'Sat–Sun', breakTime: '45 min', headcountTarget: '12 per city',  scope: 'Bengaluru',       statusLabel: 'Draft',  statusTone: 'grey'  },
];

// ─── Run ──────────────────────────────────────────────────────────────────────

async function run() {
  await mongoose.connect(MONGO_URI);
  console.log('Connected to MongoDB');

  // Earning rules
  const existingRules = await EarningRule.countDocuments();
  if (existingRules > 0) {
    console.log(`Earning rules: ${existingRules} already exist — skipping`);
  } else {
    await EarningRule.insertMany(EARNING_RULES);
    console.log(`Earning rules: inserted ${EARNING_RULES.length}`);
  }

  // Shift templates
  const existingShifts = await ShiftTemplate.countDocuments();
  if (existingShifts > 0) {
    console.log(`Shift templates: ${existingShifts} already exist — skipping`);
  } else {
    await ShiftTemplate.insertMany(SHIFT_TEMPLATES);
    console.log(`Shift templates: inserted ${SHIFT_TEMPLATES.length}`);
  }

  await mongoose.disconnect();
  console.log('Done');
}

run().catch((err) => { console.error(err); process.exit(1); });
