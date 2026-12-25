import { expect, test, type Page } from '@playwright/test';

test.use({
  permissions: ['camera'],
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

async function startKiosk(page: Page) {
  let sessionStatus = 200;
  let recognitionCalls = 0;
  let sessionCalls = 0;
  let holdRecognition: Promise<void> | null = null;
  let recognitionRelease: (() => void) | null = null;
  let disconnectStatus = 204;
  await page.route('**/api/operational-time-zone', route => route.fulfill({ json: { timeZone: 'UTC' } }));
  await page.route('**/api/auth/me', route => route.fulfill({ status: 401, json: {} }));
  await page.route('**/csrf-token', route => route.fulfill({ json: { csrfToken: 'test-csrf' } }));
  await page.route('**/kiosk/session', route => {
    if (route.request().method() === 'DELETE') {
      if (disconnectStatus === 204) sessionStatus = 401;
      return route.fulfill({ status: disconnectStatus });
    }
    sessionCalls++;
    return route.fulfill({ status: sessionStatus, json: sessionStatus === 200 ? { active: true } : {} });
  });
  await page.route('**/recognize-face', async route => {
    recognitionCalls++;
    if (holdRecognition) {
      await holdRecognition;
      // The browser may already have canceled the request. Simulate a late success.
      await route.fulfill({ json: { status: 'accepted', firstName: 'Prueba', occurredAt: '2026-01-01T10:00:00Z', eventRef: 'synthetic' } }).catch(() => {});
    } else await route.fulfill({ status: 503, json: {} });
  });
  await page.goto('/');
  const capture = page.getByRole('button', { name: 'Registrar ingreso', exact: true });
  await expect(capture).toBeEnabled();
  const track = await page.locator('video').evaluateHandle(video => (video.srcObject as MediaStream).getVideoTracks()[0]);
  return { capture, track, status: (value: number) => { sessionStatus = value; }, calls: () => recognitionCalls, sessionCalls: () => sessionCalls,
    hold: () => { holdRecognition = new Promise(resolve => { recognitionRelease = resolve; }); },
    release: () => recognitionRelease?.(), disconnect: (value: number) => { disconnectStatus = value; } };
}

test('la revocación periódica detiene la cámara aunque nadie pulse fichar', async ({ page }) => {
  const kiosk = await startKiosk(page);
  kiosk.status(401);
  await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('video')).toHaveCount(0);
  expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
  expect(kiosk.calls()).toBe(0);
});

test('la comprobación previa impide enviar una foto si la terminal ya venció', async ({ page }) => {
  const kiosk = await startKiosk(page);
  kiosk.status(401);
  await kiosk.capture.click();
  await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible();
  expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
  expect(kiosk.calls()).toBe(0);
});

test('un fallo de consulta cierra cámara y descarta el reintento; recuperar foco exige confirmación', async ({ page }) => {
  const kiosk = await startKiosk(page);
  await kiosk.capture.click();
  await expect(page.getByRole('button', { name: 'Reintentar el mismo envío' })).toBeVisible();
  expect(kiosk.calls()).toBe(1);
  kiosk.status(503);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('button', { name: 'Reintentar conexión' })).toBeVisible();
  expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
  kiosk.status(200);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(kiosk.capture).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Reintentar el mismo envío' })).toHaveCount(0);
  expect(kiosk.calls()).toBe(1);
});

test('perder conexión cierra la cámara y reconectar consulta al servidor', async ({ page, context }) => {
  const kiosk = await startKiosk(page);
  await context.setOffline(true);
  await expect(page.getByRole('button', { name: 'Reintentar conexión' })).toBeVisible();
  expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
  kiosk.status(401);
  const oldCalls = kiosk.sessionCalls();
  await context.setOffline(false);
  await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible();
  expect(kiosk.sessionCalls()).toBeGreaterThan(oldCalls);
  expect(kiosk.calls()).toBe(0);
});

test('revocar durante el envío cancela el intento e ignora una respuesta tardía', async ({ page }) => {
  const kiosk = await startKiosk(page);
  kiosk.hold();
  try {
    await kiosk.capture.click();
    await expect.poll(kiosk.calls).toBe(1);
    kiosk.status(401);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible();
    expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
    kiosk.release();
    // A delayed accepted response cannot open the welcome view.
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible();
  } finally { kiosk.release(); }
});

test('una desvinculación no confirmada mantiene cerrada la cámara hasta reintentar', async ({ page }) => {
  const kiosk = await startKiosk(page);
  kiosk.disconnect(503);
  await page.getByRole('button', { name: 'Desvincular esta terminal' }).click();
  const retry = page.getByRole('button', { name: 'Reintentar desvinculación' });
  await expect(retry).toBeVisible();
  expect(await kiosk.track.evaluate(track => track.readyState)).toBe('ended');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(retry).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
  kiosk.disconnect(204);
  await retry.click();
  await expect(page.getByRole('button', { name: 'Vincular terminal' })).toBeVisible();
});
