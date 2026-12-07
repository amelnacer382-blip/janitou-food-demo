import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { handleRequest } from '../src/router.js';
import { janitouStore } from '../src/services/store.js';

async function startServer(): Promise<{ base: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res);
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => resolve());
  await promise;
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => server.close(),
  };
}

async function loginStaff(base: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

function isoToday(): string {
  const now = new Date();
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

test('Phase 1/2/3 completion — J-2/J-1 purchasing, HR module, imports/exports & external webhooks', async (t) => {
  const { base, close } = await startServer();
  const prevMsgSecret = process.env.MESSAGING_WEBHOOK_SECRET;
  const prevPaySecret = process.env.PAYMENT_GATEWAY_SECRET;

  t.after(() => {
    close();
    if (prevMsgSecret === undefined) delete process.env.MESSAGING_WEBHOOK_SECRET;
    else process.env.MESSAGING_WEBHOOK_SECRET = prevMsgSecret;
    if (prevPaySecret === undefined) delete process.env.PAYMENT_GATEWAY_SECRET;
    else process.env.PAYMENT_GATEWAY_SECRET = prevPaySecret;
    janitouStore.resetToDefaults();
  });

  const adminToken = await loginStaff(base, 'admin@janitou.dz', 'Admin@2026');
  const chefToken = await loginStaff(base, 'chef@janitou.dz', 'Chef@2026');
  const today = isoToday();

  // 1. Two-phase procurement (J-2 non-perishable vs J-1 fresh)
  {
    const schedRes = await fetch(`${base}/api/v1/purchasing/schedule?date=${today}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(schedRes.status, 200);
    const sched = (await schedRes.json()) as {
      productionDate: string;
      jMinus2NonPerishable: Array<{ storageType: string; purchasePhase: string }>;
      jMinus1Fresh: Array<{ storageType: string; purchasePhase: string }>;
    };
    assert.equal(sched.productionDate, today);
    assert.ok(sched.jMinus2NonPerishable.every((r) => r.purchasePhase === 'J-2_NON_PERISHABLE'));
    assert.ok(sched.jMinus1Fresh.every((r) => r.purchasePhase === 'J-1_FRESH'));

    // Force deficit on both a non-perishable (ing-3, sup-3) and a fresh (ing-1, sup-2) ingredient
    janitouStore.updateIngredientStock('ing-1', 0.1);
    janitouStore.updateIngredientStock('ing-3', 0.01);
    const poRes = await fetch(`${base}/api/v1/production/auto-purchase-orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: today }),
    });
    assert.equal(poRes.status, 201);
    const poBody = (await poRes.json()) as {
      purchaseOrders: Array<{ purchasePhase?: string; expectedDeliveryDate?: string }>;
    };
    assert.ok(poBody.purchaseOrders.some((p) => p.purchasePhase === 'J-1_FRESH'));
    assert.ok(poBody.purchaseOrders.some((p) => p.purchasePhase === 'J-2_NON_PERISHABLE'));
    assert.ok(poBody.purchaseOrders.every((p) => Boolean(p.expectedDeliveryDate)));
  }

  // 2. HR / Atelier module (shifts, attendance, summary & RBAC)
  {
    const shiftRes = await fetch(`${base}/api/v1/hr/shifts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chefToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        staffId: 'staff-chef',
        date: today,
        station: 'CHAUD',
        startTime: '04:00',
        endTime: '12:00',
        notes: 'Service matin',
      }),
    });
    assert.equal(shiftRes.status, 201);
    const { shift } = (await shiftRes.json()) as { shift: { id: string; status: string } };
    assert.equal(shift.status, 'SCHEDULED');

    const patchShift = await fetch(`${base}/api/v1/hr/shifts/${shift.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${chefToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'IN_PROGRESS' }),
    });
    assert.equal(patchShift.status, 200);

    const attRes = await fetch(`${base}/api/v1/hr/attendance`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${chefToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        staffId: 'staff-chef',
        date: today,
        status: 'PRESENT',
        checkInAt: '03:55',
        hoursWorked: 8,
      }),
    });
    assert.equal(attRes.status, 201);

    const summaryRes = await fetch(`${base}/api/v1/hr/summary?date=${today}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(summaryRes.status, 200);
    const { summary } = (await summaryRes.json()) as {
      summary: { scheduledShifts: number; presentCount: number; shiftsByStation: Record<string, number> };
    };
    assert.equal(summary.scheduledShifts, 1);
    assert.equal(summary.presentCount, 1);
    assert.equal(summary.shiftsByStation.CHAUD, 1);
  }

  // 3. DOC-26 & Phase 3: Bulk imports, Excel export, printable invoice, ERP export & webhooks
  {
    const impCust = await fetch(`${base}/api/v1/customers/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: [
          { contactName: 'Import Un', phone: '0551 00 11 22', deliveryAddress: '10 Rue Import, Alger' },
          { contactName: 'Bad', phone: '12', deliveryAddress: 'x' },
        ],
      }),
    });
    assert.equal(impCust.status, 200);
    const impCustBody = (await impCust.json()) as { imported: number; skipped: number };
    assert.equal(impCustBody.imported, 1);
    assert.equal(impCustBody.skipped, 1);

    const impIng = await fetch(`${base}/api/v1/ingredients/import`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rows: [
          { name: 'Pois Chiches Secs', unit: 'KG', currentStock: 50, unitCost: 280, storageType: 'NON_PERISHABLE' },
        ],
      }),
    });
    assert.equal(impIng.status, 200);
    const impIngBody = (await impIng.json()) as { imported: number };
    assert.equal(impIngBody.imported, 1);

    const xlsRes = await fetch(`${base}/api/v1/reports/custom-builder/excel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(xlsRes.status, 200);
    assert.ok(xlsRes.headers.get('content-type')?.includes('application/vnd.ms-excel'));
    const xlsText = await xlsRes.text();
    assert.ok(xlsText.includes('<Workbook'));

    const firstInv = janitouStore.getInvoices()[0];
    assert.ok(firstInv);
    const printInvRes = await fetch(`${base}/api/v1/accounting/invoices/${firstInv.id}/printable`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(printInvRes.status, 200);
    const printHtml = await printInvRes.text();
    assert.ok(printHtml.includes(firstInv.invoiceNumber));

    const erpRes = await fetch(`${base}/api/v1/integrations/erp/export`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(erpRes.status, 200);
    const erp = (await erpRes.json()) as { invoices: unknown[]; ledgerIntegrity: { isValid: boolean } };
    assert.ok(Array.isArray(erp.invoices));
    assert.equal(erp.ledgerIntegrity.isValid, true);

    // Messaging receipt webhook
    janitouStore.outboundMessages.push({
      id: 'msg-webhook-test',
      channel: 'WHATSAPP',
      to: '0555 00 11 22',
      body: 'Test',
      status: 'QUEUED',
      attempts: 1,
      createdAt: new Date().toISOString(),
    });
    process.env.MESSAGING_WEBHOOK_SECRET = 'wh-secret-2026';
    const badHook = await fetch(`${base}/api/v1/webhooks/messaging`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'msg-webhook-test', status: 'DELIVERED' }),
    });
    assert.equal(badHook.status, 401);

    const okHook = await fetch(`${base}/api/v1/webhooks/messaging`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'wh-secret-2026' },
      body: JSON.stringify({ messageId: 'msg-webhook-test', status: 'DELIVERED' }),
    });
    assert.equal(okHook.status, 200);
    assert.equal(janitouStore.outboundMessages.find((m) => m.id === 'msg-webhook-test')?.status, 'SENT');

    // Electronic payment gateway callback
    process.env.PAYMENT_GATEWAY_SECRET = 'pay-secret-2026';
    const payHook = await fetch(`${base}/api/v1/webhooks/payment-gateway`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-gateway-secret': 'pay-secret-2026' },
      body: JSON.stringify({
        customerId: 'cust-1',
        amount: 2500,
        transactionRef: 'CIB-998877',
        status: 'SUCCEEDED',
      }),
    });
    assert.equal(payHook.status, 201);

    // 4. HR staff endpoint, closedDates blocking on POST /api/v1/orders & dashboard UI coverage
    const hrStaffRes = await fetch(`${base}/api/v1/hr/staff`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(hrStaffRes.status, 200);
    const hrStaffBody = (await hrStaffRes.json()) as { staff: Array<{ id: string }> };
    assert.ok(hrStaffBody.staff.length >= 3);

    const closedDate = '2026-12-31';
    const settingsRes = await fetch(`${base}/api/v1/simple/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ closedDates: [closedDate] }),
    });
    assert.equal(settingsRes.status, 200);

    const closedOrderRes = await fetch(`${base}/api/v1/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerId: 'cust-1',
        deliveryDate: closedDate,
        serviceTime: 'LUNCH',
        items: [{ recipeId: 'rec-1', portions: 2 }],
      }),
    });
    assert.equal(closedOrderRes.status, 409);
    assert.deepEqual(janitouStore.generateOrdersFromSubscriptions(closedDate), []);

    const dashRes = await fetch(`${base}/`);
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    for (const marker of [
      '/hr/shifts',
      '/purchasing/schedule',
      '/customers/import',
      '/ingredients/import',
      '/reports/custom-builder/excel',
      '/delivery/vehicles',
      '/transfer',
      '/production/workshops',
      '/production/work-orders',
      '/system/backups',
      '/system/restore',
      'READ_ONLY',
    ]) {
      assert.ok(dashHtml.includes(marker), `Dashboard UI missing ${marker}`);
    }
  }
});
