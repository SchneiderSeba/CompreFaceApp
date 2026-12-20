const limits = {image:2*1024*1024,csv:256*1024} as const;

export async function readLocalFile(file:File,kind:keyof typeof limits):Promise<string> {
  const valid = kind==='image' ? ['image/jpeg','image/png'].includes(file.type) : /\.csv$/i.test(file.name);
  if (!valid || !file.size || file.size>limits[kind]) {
    throw new Error(kind==='image' ? 'Seleccioná una imagen JPEG o PNG de hasta 2 MiB.'
      : 'Seleccioná un archivo CSV UTF-8 de hasta 256 KiB.');
  }
  const url=await new Promise<string>((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>typeof reader.result==='string' ? resolve(reader.result) : reject(new Error('No se pudo leer el archivo.'));
    reader.onerror=reader.onabort=()=>reject(new Error('No se pudo leer el archivo.'));
    reader.readAsDataURL(file);
  });
  return kind==='csv' ? url.slice(url.indexOf(',')+1) : url;
}
