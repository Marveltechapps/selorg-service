import mongoose from 'mongoose';
import { isTenantScopingEnabled, tenantScopePlugin } from './tenantScope';

// Must run before any model is compiled: global plugins attach at mongoose.model() time.
// Off unless TENANT_SCOPING_ENABLED=true, which leaves every Selorg query unchanged.
if (isTenantScopingEnabled()) {
  mongoose.plugin(tenantScopePlugin);
}
