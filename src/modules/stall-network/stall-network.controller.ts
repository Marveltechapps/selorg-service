import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { emitOpsUpdate, type OpsScope } from '../../services/realtime.service';
import { parseOrThrow } from '../admin/worker-approval.service';
import * as svc from './stall-network.service';
import * as campaigns from './stall-campaigns.service';
import * as programs from './stall-programs.service';
import * as earnings from './stall-earnings.service';
import {
  adjustEarningSchema,
  approveEarningSchema,
  calculateEarningsSchema,
  earningQuerySchema,
  holdEarningSchema,
  payEarningSchema,
  createRuleSchema,
  expireRuleSchema,
  issueSamplesSchema,
  productOptionsQuerySchema,
  reconcileSamplesSchema,
  recordDistributionSchema,
  ruleQuerySchema,
  sampleQuerySchema,
  updateRuleSchema,
  adQuerySchema,
  conversionQuerySchema,
  createAdSchema,
  createConversionSchema,
  endAdSchema,
  updateAdSchema,
  assignEmployeeSchema,
  createAreaSchema,
  createEmployeeSchema,
  createStallSchema,
  deactivateStallSchema,
  idParamsSchema,
  listQuerySchema,
  stallStatusSchema,
  updateAreaSchema,
  updateEmployeeSchema,
  updateStallSchema,
} from './stall-network.validation';

type AuthedRequest = Request & { user?: { userId?: string; name?: string; email?: string } };

function actor(req: AuthedRequest): svc.Actor {
  return {
    userId: req.user?.userId,
    name: req.user?.name || req.user?.email || 'Admin',
    ip: req.ip,
    userAgent: req.get?.('user-agent'),
  };
}

const idOf = (req: Request) => parseOrThrow(idParamsSchema, req.params).id;

function handler(fn: (req: AuthedRequest) => Promise<unknown>, opts: { status?: number; scope?: OpsScope } = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await fn(req as AuthedRequest);
      if (opts.scope) emitOpsUpdate(opts.scope, { by: actor(req as AuthedRequest).name });
      res.status(opts.status ?? 200).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  };
}

const write = { scope: 'stall-network' as const };
const created = { status: 201, scope: 'stall-network' as const };

export const listDarkStoreOptions = handler(() => svc.listDarkStoreOptions());
export const listAreas = handler((req) => svc.listAreas(parseOrThrow(listQuerySchema, req.query)));
export const createArea = handler((req) => svc.createArea(parseOrThrow(createAreaSchema, req.body), actor(req)), created);
export const updateArea = handler((req) => svc.updateArea(idOf(req), parseOrThrow(updateAreaSchema, req.body), actor(req)), write);
export const deleteArea = handler((req) => svc.deleteArea(idOf(req), actor(req)), write);

export const listStalls = handler((req) => svc.listStalls(parseOrThrow(listQuerySchema, req.query)));
export const stallOptions = handler((req) => {
  const employeeId = typeof req.query.employeeId === 'string' && /^[a-f\d]{24}$/i.test(req.query.employeeId) ? req.query.employeeId : undefined;
  return svc.stallOptions(employeeId);
});
export const createStall = handler((req) => svc.createStall(parseOrThrow(createStallSchema, req.body), actor(req)), created);
export const updateStall = handler((req) => svc.updateStall(idOf(req), parseOrThrow(updateStallSchema, req.body), actor(req)), write);
export const setStallStatus = handler((req) => svc.setStallStatus(idOf(req), parseOrThrow(stallStatusSchema, req.body), actor(req)), write);
export const deactivateStall = handler((req) => svc.deactivateStall(idOf(req), parseOrThrow(deactivateStallSchema, req.body), actor(req)), write);

export const listConversions = handler((req) => campaigns.listConversions(parseOrThrow(conversionQuerySchema, req.query)));
export const createConversion = handler((req) => campaigns.createConversion(parseOrThrow(createConversionSchema, req.body), actor(req)), created);

