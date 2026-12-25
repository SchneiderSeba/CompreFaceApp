import { expect, test, type Page } from '@playwright/test';

async function openDiagnostics(page: Page) {
  await page.route('**/api/operational-time-zone', route => route.fulfill({ json: { timeZone: 'UTC' } }));
  await page.route('**/api/auth/me', route => route.fulfill({
    json: { user: { id: 1, username: 'admin-prueba', displayName: 'Admin de prueba', role: 'admin' } },
  }));
  await page.route('**/api/employees?**', route => route.fulfill({
    json: { employees: [], total: 0, page: 1, pageSize: 20 },
  }));
  await page.goto('/admin/employees');
  await page.getByRole('button', { name: 'Diagnóstico de sincronización' }).click();
}

const result = (page: number) => ({
  page, pageSize: 20, total: 21, operations: [],
  diagnostics: [{
    employee: { id: page, displayName: `Empleado de prueba ${page}` },
    subject: null, imageId: null, synchronization: 'pending',
  }],
});

test('la página confirmada permanece visible mientras falla la siguiente y se puede reintentar', async ({ page }) => {
  let attempts = 0;
  let sendFailure!: () => void;
  const failNow = new Promise<void>(resolve => { sendFailure = resolve; });
  await page.route('**/api/admin/face-diagnostics?**', async route => {
    const requested = Number(new URL(route.request().url()).searchParams.get('page'));
    if (requested === 2 && ++attempts === 1) {
      await failNow;
      await route.fulfill({ status: 503, json: {} });
    } else await route.fulfill({ json: result(requested) });
  });

  await openDiagnostics(page);
  await expect(page.getByText('Página 1 de 2')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Empleado de prueba 1' })).toBeVisible();

  await page.getByRole('button', { name: 'Siguiente' }).click();
  try {
    await expect(page.getByText('Cargando página 2…')).toBeVisible();
    await expect(page.getByText('Página 1 de 2')).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Empleado de prueba 1' })).toBeVisible();
  } finally { sendFailure(); }

  await expect(page.getByRole('alert')).toContainText('Página 2: No se pudo cargar el diagnóstico.');
  await expect(page.getByText('Página 1 de 2')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Empleado de prueba 1' })).toBeVisible();
  await page.getByRole('button', { name: 'Reintentar página 2' }).click();

  await expect(page.getByText('Página 2 de 2')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Empleado de prueba 2' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Empleado de prueba 1' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(attempts).toBe(2);
});

test('la primera carga fallida no muestra una página confirmada', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/admin/face-diagnostics?**', route => {
    const requested = Number(new URL(route.request().url()).searchParams.get('page'));
    return ++attempts === 1
      ? route.fulfill({ status: 503, json: {} })
      : route.fulfill({ json: result(requested) });
  });

  await openDiagnostics(page);
  await expect(page.getByRole('alert')).toContainText('Página 1: No se pudo cargar el diagnóstico.');
  await expect(page.getByText('Página 1 de 2')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reintentar página 1' }).click();
  await expect(page.getByText('Página 1 de 2')).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Empleado de prueba 1' })).toBeVisible();
});
