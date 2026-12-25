import { expect, test } from '@playwright/test';

test('estados confirmados y renovación de código en administración de terminales', async ({ page }) => {
  const expiresAt = new Date(Date.now() + 600_000).toISOString();
  const common = { createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null, pairingExpiresAt: null, sessionExpiresAt: null };
  let kiosks = [
    { ...common, id: 'expired', label: 'Sesión antigua', status: 'expired', lastUsedAt: '2026-01-01T10:00:00Z', sessionExpiresAt: '2026-02-01T10:00:00Z' },
    { ...common, id: 'expired-code', label: 'Código vencido', status: 'expired', pairingExpiresAt: '2026-01-01T10:00:00Z' },
    { ...common, id: 'active', label: 'Tablet activa', status: 'bound', sessionExpiresAt: expiresAt },
    { ...common, id: 'revoked', label: 'Tablet revocada', status: 'revoked', revokedAt: '2026-01-01T10:00:00Z' },
  ];
  let failing = false;
  await page.route('**/api/operational-time-zone', route => route.fulfill({ json: { timeZone: 'UTC' } }));
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: { id: 1, username: 'admin-prueba', displayName: 'Admin de prueba', role: 'admin' } } }));
  await page.route('**/csrf-token', route => route.fulfill({ json: { csrfToken: 'test-token' } }));
  await page.route('**/admin/kiosks', route => route.fulfill(failing ? { status: 503, json: {} } : { json: kiosks }));
  await page.route('**/admin/kiosks/expired/reissue', async route => {
    expect(route.request().method()).toBe('POST');
    kiosks = kiosks.map(kiosk => kiosk.id === 'expired' ? { ...kiosk, status: 'pending', sessionExpiresAt: null, pairingExpiresAt: expiresAt } : kiosk);
    await route.fulfill({ status: 201, json: { id: 'expired', label: 'Sesión antigua', expiresAt, pairingCode: 'test-pairing-code' } });
  });
  await page.goto('/admin/terminals');
  const row = page.getByRole('row').filter({ hasText: 'Sesión antigua' });
  await expect(row.getByRole('cell', { name: 'Vencida', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Código vencido' }).getByRole('cell', { name: 'Vencida', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Tablet activa' }).getByRole('cell', { name: 'Vinculada' })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Tablet activa' }).getByRole('button', { name: 'Renovar código' })).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: 'Tablet revocada' }).getByRole('button', { name: 'Revocar' })).toBeDisabled();
  page.once('dialog', dialog => dialog.accept());
  await row.getByRole('button', { name: 'Renovar código' }).click();
  await expect(page.getByText('test-pairing-code')).toBeVisible();
  await expect(row.getByRole('cell', { name: 'Pendiente de uso' })).toBeVisible();
  kiosks = kiosks.map(kiosk => kiosk.id === 'expired' ? { ...kiosk, status: 'bound', pairingExpiresAt: null, sessionExpiresAt: expiresAt } : kiosk);
  await page.getByRole('button', { name: 'Actualizar estados' }).click();
  await expect(row.getByRole('cell', { name: 'Vinculada' })).toBeVisible();
  await expect(page.getByText('test-pairing-code')).toHaveCount(0);
  failing = true;
  await page.getByRole('button', { name: 'Actualizar estados' }).click();
  await expect(page.getByRole('alert')).toContainText('última consulta confirmada');
  await expect(row.getByRole('button', { name: 'Revocar' })).toBeDisabled();
});
