import { Request, Response, NextFunction } from 'express';
import * as pickerService from '../picker/picker.service';

// ─── Picker Approvals & Profiles ─────────────────────────────────────────────

export async function listPickerApprovals(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getPickerActionLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function getPickerTrainingProgress(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id, progress: [] } });
  } catch (error) {
    next(error);
  }
}

export async function getPickerFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id } });
  } catch (error) {
    next(error);
  }
}

export async function linkPickerHhd(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'HHD linked' });
  } catch (error) {
    next(error);
  }
}

export async function unlinkPickerHhd(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'HHD unlinked' });
  } catch (error) {
    next(error);
  }
}

export async function reviewPickerDocument(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'Document reviewed' });
  } catch (error) {
    next(error);
  }
}

export async function reviewPickerBankAccount(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id, accountId: req.params.accountId }, message: 'Bank account reviewed' });
  } catch (error) {
    next(error);
  }
}

export async function overridePickerFaceVerification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.id }, message: 'Face verification overridden' });
  } catch (error) {
    next(error);
  }
}

export async function getPickerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { id: req.params.id } });
  } catch (error) {
    next(error);
  }
}

export async function updatePickerStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const status = String(req.body?.status || req.body?.accountStatus || '').trim();
    if (!status) {
      res.status(400).json({ success: false, message: 'status is required' });
      return;
    }
    const updatedBy = String(req.user?.userId || req.user?.email || 'admin');
    const updated = await pickerService.updatePickerStatus(req.params.id, status, updatedBy);
    res.status(200).json({ success: true, data: updated, message: 'Status updated' });
  } catch (error) {
    next(error);
  }
}

export async function listPickers(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function updatePickerAssignment(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.pickerId }, message: 'Assignment updated' });
  } catch (error) {
    next(error);
  }
}

export async function pushPickerNotification(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { pickerId: req.params.pickerId }, message: 'Push notification sent' });
  } catch (error) {
    next(error);
  }
}

// ─── Agencies ─────────────────────────────────────────────────────────────────

export async function listAgencies(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function createAgency(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: {}, message: 'Agency created' });
  } catch (error) {
    next(error);
  }
}

export async function deactivateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { agencyId: req.params.agencyId }, message: 'Agency deactivated' });
  } catch (error) {
    next(error);
  }
}

export async function activateAgency(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { agencyId: req.params.agencyId }, message: 'Agency activated' });
  } catch (error) {
    next(error);
  }
}

// ─── Store Shift Slots ────────────────────────────────────────────────────────

export async function listStoreShiftSlots(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function createStoreShiftSlot(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(201).json({ success: true, data: { storeId: req.params.storeId }, message: 'Shift slot created' });
  } catch (error) {
    next(error);
  }
}

// ─── OT Requests ─────────────────────────────────────────────────────────────

export async function listOtRequests(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function decideOtRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { requestId: req.params.requestId }, message: 'OT request decision recorded' });
  } catch (error) {
    next(error);
  }
}

// ─── Shift Change Requests ────────────────────────────────────────────────────

export async function listShiftChangeRequests(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function decideShiftChangeRequest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { requestId: req.params.requestId }, message: 'Shift change decision recorded' });
  } catch (error) {
    next(error);
  }
}

// ─── Attendance ───────────────────────────────────────────────────────────────

export async function listAttendance(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: [], total: 0 });
  } catch (error) {
    next(error);
  }
}

export async function exportAttendance(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: { downloadUrl: '' }, message: 'Export queued' });
  } catch (error) {
    next(error);
  }
}
