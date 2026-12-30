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

test('revisa una referencia histórica conservada sin ofrecer borrado de la imagen', async ({page})=>{
  await page.route('**/csrf-token',route=>route.fulfill({json:{csrfToken:'test-token'}}));
  const reference={id:'synthetic-review',employeeId:1,subject:'old-synthetic-subject',imageId:'old-synthetic-image',status:'pending',displacedAt:'2026-12-30T00:00:00Z',reviewedAt:null};
  await page.route('**/api/admin/face-diagnostics?**',route=>route.fulfill({json:result(1)}));
  await page.route('**/api/admin/legacy-face-references?**',route=>route.fulfill({json:{page:1,total:1,references:[reference]}}));
  await page.route('**/api/admin/legacy-face-references/synthetic-review/review',route=>{
    expect(route.request().method()).toBe('POST');
    return route.fulfill({json:{reference:{...reference,status:'linked'}}});
  });
  await openDiagnostics(page);
  await page.getByRole('button',{name:'Ver inventario de referencias'}).click();
  await expect(page.getByText('old-synthetic-image')).toBeVisible();
  await expect(page.getByText('Pendiente de revisión')).toBeVisible();
  await page.getByRole('button',{name:'Revisar referencia'}).click();
  await expect(page.getByText('Aún vinculada localmente')).toBeVisible();
  await expect(page.getByText('Revisión registrada. No se eliminó ninguna imagen.')).toBeVisible();
});
