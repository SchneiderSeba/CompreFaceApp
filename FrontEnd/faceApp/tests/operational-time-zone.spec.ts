import {expect,test} from '@playwright/test';

test.use({timezoneId:'America/Los_Angeles',locale:'en-US',permissions:['camera'],launchOptions:{
  executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']
}});
const first = '2026-10-25T00:30:00Z';
const second = '2026-10-25T01:30:00Z';
const spring = '2026-03-29T01:10:00Z';
const firstLocal = '25/10/2026, 01:30 GMT+1';
const secondLocal = '25/10/2026, 01:30 GMT+0';
const springLocal = '29/03/2026, 02:10 GMT+1';
const employee = {id:21,displayName:'Persona zona sintética',employeeCode:'ZONE-21',role:'employee',
  active:true,comprefaceImageId:null,comprefaceSubject:null,createdAt:spring,updatedAt:second,lastCheckInAt:first,checkInCount:2};

test('reportes, directorio, ficha, auditoría y terminal usan la zona de sede pese a la zona del navegador',async({page})=>{
  await page.route('**/api/auth/me', route=>route.fulfill({json:{user:{id:1,username:'synthetic-admin',displayName:'Admin de prueba',role:'admin'}}}));
  await page.route('**/api/operational-time-zone',route=>route.fulfill({json:{timeZone:'Europe/Dublin'}}));
  await page.route('**/api/employees?**',route=>route.fulfill({json:{employees:[employee],total:1,page:1,pageSize:20}}));
  await page.route('**/api/employees/21',route=>route.fulfill({json:{employee}}));
  await page.route('**/api/admin/audit-log?**',route=>route.fulfill({json:{audit:[{
    id:1,action:'employee.check_in_voided',createdAt:second,actor:{id:1,displayName:'Admin de prueba'},details:{eventId:11,checkedInAt:first}
  }],currentCursor:'v1.21.1.0',nextCursor:null}}));
  await page.route('**/api/admin/reports?**',route=>route.fulfill({json:{
    employeeActivity:[{employeeId:21,displayName:employee.displayName,employeeCode:employee.employeeCode,count:2,lastCheckInAt:second}],
    report:{firstEntries:1,lateCheckIns:0,withCheckIn:1,withoutCheckIn:0,eligibleEmployees:1,checkIns:2,workdayStart:'09:00',
      period:{from:'2026-10-19',to:'2026-10-25',type:'week',timeZone:'Europe/Dublin',asOf:'2026-10-25T12:00:00Z'},chart:[{day:'2026-10-25',count:2}]},
    checkIns:{page:1,pageSize:20,total:2,items:[first,second].map((checkedInAt,index)=>({id:index+11,checkedInAt,method:'manual',similarity:null,
      detectionProbability:null,employeeId:21,displayName:employee.displayName,employeeCode:employee.employeeCode}))}
  }}));
  await page.route('**/admin/kiosks',route=>route.fulfill({json:[{id:'one-synthetic-terminal',label:'Terminal de prueba',status:'bound',
    sessionExpiresAt:second,lastUsedAt:first,revokedAt:null,pairingExpiresAt:null,createdAt:spring}]}));

  await page.goto('/admin/charts');
  await expect(page.getByRole('region',{name:'Filtros de asistencia'})).toContainText('Europe/Dublin');
  expect(await page.evaluate(()=>Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/Los_Angeles');
  await expect(page.locator('.recent-list')).toContainText(firstLocal);
  await expect(page.locator('.recent-list')).toContainText(secondLocal);
  await page.locator('.activity-chart').getByRole('button',{name:/Persona zona sintética/}).click();
  const modal=page.getByRole('dialog',{name:employee.displayName});
  await expect(modal).toContainText('Zona horaria de sede: Europe/Dublin');
  await expect(modal).toContainText(firstLocal);
  await expect(modal).toContainText(secondLocal);
  await expect(modal).toContainText(springLocal);
  await modal.getByRole('button',{name:'Ver historial de cambios'}).click();
  await expect(modal.getByRole('region',{name:'Historial de cambios'})).toContainText(firstLocal);
  await expect(modal.getByRole('region',{name:'Historial de cambios'})).toContainText(secondLocal);
  await modal.getByRole('button',{name:'Cerrar',exact:true}).click();
  await page.getByRole('navigation',{name:'Administración'}).getByRole('button',{name:/Empleados/}).click();
  const directory=page.getByRole('region',{name:'Directorio de empleados'});
  await expect(page.getByText('Zona horaria de sede: Europe/Dublin',{exact:true})).toBeVisible();
  await expect(directory).toContainText(firstLocal);
  await expect(directory).toContainText(springLocal);
  await directory.getByRole('button',{name:employee.displayName}).click();
  await expect(modal).toContainText(firstLocal);
  await modal.getByRole('button',{name:'Cerrar',exact:true}).click();
  await page.getByRole('navigation',{name:'Administración'}).getByRole('button',{name:/Terminales/}).click();
  const row=page.getByRole('row').filter({hasText:'Terminal de prueba'});
  await expect(row).toContainText(/25\/10\/2026, 01:30:00 \(?GMT\+1\)?/);
  await expect(row).toContainText(/25\/10\/2026, 01:30:00 \(?GMT\+0\)?/);
});

test('la zona no confirmada muestra UTC provisional y permite reintentar sin inventar una zona local',async({page})=>{
  let count=0;
  await page.route('**/api/auth/me',route=>route.fulfill({json:{user:{id:1,username:'synthetic-admin',displayName:'Admin de prueba',role:'admin'}}}));
  await page.route('**/api/operational-time-zone',route=>route.fulfill(++count===1 ? {status:503,json:{}} : {json:{timeZone:'Europe/Dublin'}}));
  await page.route('**/api/employees?**',route=>route.fulfill({json:{employees:[employee],total:1,page:1,pageSize:20}}));
  await page.goto('/admin/employees');
  const directory=page.getByRole('region',{name:'Directorio de empleados'});
  await expect(page.getByText('UTC provisional · zona horaria de sede sin confirmar')).toBeVisible();
  await expect(directory).toContainText('25/10/2026, 00:30 GMT+0');
  await page.getByRole('button',{name:'Reintentar zona horaria'}).click();
  await expect(page.getByText('Zona horaria de sede: Europe/Dublin',{exact:true})).toBeVisible();
  await expect(directory).toContainText(firstLocal);
  await expect(directory).not.toContainText('25/10/2026, 00:30 GMT+0');
});

test.describe('bienvenida con cámara sintética',()=>{
  test('la confirmación de asistencia usa la misma zona de sede',async({page})=>{
    await page.route('**/api/auth/me',route=>route.fulfill({status:401,json:{}}));
    await page.route('**/api/operational-time-zone',route=>route.fulfill({json:{timeZone:'Europe/Dublin'}}));
    await page.route('**/csrf-token',route=>route.fulfill({json:{csrfToken:'synthetic'}}));
    await page.route('**/kiosk/session',route=>route.fulfill({json:{active:true}}));
    await page.route('**/recognize-face',route=>route.fulfill({json:{
      status:'accepted',firstName:'Prueba',eventRef:'synthetic',occurredAt:first
    }}));
    await page.goto('/');
    await page.getByRole('button',{name:'Registrar ingreso',exact:true}).click();
    await expect(page.getByText('¡Hola, Prueba!')).toBeVisible();
    await expect(page.locator('.welcome-time time')).toHaveText(/25\/10\/2026, 01:30:00 \(?GMT\+1\)?/);
    await expect(page.getByText('Zona horaria de sede: Europe/Dublin',{exact:true})).toBeVisible();
  });
});
