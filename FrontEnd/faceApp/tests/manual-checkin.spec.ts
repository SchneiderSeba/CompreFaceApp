import { expect,test } from '@playwright/test';

const employee = { id: 21, displayName: 'Persona sintética', employeeCode: 'SYN-21',
  active: true, role: 'employee', checkInCount: 0, lastCheckInAt: null, createdAt: '2026-01-01T10:00:00Z' };

test('recupera la intención manual exacta tras un acuse perdido, navegación, recarga y cambio de cuenta',async({page})=>{
  let actor = 1;
  let active = true;
  const posts: Array<{ key: string; body: { actorId: number; employeeId: number; reason: string } }> = [];
  await page.route('**/api/operational-time-zone', route => route.fulfill({ json: { timeZone: 'UTC' } }));
  await page.route('**/api/auth/me',route=>route.fulfill({json:{user: {id:actor,username:'synthetic-admin',displayName:'Admin de prueba',role:'admin'}}}));
  await page.route('**/csrf-token',route=>route.fulfill({json:{csrfToken:'synthetic'}}));
  await page.route('**/api/employees?**',route=>{
    const params=new URL(route.request().url()).searchParams;
    return route.fulfill({json:{employees: !active && params.get('active')==='true' ? [] : [{...employee,active}],total:1,page:1,pageSize:20}});
  });
  await page.route('**/api/admin/face-diagnostics?**',route=>route.fulfill({json:{page:1,pageSize:20,total:0,operations:[],diagnostics:[]}}));
  await page.route('**/admin/checkins/manual/recoverable',async route=>{
    const request=route.request();
    posts.push({key:request.headers()['idempotency-key'],body:request.postDataJSON()});
    // The first request committed but the client never received its response.
    if(posts.length===1) { active=false; return route.fulfill({status:503,json:{}}); }
    return route.fulfill({status:201,json:{status:'recorded',eventRef:'synthetic-event-'+posts[posts.length-1].key,occurredAt:'2026-01-01T10:00:00Z'}});
  });
  await page.goto('/admin/employees');
  const panel=page.getByRole('region',{name:'Registro sin biometría'});
  const fill=async()=>{
    await panel.getByLabel('Buscar empleado').focus();
    await expect(panel.getByRole('option',{name:'Persona sintética · SYN-21'})).toBeAttached();
    await panel.getByRole('combobox',{name:'Empleado',exact:true}).selectOption('21');
    await panel.getByLabel('Motivo',{exact:true}).fill('Registro alternativo');
    await panel.getByRole('button',{name:'Registrar ingreso manual'}).click();
  };
  await fill();
  await expect(panel.getByText('No se pudo confirmar el ingreso manual.',{exact:false})).toBeVisible();
  await expect(panel.getByLabel('Motivo',{exact:true})).toBeDisabled();
  await expect(panel.getByRole('combobox',{name:'Empleado',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Diagnóstico de sincronización'}).click();
  await page.getByRole('button',{name:'Directorio',exact:true}).click();
  await expect(panel.getByRole('button',{name:'Reintentar el mismo ingreso'})).toBeVisible();
  actor=2;
  await page.reload();
  await expect(panel.getByRole('button',{name:'Registrar ingreso manual'})).toBeDisabled();
  await expect(panel.getByLabel('Motivo',{exact:true})).toHaveValue('');
  await expect(panel.getByText('Ingreso pendiente de confirmación',{exact:false})).toHaveCount(0);
  actor=1;
  await page.reload();
  await expect(panel.getByText('Ingreso pendiente de confirmación',{exact:false})).toBeVisible();
  await expect(panel.getByLabel('Motivo',{exact:true})).toHaveValue('Registro alternativo');
  await panel.getByRole('button',{name:'Reintentar el mismo ingreso'}).click();
  await expect(panel.getByText('Ingreso manual confirmado.')).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0].body).toEqual({actorId:1,employeeId:21,reason:'Registro alternativo'});
  active=true;
  await page.reload();
  await fill();
  await expect(panel.getByText('Ingreso manual confirmado.')).toBeVisible();
  expect(posts).toHaveLength(3);
  expect(posts[2].key).not.toBe(posts[0].key);
});
