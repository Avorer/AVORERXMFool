const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { openDb } = require("./db");
const { createMessageMediaHandler, detect, backfillImageSizes, IMAGE_MAX, VIDEO_MAX } = require("./message-media");
const { imageSize } = require("./image-size");

const ORIGIN = "https://xm.avorerxml.ru";
function mp4() { const b=Buffer.alloc(16); b.writeUInt32BE(16,0); b.write("ftyp",4); b.write("isom",8); return b; }
function mov() { const b=Buffer.alloc(16); b.writeUInt32BE(16,0); b.write("ftyp",4); b.write("qt  ",8); return b; }
test("распознаются поддерживаемые фото и видео по сигнатуре", () => {
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p1sAAAAASUVORK5CYII=","base64");
  assert.equal(detect(png,"image").mime,"image/png");
  assert.equal(detect(mp4(),"video").mime,"video/mp4");
  assert.deepEqual(detect(mov(),"video"),{mime:"video/quicktime",ext:".mov",width:null,height:null});
  assert.throws(()=>detect(Buffer.from("html"),"image"),/Поддерживаются фото/);
  assert.throws(()=>detect(Buffer.from("html"),"video"),/Поддерживаются видео MOV, MP4 и WebM/);
  assert.throws(()=>detect(Buffer.alloc(IMAGE_MAX+1),"image"),/20 МБ/);
  assert.throws(()=>detect(Buffer.alloc(VIDEO_MAX+1),"video"),/90 МБ/);
});
async function setup(t) {
  const db=openDb(":memory:");
  const user=Number(db.prepare("INSERT INTO users(login,password,created_at) VALUES('alice','hash',?)").run(Date.now()).lastInsertRowid);
  const peer=Number(db.prepare("INSERT INTO users(login,password,created_at) VALUES('bob','hash',?)").run(Date.now()).lastInsertRowid);
  const chat=Number(db.prepare("INSERT INTO chats(type) VALUES('dm')").run().lastInsertRowid);
  db.prepare("INSERT INTO members(chat_id,user_id) VALUES(?,?),(?,?)").run(chat,user,chat,peer);
  const token=crypto.randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(crypto.createHash("sha256").update(token).digest("hex"),user,Date.now()+60000);
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"avorerxm-message-media-"));
  const handler=createMessageMediaHandler({db,mediaDir:dir,allowedOrigins:[ORIGIN],resolveSession(value){
    const hash=crypto.createHash("sha256").update(value).digest("hex");
    return db.prepare("SELECT u.id,u.login FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").get(hash,Date.now())||null;
  }});
  const server=http.createServer(async(req,res)=>{if(!await handler(req,res,new URL(req.url,"http://localhost")))res.writeHead(404).end();});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));db.close();await fs.rm(dir,{recursive:true,force:true});});
  const request=(url,options={})=>{const headers={Origin:ORIGIN,...(options.headers||{})};if(options.auth!==false)headers.Authorization="Bearer "+token;return fetch("http://127.0.0.1:"+server.address().port+url,{...options,headers});};
  return {db,user,peer,chat,request,dir};
}
test("загрузка требует вход и сохраняет файл с закрытыми правами",async t=>{
  const {db,user,request}=await setup(t);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p1sAAAAASUVORK5CYII=","base64");
  const noAuth=await request("/media/upload?type=image",{method:"POST",body:png,auth:false});
  assert.equal(noAuth.status,401);
  const uploaded=await request("/media/upload?type=image",{method:"POST",body:png});
  assert.equal(uploaded.status,201);
  const file=await uploaded.json();
  assert.equal(file.ok,true);
  assert.equal(db.prepare("SELECT owner_id FROM media_files WHERE id=?").get(file.mediaId).owner_id,user);
});
test("файл нельзя скачать до привязки к сообщению или вне своего чата",async t=>{
  const {db,user,peer,chat,request}=await setup(t);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p1sAAAAASUVORK5CYII=","base64");
  const uploaded=await request("/media/upload?type=image",{method:"POST",body:png});
  const file=await uploaded.json();
  assert.equal((await request("/media/file/"+file.mediaId)).status,404);
  const message=Number(db.prepare("INSERT INTO messages(chat_id,sender_id,text,created_at) VALUES(?,?,?,?)").run(chat,user,"",Date.now()).lastInsertRowid);
  db.prepare("INSERT INTO message_attachments(message_id,media_id,position,created_at) VALUES(?,?,0,?)").run(message,file.mediaId,Date.now());
  const downloaded=await request("/media/file/"+file.mediaId);
  assert.equal(downloaded.status,200);
  assert.equal(downloaded.headers.get("content-type"),"image/png");
  const preflight=await request("/media/file/"+file.mediaId,{method:"OPTIONS",headers:{"Access-Control-Request-Method":"GET","Access-Control-Request-Headers":"authorization, range"}});
  assert.match(preflight.headers.get("access-control-allow-headers"),/Range/);
  const partial=await request("/media/file/"+file.mediaId,{headers:{Range:"bytes=0-7"}});
  assert.equal(partial.status,206);
  assert.equal((await partial.arrayBuffer()).byteLength,8);
  const accessResponse=await request("/media/file/"+file.mediaId+"/access",{method:"POST"});
  assert.equal(accessResponse.status,200);
  const accessInfo=await accessResponse.json();
  assert.ok(accessInfo.url.indexOf("/media/file/")===0);
  const range=await request(accessInfo.url,{auth:false,headers:{Range:"bytes=0-7"}});
  assert.equal(range.status,206);
  assert.equal(range.headers.get("content-range"),"bytes 0-7/"+png.length);
  assert.equal((await range.arrayBuffer()).byteLength,8);
});

