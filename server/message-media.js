// Загрузка и выдача вложений сообщений. Файлы хранятся вне репозитория.
const fs = require("node:fs/promises");
const streamFs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { imageSize } = require("./image-size");
const { FILE_MAX, cleanName, mimeOf, dispositionOf } = require("./file-types");

const IMAGE_MAX = 20 * 1024 * 1024;
const VIDEO_MAX = 90 * 1024 * 1024;
const FILES_DIR = "files";
class MessageMediaError extends Error {
  constructor(message, status = 400, code = "media_error") {
    super(message); this.status = status; this.code = code;
  }
}
function detect(buffer, kind) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new MessageMediaError("Файл пустой.");
  if (kind === "image") {
    if (buffer.length > IMAGE_MAX) throw new MessageMediaError("Фото должно быть не больше 20 МБ.", 413, "invalid_size");
    if (buffer.length >= 24 && buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && buffer.toString("ascii",12,16)==="IHDR") {
      const width=buffer.readUInt32BE(16), height=buffer.readUInt32BE(20);
      if (!width || !height || width>12000 || height>12000 || width*height>40000000) throw new MessageMediaError("Некорректные размеры фото.");
      return {mime:"image/png",ext:".png",width,height};
    }
    if (buffer.length>4 && buffer[0]===255 && buffer[1]===216) { const size=imageSize(buffer); return {mime:"image/jpeg",ext:".jpg",width:size?size.width:null,height:size?size.height:null}; }
    if (buffer.length>=30 && buffer.toString("ascii",0,4)==="RIFF" && buffer.toString("ascii",8,12)==="WEBP") { const size=imageSize(buffer); return {mime:"image/webp",ext:".webp",width:size?size.width:null,height:size?size.height:null}; }
    throw new MessageMediaError("Поддерживаются фото JPEG, PNG и WebP.",415,"unsupported_format");
  }
  if (kind === "video") {
    if (buffer.length > VIDEO_MAX) throw new MessageMediaError("Видео должно быть не больше 90 МБ.", 413, "invalid_size");
    // Apple QuickTime MOV: ISO-BMFF ftyp box с major brand "qt  ". Проверяем до общего MP4,
    // поскольку MOV использует ту же структуру контейнера, но другой MIME-тип.
    if (buffer.length>=12 && buffer.toString("ascii",4,8)==="ftyp" && buffer.toString("ascii",8,12)==="qt  ") return {mime:"video/quicktime",ext:".mov",width:null,height:null};
    if (buffer.length>=12 && buffer.toString("ascii",4,8)==="ftyp") return {mime:"video/mp4",ext:".mp4",width:null,height:null};
    if (buffer.length>=4 && buffer[0]===0x1a && buffer[1]===0x45 && buffer[2]===0xdf && buffer[3]===0xa3) return {mime:"video/webm",ext:".webm",width:null,height:null};
    throw new MessageMediaError("Поддерживаются видео MOV, MP4 и WebM.",415,"unsupported_format");
  }
  throw new MessageMediaError("Неизвестный тип файла.");
}
function json(res,status,data,headers={}) {
  res.writeHead(status,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff",...headers});
  res.end(JSON.stringify(data));
}
function createMessageMediaHandler({db,mediaDir,allowedOrigins=[],resolveSession}) {
  const sql=q=>db.prepare(q);
  const accessSecret=crypto.randomBytes(32);
  const accessTtl=10*60*1000;
  function issueAccess(id,userId) {
    const expires=Date.now()+accessTtl;
    const payload=id+":"+userId+":"+expires;
    const signature=crypto.createHmac("sha256",accessSecret).update(payload).digest("base64url");
    return {token:userId+"."+expires+"."+signature,expiresAt:expires};
  }
  function verifyAccess(token,id) {
    if(typeof token!=="string" || token.length>160) return null;
    const parts=token.split(".");
    if(parts.length!==3 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[2])) return null;
    const userId=Number(parts[0]), expires=Number(parts[1]);
    if(!Number.isSafeInteger(userId) || userId<1 || !Number.isSafeInteger(expires) || expires<=Date.now()) return null;
    const expected=crypto.createHmac("sha256",accessSecret).update(id+":"+userId+":"+expires).digest();
    const actual=Buffer.from(parts[2],"base64url");
    if(actual.length!==expected.length || !crypto.timingSafeEqual(actual,expected)) return null;
    return {userId,expiresAt:expires};
  }
  // Любой файл или документ: пишем потоком на диск (не держим в памяти), считаем sha256, имя храним отдельно, на диске — случайный ключ с расширением .bin
  async function uploadFile(req,res,url,user,cors) {
    const name=cleanName(url.searchParams.get("name")||"");
    const declared=Number(req.headers["content-length"]||0);
    if(declared>FILE_MAX){json(res,413,{ok:false,code:"invalid_size",error:"Файл должен быть не больше 100 МБ."},cors);req.resume();return;}
    const dir=path.resolve(mediaDir,FILES_DIR), key=crypto.randomBytes(32).toString("hex")+".bin", file=path.join(dir,key);
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const hash=crypto.createHash("sha256");
    let total=0, tooBig=false;
    const out=streamFs.createWriteStream(file,{flags:"wx",mode:0o600});
    try {
      await new Promise((resolve,reject)=>{
        out.on("error",reject);out.on("finish",resolve);req.on("error",reject);req.on("aborted",()=>reject(new Error("aborted")));
        req.on("data",chunk=>{
          total+=chunk.length;
          if(total>FILE_MAX){tooBig=true;req.unpipe(out);out.destroy();resolve();return;}
          hash.update(chunk);
        });
        req.pipe(out);
      });
    } catch(e) { out.destroy(); await fs.unlink(file).catch(()=>{}); throw e; }
    if(tooBig){req.resume();await fs.unlink(file).catch(()=>{});json(res,413,{ok:false,code:"invalid_size",error:"Файл должен быть не больше 100 МБ."},cors);return;}
    if(!total){await fs.unlink(file).catch(()=>{});json(res,400,{ok:false,code:"media_error",error:"Файл пустой."},cors);return;}
    const mime=mimeOf(name), now=Date.now();
    try {
      const result=sql(`INSERT INTO media_files
        (owner_id,storage_key,original_name,media_type,mime_type,size_bytes,sha256,width,height,status,created_at,updated_at)
        VALUES (?,?,?,'file',?,?,?,NULL,NULL,'ready',?,?)`).run(user.id,FILES_DIR+"/"+key,name,mime,total,hash.digest("hex"),now,now);
      json(res,201,{ok:true,mediaId:Number(result.lastInsertRowid),mediaType:"file",mimeType:mime,sizeBytes:total,name},cors);
    } catch(e){await fs.unlink(file).catch(()=>{});throw e;}
  }
  return async function handle(req,res,url) {
    const upload=url.pathname==="/media/upload";
    const match=/^\/media\/file\/(\d+)$/.exec(url.pathname);
    const accessMatch=/^\/media\/file\/(\d+)\/access$/.exec(url.pathname);
    if (!upload && !match && !accessMatch) return false;
    const origin=req.headers.origin||"", cors={};
    if(origin && allowedOrigins.includes(origin)){cors["Access-Control-Allow-Origin"]=origin;cors["Access-Control-Allow-Methods"]="GET, HEAD, POST, OPTIONS";cors["Access-Control-Allow-Headers"]="Authorization, Content-Type, Range";cors.Vary="Origin";}
    else if(origin){json(res,403,{ok:false,code:"origin_forbidden",error:"Источник запроса запрещён."});return true;}
    if(req.method==="OPTIONS"){res.writeHead(204,cors);res.end();return true;}
    const bearer=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization||"");
    const user=bearer?resolveSession(bearer[1]):null;
    const access=match && req.method==="GET" ? verifyAccess(url.searchParams.get("access"),Number(match[1])) : null;
    if(!user && !access){json(res,401,{ok:false,code:"auth",error:"Нужно войти."},cors);return true;}
    const userId=user?user.id:access.userId;
    if(!mediaDir){json(res,503,{ok:false,code:"media_storage_unavailable",error:"Хранилище медиафайлов не настроено."},cors);return true;}
    try {
      if(accessMatch && req.method==="POST") {
        if(!user){json(res,401,{ok:false,code:"auth",error:"Нужно войти."},cors);return true;}
        const id=Number(accessMatch[1]);
        const allowed=sql("SELECT 1 FROM media_files f JOIN message_attachments a ON a.media_id=f.id JOIN messages m ON m.id=a.message_id JOIN members mb ON mb.chat_id=m.chat_id WHERE f.id=? AND f.status='ready' AND mb.user_id=?").get(id,userId);
        if(!allowed){json(res,404,{ok:false,code:"not_found",error:"Файл не найден."},cors);return true;}
        const issued=issueAccess(id,user.id);
        json(res,200,{ok:true,url:"/media/file/"+id+"?access="+encodeURIComponent(issued.token),expiresAt:issued.expiresAt},cors);
        return true;
      }
      if(upload && req.method==="POST") {
        const kind=url.searchParams.get("type");
        if(kind==="file") { await uploadFile(req,res,url,user,cors); return true; }
        if(kind!=="image" && kind!=="video"){json(res,400,{ok:false,error:"Укажи тип image, video или file."},cors);return true;}
        const limit=kind==="image"?IMAGE_MAX:VIDEO_MAX, declared=Number(req.headers["content-length"]||0);
        if(declared>limit){json(res,413,{ok:false,code:"invalid_size",error:"Файл превышает допустимый размер."},cors);req.resume();return true;}
        const chunks=[];let total=0;
        for await(const chunk of req){total+=chunk.length;if(total>limit){json(res,413,{ok:false,code:"invalid_size",error:"Файл превышает допустимый размер."},cors);return true;}chunks.push(chunk);}
        const data=Buffer.concat(chunks), info=detect(data,kind), key=crypto.randomBytes(32).toString("hex")+info.ext;
        const dir=path.resolve(mediaDir,"messages"), file=path.join(dir,key), now=Date.now();
        await fs.mkdir(dir,{recursive:true,mode:0o700});
        await fs.writeFile(file,data,{flag:"wx",mode:0o600});
        try {
          const result=sql(`INSERT INTO media_files
            (owner_id,storage_key,original_name,media_type,mime_type,size_bytes,sha256,width,height,status,created_at,updated_at)
            VALUES (?,?,?,?,?,?,?,?,?,'ready',?,?)`).run(user.id,"messages/"+key,"file"+info.ext,kind,info.mime,data.length,crypto.createHash("sha256").update(data).digest("hex"),info.width,info.height,now,now);
          json(res,201,{ok:true,mediaId:Number(result.lastInsertRowid),mediaType:kind,mimeType:info.mime,sizeBytes:data.length},cors);
        } catch(e){await fs.unlink(file).catch(()=>{});throw e;}
        return true;
      }
      if(match && (req.method==="GET"||req.method==="HEAD")) {
        const id=Number(match[1]);
        const row=sql(`SELECT f.storage_key,f.mime_type,f.size_bytes,f.sha256,f.media_type,f.original_name
          FROM media_files f JOIN message_attachments a ON a.media_id=f.id
          JOIN messages m ON m.id=a.message_id JOIN members mb ON mb.chat_id=m.chat_id
          WHERE f.id=? AND f.status='ready' AND mb.user_id=?`).get(id,userId);
        if(!row){json(res,404,{ok:false,code:"not_found",error:"Файл не найден."},cors);return true;}
        const file=path.resolve(mediaDir,row.storage_key), root=path.resolve(mediaDir)+path.sep;
        if(!file.startsWith(root)){json(res,404,{ok:false,code:"not_found",error:"Файл не найден."},cors);return true;}
        const stat=await fs.stat(file);
        // id вложения не переиспользуется (AUTOINCREMENT), а содержимое не меняется: браузер может хранить файл долго
        const etag='"'+row.sha256+'"';
        const headers={"Content-Type":row.mime_type,"Accept-Ranges":"bytes","Cache-Control":"private, max-age=31536000, immutable","ETag":etag,"X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; sandbox",...cors}
        if(row.media_type==="file") headers["Content-Disposition"]=dispositionOf(row.original_name||"file");   // файлы только скачиваются, браузер их не открывает
        if(!req.headers.range && (req.headers["if-none-match"]||"").split(",").some(tag=>tag.trim()===etag||tag.trim()==="W/"+etag)){res.writeHead(304,{...headers});res.end();return true;}
        let start=0,end=stat.size-1,status=200;
        const range=req.headers.range;
        if(range) {
          const parsed=/^bytes=(\d*)-(\d*)$/.exec(range);
          if(!parsed || (!parsed[1] && !parsed[2])) {
            json(res,416,{ok:false,code:"invalid_range",error:"Некорректный диапазон."},{...cors,"Content-Range":"bytes */"+stat.size});return true;
          }
          if(!parsed[1]) {
            const suffix=Number(parsed[2]);
            if(!suffix){json(res,416,{ok:false,code:"invalid_range",error:"Некорректный диапазон."},{...cors,"Content-Range":"bytes */"+stat.size});return true;}
            start=Math.max(0,stat.size-suffix);
          } else {
            start=Number(parsed[1]);
            end=parsed[2]?Math.min(Number(parsed[2]),stat.size-1):stat.size-1;
          }
          if(start>=stat.size || end<start) {
            json(res,416,{ok:false,code:"invalid_range",error:"Диапазон вне файла."},{...cors,"Content-Range":"bytes */"+stat.size});return true;
          }
          status=206;headers["Content-Range"]="bytes "+start+"-"+end+"/"+stat.size;
        }
        headers["Content-Length"]=end-start+1;
        res.writeHead(status,headers);
        if(req.method==="HEAD"){res.end();return true;}
        await new Promise((resolve,reject)=>{
          const input=streamFs.createReadStream(file,{start,end});
          input.on("error",reject);res.on("close",resolve);res.on("finish",resolve);input.pipe(res);
        });
        return true;
      }
      json(res,405,{ok:false,code:"method_not_allowed",error:"Метод не поддерживается."},{...cors,Allow:upload?"POST, OPTIONS":"GET, HEAD, OPTIONS"});return true;
    } catch(e) {
      if(e instanceof MessageMediaError) json(res,e.status,{ok:false,code:e.code,error:e.message},cors);
      else {console.error("Ошибка вложения:",e);json(res,500,{ok:false,error:"Не удалось обработать файл."},cors);}
      return true;
    }
  };
}
// Размеры для фото, загруженных до того, как сервер научился их определять (JPEG и WebP): читаем начало файла и записываем в базу.
// Клиент берёт размеры из вложения и не запрашивает ради них кусок файла.
async function backfillImageSizes({db,mediaDir,batch=100}) {
  if(!mediaDir) return 0;
  const root=path.resolve(mediaDir)+path.sep;
  let lastId=0,updated=0;
  for(;;) {
    const rows=db.prepare("SELECT id,storage_key FROM media_files WHERE media_type='image' AND status='ready' AND (width IS NULL OR height IS NULL) AND id>? ORDER BY id LIMIT ?").all(lastId,batch);
    if(!rows.length) return updated;
    for(const row of rows) {
      lastId=row.id;
      const file=path.resolve(mediaDir,row.storage_key);
      if(!file.startsWith(root)) continue;
      let handle=null;
      try {
        handle=await fs.open(file,"r");
        const buffer=Buffer.alloc(262144);
        const {bytesRead}=await handle.read(buffer,0,buffer.length,0);
        const size=imageSize(buffer.subarray(0,bytesRead));
        if(size) { db.prepare("UPDATE media_files SET width=?,height=?,updated_at=? WHERE id=?").run(size.width,size.height,Date.now(),row.id); updated++; }
      } catch(e) { /* файла нет или он повреждён: пропускаем */ }
      finally { if(handle) await handle.close().catch(()=>{}); }
    }
    await new Promise(resolve=>setImmediate(resolve));
  }
}
module.exports={IMAGE_MAX,VIDEO_MAX,FILE_MAX,MessageMediaError,detect,createMessageMediaHandler,backfillImageSizes};
