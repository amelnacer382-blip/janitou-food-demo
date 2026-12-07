import type { IncomingMessage, ServerResponse } from 'node:http';
import { readJsonBody, sendError, sendJson, sanitizeString } from '../common/http.js';
import { authenticatedStaff } from '../auth/session.js';
import { janitouStore } from '../../services/store.js';
import type { DbStaffAttendance, DbStaffShift } from '../../data/mock-db.js';

const VALID_STATIONS = new Set<DbStaffShift['station']>([
  'CHAUD',
  'FROID',
  'PATISSERIE',
  'CONDITIONNEMENT',
  'ADMINISTRATION',
  'LIVRAISON',
]);

const VALID_SHIFT_STATUSES = new Set<DbStaffShift['status']>([
  'SCHEDULED',
  'IN_PROGRESS',
  'COMPLETED',
  'ABSENT',
]);

const VALID_ATTENDANCE_STATUSES = new Set<DbStaffAttendance['status']>([
  'PRESENT',
  'LATE',
  'ABSENT',
  'LEAVE',
]);

export async function handleHrRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  method: string,
  searchParams: URLSearchParams
): Promise<boolean> {
  if (!pathname.startsWith('/api/v1/hr')) return false;
  const actor = authenticatedStaff(req);
  const actorRef = actor ? { id: actor.id, name: actor.fullName } : undefined;

  if (pathname === '/api/v1/hr/staff' && method === 'GET') {
    const staff = janitouStore
      .getStaffUsers()
      .filter((u) => u.isActive)
      .map((u) => ({ id: u.id, fullName: u.fullName, role: u.role, phone: u.phone }));
    sendJson(res, 200, { staff });
    return true;
  }

  if (pathname === '/api/v1/hr/summary' && method === 'GET') {
    const date = searchParams.get('date') || new Date().toLocaleDateString('en-CA');
    sendJson(res, 200, { summary: janitouStore.getHrSummary(date) });
    return true;
  }

  if (pathname === '/api/v1/hr/shifts') {
    if (method === 'GET') {
      const date = searchParams.get('date') || undefined;
      const staffId = searchParams.get('staffId') || undefined;
      sendJson(res, 200, { shifts: janitouStore.listStaffShifts(date, staffId) });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody<{
        staffId?: string;
        date?: string;
        station?: DbStaffShift['station'];
        startTime?: string;
        endTime?: string;
        notes?: string;
      }>(req);
      if (
        !body.staffId ||
        !body.date ||
        !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
        !body.station ||
        !VALID_STATIONS.has(body.station) ||
        !body.startTime ||
        !body.endTime
      ) {
        sendError(
          res,
          400,
          'Validation Error',
          'staffId, date (YYYY-MM-DD), station, startTime et endTime requis.'
        );
        return true;
      }
      try {
        const shift = janitouStore.createStaffShift(
          {
            staffId: body.staffId,
            date: body.date,
            station: body.station,
            startTime: sanitizeString(body.startTime),
            endTime: sanitizeString(body.endTime),
            notes: body.notes ? sanitizeString(body.notes) : undefined,
          },
          actorRef
        );
        sendJson(res, 201, { shift });
      } catch (error) {
        sendError(res, 404, 'Not Found', error instanceof Error ? error.message : 'Employé introuvable.');
      }
      return true;
    }
  }

  const shiftMatch = pathname.match(/^\/api\/v1\/hr\/shifts\/([^/]+)$/);
  if (shiftMatch && method === 'PATCH') {
    const body = await readJsonBody<{
      status?: DbStaffShift['status'];
      station?: DbStaffShift['station'];
      startTime?: string;
      endTime?: string;
      notes?: string;
    }>(req);
    if (body.status && !VALID_SHIFT_STATUSES.has(body.status)) {
      sendError(res, 400, 'Validation Error', 'Statut de planning invalide.');
      return true;
    }
    if (body.station && !VALID_STATIONS.has(body.station)) {
      sendError(res, 400, 'Validation Error', 'Atelier/poste invalide.');
      return true;
    }
    const updated = janitouStore.updateStaffShift(shiftMatch[1], body, actorRef);
    if (!updated) {
      sendError(res, 404, 'Not Found', `Planning '${shiftMatch[1]}' introuvable.`);
      return true;
    }
    sendJson(res, 200, { shift: updated });
    return true;
  }

  if (pathname === '/api/v1/hr/attendance') {
    if (method === 'GET') {
      const date = searchParams.get('date') || undefined;
      const staffId = searchParams.get('staffId') || undefined;
      sendJson(res, 200, { attendance: janitouStore.listStaffAttendance(date, staffId) });
      return true;
    }
    if (method === 'POST') {
      const body = await readJsonBody<{
        staffId?: string;
        date?: string;
        status?: DbStaffAttendance['status'];
        checkInAt?: string;
        checkOutAt?: string;
        hoursWorked?: number;
        notes?: string;
      }>(req);
      if (
        !body.staffId ||
        !body.date ||
        !/^\d{4}-\d{2}-\d{2}$/.test(body.date) ||
        !body.status ||
        !VALID_ATTENDANCE_STATUSES.has(body.status)
      ) {
        sendError(res, 400, 'Validation Error', 'staffId, date et status valide requis.');
        return true;
      }
      try {
        const record = janitouStore.recordStaffAttendance(
          {
            staffId: body.staffId,
            date: body.date,
            status: body.status,
            checkInAt: body.checkInAt ? sanitizeString(body.checkInAt) : undefined,
            checkOutAt: body.checkOutAt ? sanitizeString(body.checkOutAt) : undefined,
            hoursWorked: typeof body.hoursWorked === 'number' && body.hoursWorked >= 0 ? body.hoursWorked : undefined,
            notes: body.notes ? sanitizeString(body.notes) : undefined,
          },
          actorRef
        );
        sendJson(res, 201, { attendance: record });
      } catch (error) {
        sendError(res, 404, 'Not Found', error instanceof Error ? error.message : 'Employé introuvable.');
      }
      return true;
    }
  }

  return false;
}