// Минимальный JPEG: SOI, при необходимости EXIF с ориентацией, SOF0 с размером и конец файла.
function jpeg(width,height,orientation){
  const parts=[Buffer.from([0xff,0xd8])];
  if(orientation){
    const tiff=Buffer.alloc(8+2+12+4);
    tiff.write("MM",0);tiff.writeUInt16BE(42,2);tiff.writeUInt32BE(8,4);
    tiff.writeUInt16BE(1,8);tiff.writeUInt16BE(0x0112,10);tiff.writeUInt16BE(3,12);tiff.writeUInt32BE(1,14);tiff.writeUInt16BE(orientation,18);
    const body=Buffer.concat([Buffer.from("Exif\0\0"),tiff]);
    const head=Buffer.from([0xff,0xe1,0,0]);head.writeUInt16BE(body.length+2,2);
    parts.push(head,body);
  }
  const sof=Buffer.alloc(19);sof[0]=0xff;sof[1]=0xc0;sof.writeUInt16BE(17,2);sof[4]=8;sof.writeUInt16BE(height,5);sof.writeUInt16BE(width,7);sof[9]=3;
  parts.push(sof,Buffer.from([0xff,0xd9]));
  return Buffer.concat(parts);
}
test("размеры JPEG и WebP определяются по заголовку, поворот EXIF учитывается",()=>{
  assert.deepEqual(imageSize(jpeg(640,480)),{width:640,height:480});
  assert.deepEqual(imageSize(jpeg(640,480,6)),{width:480,height:640});
  assert.deepEqual(imageSize(jpeg(640,480,1)),{width:640,height:480});
  const webp=Buffer.alloc(40);webp.write("RIFF",0);webp.write("WEBP",8);webp.write("VP8X",12);webp.writeUIntLE(799,24,3);webp.writeUIntLE(599,27,3);
  assert.deepEqual(imageSize(webp),{width:800,height:600});
  assert.equal(imageSize(Buffer.from("not an image")),null);
  assert.deepEqual(detect(jpeg(1200,800),"image"),{mime:"image/jpeg",ext:".jpg",width:1200,height:800});
});
test("фото отдаётся с долгим кэшем и ETag, повторный запрос получает 304",async t=>{
  const {db,user,chat,request}=await setup(t);
  const uploaded=await request("/media/upload?type=image",{method:"POST",body:jpeg(300,200)});
  const file=await uploaded.json();
  assert.deepEqual({...db.prepare("SELECT width,height FROM media_files WHERE id=?").get(file.mediaId)},{width:300,height:200});
  const message=Number(db.prepare("INSERT INTO messages(chat_id,sender_id,text,created_at) VALUES(?,?,?,?)").run(chat,user,"",Date.now()).lastInsertRowid);
  db.prepare("INSERT INTO message_attachments(message_id,media_id,position,created_at) VALUES(?,?,0,?)").run(message,file.mediaId,Date.now());
  const first=await request("/media/file/"+file.mediaId);
  assert.equal(first.status,200);
  assert.match(first.headers.get("cache-control"),/max-age=31536000.*immutable/);
  const etag=first.headers.get("etag");
  assert.ok(etag);
  await first.arrayBuffer();
  const again=await request("/media/file/"+file.mediaId,{headers:{"If-None-Match":etag}});
  assert.equal(again.status,304);
  assert.equal((await again.arrayBuffer()).byteLength,0);
  const other=await request("/media/file/"+file.mediaId,{headers:{"If-None-Match":'"other"'}});
  assert.equal(other.status,200);
  const range=await request("/media/file/"+file.mediaId,{headers:{"If-None-Match":etag,Range:"bytes=0-3"}});
  assert.equal(range.status,206);
  const stranger=await request("/media/file/"+file.mediaId,{auth:false,headers:{"If-None-Match":etag}});
  assert.equal(stranger.status,401);
});
test("размеры старых фото без размеров дописываются в базу",async t=>{
  const {db,user,dir}=await setup(t);
  await fs.mkdir(path.join(dir,"messages"),{recursive:true});
  const add=async(name,data)=>{
    await fs.writeFile(path.join(dir,"messages",name),data);
    return Number(db.prepare(`INSERT INTO media_files(owner_id,storage_key,original_name,media_type,mime_type,size_bytes,sha256,status,created_at,updated_at)
      VALUES(?,?,?,'image','image/jpeg',?,?,'ready',?,?)`).run(user,"messages/"+name,name,data.length,crypto.createHash("sha256").update(data).digest("hex"),Date.now(),Date.now()).lastInsertRowid);
  };
  const good=await add("a.jpg",jpeg(1000,500,8));
  const broken=await add("b.jpg",Buffer.from("not a jpeg at all, but long enough to be read"));
  const missing=Number(db.prepare(`INSERT INTO media_files(owner_id,storage_key,original_name,media_type,mime_type,size_bytes,sha256,status,created_at,updated_at)
      VALUES(?,?,?,'image','image/jpeg',10,?,'ready',?,?)`).run(user,"messages/none.jpg","none.jpg","0".repeat(64),Date.now(),Date.now()).lastInsertRowid);
  assert.equal(await backfillImageSizes({db,mediaDir:dir}),1);
  assert.deepEqual({...db.prepare("SELECT width,height FROM media_files WHERE id=?").get(good)},{width:500,height:1000});
  assert.deepEqual(db.prepare("SELECT width,height FROM media_files WHERE id IN (?,?) ORDER BY id").all(broken,missing).map(r=>({...r})),[{width:null,height:null},{width:null,height:null}]);
  assert.equal(await backfillImageSizes({db,mediaDir:dir}),0);
});
