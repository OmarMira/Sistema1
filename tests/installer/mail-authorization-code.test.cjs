'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {test}=require('node:test'),{spawnSync}=require('node:child_process');
const project=path.resolve(__dirname,'../..');
const runtimeDir=path.join(project,'installer/windows');
const {readCode}=require(path.join(runtimeDir,'relay-code.cjs'));
const testRoot=path.join(runtimeDir,'.checks');fs.mkdirSync(testRoot,{recursive:true});
const scratch=fs.mkdtempSync(path.join(testRoot,'synthetic-'));
const command=(file,args)=>spawnSync(process.execPath,[(file==='owner.cjs'?path.join(project,'installer/mail-relay',file):path.join(runtimeDir,file)),...args],{encoding:'utf8',windowsHide:true});
const secret=crypto.randomBytes(32).toString('hex');
const key=path.join(scratch,'test-key.txt');fs.writeFileSync(key,secret);
const code=path.join(scratch,'code.txt');
const expires=new Date(Date.now()+3*86400000).toISOString().slice(0,10);
const issueArgs=['--key-file',key,'--installation-id','synthetic-install-01','--expires',expires,'--relay-url','https://script.google.com/macros/s/TEST_DEPLOYMENT_123456/exec','--output',code];
let credential;
test('operator issues individual code and never prints credential',()=>{
 const result=command('owner.cjs',['issue-code',...issueArgs]);
 assert.equal(result.status,0);credential=readCode(code);
 assert.equal(credential.installationId,'synthetic-install-01');
 assert.ok(!result.stdout.includes(credential.token));assert.ok(!result.stdout.includes(secret));
 assert.ok(!fs.readFileSync(code,'utf8').includes(secret));
 assert.notEqual(command('owner.cjs',['issue-code',...issueArgs]).status,0);
});
test('rejects malformed, expiry, mismatched ID, non Google and oversized code',()=>{
 const bad=path.join(scratch,'bad.txt');
 const variants=['invalid','AE1.'+'x'.repeat(5501),...[
 {...credential,expiresAt:'2020-01-01T00:00:00.000Z'},
 {...credential,installationId:'other-installation'},
 {...credential,relayUrl:'https://example.org/macros/s/TEST_DEPLOYMENT_123456/exec'},
 {...credential,token:'invalid'},
 {...credential,extra:1}].map(v=>'AE1.'+Buffer.from(JSON.stringify(v)).toString('base64url'))];
 for(const value of variants){fs.writeFileSync(bad,value);assert.throws(()=>readCode(bad),/Invalid or expired mail authorization/);}
});
test('actual launcher configures separate private data and does not overwrite',()=>{
 const app=path.join(scratch,'app'),data=path.join(scratch,'data');fs.mkdirSync(app);
 const bad=path.join(scratch,'bad.txt');
 const args=['--configure','--app-dir',app,'--data-dir',data,'--relay-code-file'];
 assert.notEqual(command('launcher.cjs',[...args,bad]).status,0);assert.ok(!fs.existsSync(data));
 const r=command('launcher.cjs',[...args,code]);assert.equal(r.status,0,r.stderr);
 assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data,'relay.json'),'utf8')),credential);
 assert.ok(fs.existsSync(path.join(data,'instance.json')));assert.ok(fs.existsSync(path.join(app,'.accountexpress-install.json')));
 assert.ok(!r.stdout.includes(credential.token));assert.ok(!r.stderr.includes(credential.token));
 const original=fs.readFileSync(path.join(data,'relay.json'));assert.notEqual(command('launcher.cjs',[...args,code]).status,0);
 assert.deepEqual(fs.readFileSync(path.join(data,'relay.json')),original);
});
test.after(()=>{const root=fs.realpathSync(testRoot),target=fs.realpathSync(scratch);assert.ok(target.startsWith(root+path.sep+'synthetic-'));fs.rmSync(target,{recursive:true,force:true});});
