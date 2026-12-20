export const formatDateTime=(value:string|null)=>value ? new Date(
  /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : value.replace(' ','T')+'Z'
).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}) : 'Sin registros';

