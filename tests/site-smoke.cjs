const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');
const root = path.join(__dirname, '..', 'public');
const artifacts = path.join(__dirname, 'artifacts'); fs.mkdirSync(artifacts, {recursive:true});
const mime={'.html':'text/html','.css':'text/css','.js':'application/javascript','.jpg':'image/jpeg','.jpeg':'image/jpeg','.ico':'image/x-icon','.xml':'application/xml'};
const server=http.createServer((req,res)=>{
 const url=new URL(req.url,'http://localhost'); let p=path.join(root,decodeURIComponent(url.pathname));
 if(url.pathname.endsWith('/')) p=path.join(p,'index.html');
 try{let body=fs.readFileSync(p);res.writeHead(200,{'Content-Type':mime[path.extname(p)]||'application/octet-stream'});res.end(body)}catch{res.writeHead(404);res.end('Not found')}
});
const paths=['/','/demos/','/demos/sav-adventure/','/demos/shorescore/','/services/','/about/','/contact/','/updates/',...fs.readdirSync(path.join(root,'services')).filter(x=>x.endsWith('.html')&&x!=='index.html').map(x=>'/services/'+x)];
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE_PATH||undefined,headless:true}); const errors=[];
for(const width of [390,768,1440]){
 const page=await browser.newPage({viewport:{width,height:900}});page.on('pageerror',e=>errors.push(e.message));
 for(const route of paths){
  const response=await page.goto(origin+route);assert.equal(response.status(),200,route);
  await page.locator('img').evaluateAll(imgs=>{for(const img of imgs)img.loading='eager'});
  await page.waitForFunction(()=>Array.from(document.images).every(i=>i.complete));
  const result=await page.evaluate(()=>({overflow:document.documentElement.scrollWidth>window.innerWidth+1,images:Array.from(document.images).filter(x=>!x.naturalWidth).map(x=>x.src),heads:document.querySelectorAll('h1').length,terminalPeriods:document.body.innerText.match(/\.(?=\s|$)/g)||[],twitterLinks:[...document.querySelectorAll('a[href]')].filter(a=>/twitter\.com|\/tweets\.html|x\.com\//i.test(a.href)).length,links:[...document.querySelectorAll('a[href]')].map(a=>a.getAttribute('href')).filter(x=>x.startsWith('/')&&!x.startsWith('//'))}));
  if(result.overflow||result.images.length||result.heads!==1||result.terminalPeriods.length||result.twitterLinks)errors.push({route,width,...result});
  for(const link of result.links){const target=link.split('#')[0];const p=path.join(root,target.endsWith('/')?target+'index.html':target);if(!fs.existsSync(p))errors.push({route,link})}
  if(width===1440 && ['/','/demos/','/contact/','/updates/','/services/mobileappdev.html','/services/appmanagement.html','/demos/shorescore/'].includes(route))await page.screenshot({path:path.join(artifacts,'desktop-'+(route.split('/').filter(Boolean).join('-')||'home').replace('.html','')+'.png'),fullPage:true});
  if(width===390 && route==='/')await page.screenshot({path:path.join(artifacts,'mobile-home.png'),fullPage:true});
 }
 await page.close();
}
const page=await browser.newPage({viewport:{width:1280,height:900}});let requests=0,mode=200,body;await page.route('https://us-west1-vvscodeweb-c0453.cloudfunctions.net/contactForm',async route=>{let req=route.request();if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:{'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type'}});requests++;body=req.postDataJSON();await route.fulfill({status:mode,headers:{'Access-Control-Allow-Origin':origin,'Content-Type':'application/json'},body:JSON.stringify({ok:mode===200})});});
await page.goto(origin+'/contact/');await page.locator('#submitBtn').click();assert.equal(requests,0);await page.locator('#name').fill(' Test Person ');await page.locator('#email').fill('test@example.com');await page.locator('#subject').fill('Test inquiry');await page.locator('#message').fill('Sample message (mock only).');await page.locator('#submitBtn').click();await page.getByText('Your message has been received',{exact:false}).waitFor();assert.equal(requests,1);assert.equal(body.name,'Test Person');assert.equal(await page.locator('#name').inputValue(),'');
for(const m of [429,500]){mode=m;await page.locator('#name').fill('Test Person');await page.locator('#email').fill('test@example.com');await page.locator('#subject').fill('Test inquiry');await page.locator('#message').fill('Sample message (mock only).');await page.locator('#submitBtn').click();await page.locator('[data-state=error]').waitFor();assert.equal(await page.locator('#message').inputValue(),'Sample message (mock only).');assert.equal(await page.locator('#submitBtn').isEnabled(),true)}
assert.equal(requests,3);console.log(JSON.stringify({routes:paths.length,viewportChecks:paths.length*3,formChecks:['empty rejected','success confirmed and reset','trimmed data','429 handled','500 handled and input retained'],errors},null,2));await browser.close();server.close();if(errors.length)process.exitCode=1;})().catch(e=>{console.error(e);server.close();process.exit(1)});
