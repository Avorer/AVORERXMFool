const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { openDb } = require("./db");
const { createMessageMediaHandler, detect, IMAGE_MAX, VIDEO_MAX } = require("./message-media");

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
  return {db,user,peer,chat,request};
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
