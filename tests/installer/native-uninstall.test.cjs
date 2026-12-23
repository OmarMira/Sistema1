'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process'),{test}=require('node:test');
const runtimeDir=path.resolve(__dirname,'../../installer/windows');const testRoot=path.join(runtimeDir,'.checks');fs.mkdirSync(testRoot,{recursive:true});
const scratch=fs.mkdtempSync(path.join(testRoot,'uninstall-synthetic-'));
const app=path.join(scratch,'app'),data=path.join(scratch,'data');fs.mkdirSync(app);
const exec=(...args)=>spawnSync(process.execPath,[path.join(runtimeDir,'launcher.cjs'),...args,'--app-dir',app],{encoding:'utf8',windowsHide:true});
const fingerprint=(file)=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
test('registered native uninstall is per-user, and deletes only the exact application marker beyond managed files',()=>{
 const text=fs.readFileSync(path.join(runtimeDir,'setup.iss'),'latin1');
 assert.match(text,/^CreateUninstallRegKey=yes\r?$/m);assert.match(text,/^PrivilegesRequired=lowest\r?$/m);assert.match(text,/^Uninstallable=yes\r?$/m);
 const block=text.split('[UninstallDelete]')[1].split('[Code]')[0].split(/\r?\n/).filter(line=>line.trim().length&&!line.trim().startsWith(';'));
 assert.deepEqual(block,['Type: files; Name: "{app}\\.accountexpress-install.json"']);
 assert.match(text,/function InitializeUninstall\(\): Boolean;[\s\S]*?--stop[\s\S]*?ExitCode = 0/);
});
test('owned stop leaves private data untouched and refuses an unauthenticated runtime',()=>{
 const c=exec('--configure','--data-dir',data);assert.equal(c.status,0,c.stderr);
 const instance=path.join(data,'instance.json'), sample=path.join(data,'test-record.csv'),lock=path.join(data,'runtime.lock');
 fs.writeFileSync(sample,'fecha,importe\n2025-01-01,1234\n');const before=[fingerprint(instance),fingerprint(sample)];
 const ok=exec('--stop');assert.equal(ok.status,0,ok.stderr);assert.match(ok.stdout,/dataPreserved/);
 fs.writeFileSync(lock,'synthetic-unowned-lock');const fail=exec('--stop');assert.notEqual(fail.status,0);assert.match(fail.stderr,/Cannot authenticate the owned runtime/);assert.equal(fs.readFileSync(lock,'utf8'),'synthetic-unowned-lock');
 assert.deepEqual([fingerprint(instance),fingerprint(sample)],before);
});
test.after(()=>{const root=fs.realpathSync(testRoot),target=fs.realpathSync(scratch);assert.ok(target.startsWith(root+path.sep+'uninstall-synthetic-'));fs.rmSync(target,{recursive:true,force:true});});

test('uninstall prunes only empty owned cache directories, never follows reparse points',()=>{
 const text=fs.readFileSync(path.join(runtimeDir,'setup.iss'),'latin1');
 const tail=text.split('procedure RemoveEmptyCacheDirectories')[1];
 assert.ok(tail.includes('RemoveDir(Dir)'));
 assert.ok(tail.includes('Info.Attributes and $400 = 0'));
 assert.ok(tail.includes("RemoveEmptyCacheDirectories(ModulesDir + '\\.cache')"));
 assert.ok(tail.includes('PlainDirectory(AppDir) and PlainDirectory(ModulesDir)'));
 assert.ok(tail.includes('CurUninstallStep <> usPostUninstall'));
 assert.doesNotMatch(tail,/\b(?:DelTree|DeleteFile|DeleteFiles)\s*\(/i);
 assert.doesNotMatch(tail,/data-dir|DataPage|DataDir/i);
});