export const listAds = handler((req) => campaigns.listAds(parseOrThrow(adQuerySchema, req.query)));
export const createAd = handler((req) => campaigns.createAd(parseOrThrow(createAdSchema, req.body), actor(req)), created);
export const updateAd = handler((req) => campaigns.updateAd(idOf(req), parseOrThrow(updateAdSchema, req.body), actor(req)), write);
export const publishAd = handler((req) => campaigns.publishAd(idOf(req), actor(req)), write);
export const endAd = handler((req) => campaigns.endAd(idOf(req), parseOrThrow(endAdSchema, req.body), actor(req)), write);
export const deleteAd = handler((req) => campaigns.deleteAd(idOf(req), actor(req)), write);

export const productOptions = handler((req) => programs.productOptions(parseOrThrow(productOptionsQuerySchema, req.query).q));
export const listSamples = handler((req) => programs.listSamples(parseOrThrow(sampleQuerySchema, req.query)));
export const issueSamples = handler((req) => programs.issueSamples(parseOrThrow(issueSamplesSchema, req.body), actor(req)), created);
export const recordDistribution = handler(
  (req) => programs.recordDistribution(idOf(req), parseOrThrow(recordDistributionSchema, req.body), actor(req)),
  created,
);
export const reconcileSamples = handler((req) => programs.reconcileSamples(idOf(req), parseOrThrow(reconcileSamplesSchema, req.body), actor(req)), write);

export const listRules = handler((req) => programs.listRules(parseOrThrow(ruleQuerySchema, req.query)));
export const createRule = handler((req) => programs.createRule(parseOrThrow(createRuleSchema, req.body), actor(req)), created);
export const updateRule = handler((req) => programs.updateRule(idOf(req), parseOrThrow(updateRuleSchema, req.body), actor(req)), write);
export const activateRule = handler((req) => programs.activateRule(idOf(req), actor(req)), write);
export const expireRule = handler((req) => programs.expireRule(idOf(req), parseOrThrow(expireRuleSchema, req.body), actor(req)), write);
export const deleteRule = handler((req) => programs.deleteRule(idOf(req), actor(req)), write);

export const listEarnings = handler((req) => earnings.listEarnings(parseOrThrow(earningQuerySchema, req.query)));
export const exportEarnings = handler((req) => earnings.exportEarnings(parseOrThrow(earningQuerySchema, req.query)));
export const calculateEarnings = handler((req) => earnings.calculateEarnings(parseOrThrow(calculateEarningsSchema, req.body), actor(req)), write);
export const adjustEarning = handler((req) => earnings.adjustEarning(idOf(req), parseOrThrow(adjustEarningSchema, req.body), actor(req)), write);
export const approveEarning = handler((req) => earnings.approveEarning(idOf(req), parseOrThrow(approveEarningSchema, req.body), actor(req)), write);
export const holdEarning = handler((req) => earnings.holdEarning(idOf(req), parseOrThrow(holdEarningSchema, req.body), actor(req)), write);
export const releaseEarning = handler((req) => earnings.releaseHold(idOf(req), parseOrThrow(approveEarningSchema, req.body), actor(req)), write);
export const payEarning = handler((req) => earnings.payEarning(idOf(req), parseOrThrow(payEarningSchema, req.body), actor(req)), write);

export const listEmployees = handler((req) => svc.listEmployees(parseOrThrow(listQuerySchema, req.query)));
export const createEmployee = handler((req) => svc.createEmployee(parseOrThrow(createEmployeeSchema, req.body), actor(req)), created);
export const updateEmployee = handler((req) => svc.updateEmployee(idOf(req), parseOrThrow(updateEmployeeSchema, req.body), actor(req)), write);
export const assignEmployee = handler((req) => svc.assignEmployee(idOf(req), parseOrThrow(assignEmployeeSchema, req.body), actor(req)), write);
export const unassignEmployee = handler((req) => svc.unassignEmployee(idOf(req), actor(req)), write);
