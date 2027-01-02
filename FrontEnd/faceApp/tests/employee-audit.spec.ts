import {expect,test} from '@playwright/test';

const happened='2026-12-01T12:00:00Z';
const employee = {id:21,displayName:'Empleado auditoría sintética',employeeCode:'AUDIT-21',role:'employee',
  active:true,comprefaceImageId:null,comprefaceSubject:null,createdAt:happened,updatedAt:happened,lastCheckInAt:null,checkInCount:0};
const audit = (first:number,last:number) => Array.from({length:first-last+1},(_,i)=>({
  id:first-i,action:'employee.updated',createdAt:happened,actor:null,details:{reason:`Evento ${first-i}`}
}));

test('audit next, previous, retry and refresh use anchored cursors rather than offset pages',async({page})=>{
  await page.route('**/api/auth/me', route=>route.fulfill({json:{user:{id:1,username:'synthetic-admin',displayName:'Admin de prueba',role:'admin'}}}));
  await page.route('**/api/operational-time-zone',route=>route.fulfill({json:{timeZone:'Europe/Dublin'}}));
  await page.route('**/api/employees?**',route=>route.fulfill({json:{employees:[employee],total:1,page:1,pageSize:20}}));
  await page.route('**/api/employees/21',route=>route.fulfill({json:{employee}}));
  let inserted=false;
  let secondFailed=false;
  const requests:string[]=[];
  await page.route('**/api/admin/audit-log?**',route=>{
    const params=new URL(route.request().url()).searchParams;
    expect(params.get('employeeId')).toBe('21');
    expect(params.has('page')).toBe(false);
    const cursor=params.get('cursor') ?? '';
    requests.push(cursor);
    if(cursor==='v1.21.100.51' && !secondFailed){
      secondFailed=true;
      return route.fulfill({status:503,json:{}});
    }
    if(cursor==='v1.21.100.51'){
      return route.fulfill({json:{audit:audit(50,1),currentCursor:cursor,nextCursor:null}});
    }
    if(cursor==='v1.21.100.0' || (!cursor && !inserted)){
      return route.fulfill({json:{audit:audit(100,51),currentCursor:'v1.21.100.0',nextCursor:'v1.21.100.51'}});
    }
    return route.fulfill({json:{audit:audit(160,111),currentCursor:'v1.21.160.0',nextCursor:'v1.21.160.111'}});
  });
  await page.goto('/admin/employees');
  await page.getByRole('region',{name:'Directorio de empleados'}).getByRole('button',{name:employee.displayName}).click();
  const modal=page.getByRole('dialog',{name:employee.displayName});
  await modal.getByRole('button',{name:'Ver historial de cambios'}).click();
  const history=modal.getByRole('region',{name:'Historial de cambios'});
  await expect(history.getByText('Motivo: Evento 100',{exact:true})).toBeVisible();
  expect(await history.locator('li').count()).toBe(50);
  inserted=true;
  await history.getByRole('button',{name:'Siguientes'}).click();
  await expect(history.getByRole('alert')).toBeVisible();
  await history.getByRole('button',{name:'Reintentar'}).click();
  await expect(history.getByText('Motivo: Evento 50',{exact:true})).toBeVisible();
  await expect(history.getByRole('button',{name:'Siguientes'})).toBeDisabled();
  await expect(history.getByText('Motivo: Evento 51',{exact:true})).toHaveCount(0);
  await history.getByRole('button',{name:'Anteriores'}).click();
  await expect(history.getByText('Motivo: Evento 100',{exact:true})).toBeVisible();
  await expect(history.getByText('Motivo: Evento 160',{exact:true})).toHaveCount(0);
  await history.getByRole('button',{name:'Actualizar historial'}).click();
  await expect(history.getByText('Motivo: Evento 160',{exact:true})).toBeVisible();
  await expect(history.getByRole('button',{name:'Anteriores'})).toBeDisabled();
  expect(requests).toEqual(['','v1.21.100.51','v1.21.100.51','v1.21.100.0','']);
});
