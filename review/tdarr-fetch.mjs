/** @param {string} url @param {RequestInit} options @param {Record<string, string | undefined>} env */
export async function fetchTdarr(url,options={},env=process.env){
 const key=env.TDARR_API_KEY?.trim();
 if(!key)return fetch(url,options);

 // A saved or draft URL must not redirect the deployment's credential to another service.
 const server=URL.parse(env.TDARR_URL??'');
 if(!server||!['http:','https:'].includes(server.protocol)||URL.parse(url)?.origin!==server.origin){
  throw Error('Při použití TDARR_API_KEY musí adresa API Tdarru odpovídat TDARR_URL.');
 }
 if(!/^[\x21-\x7e]+$/.test(key))throw Error('TDARR_API_KEY není platná hodnota HTTP hlavičky.');
 const headers=new Headers(options.headers);
 headers.set('x-api-key',key);
 return fetch(url,{...options,headers,redirect:'error'});
}
