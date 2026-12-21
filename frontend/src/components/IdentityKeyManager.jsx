import React,{useState} from 'react';
import {unlockContributorKey,importEncryptedKeyBackup,exportEncryptedKeyBackup,rotateContributorKey,revokeContributorKey,publicKeyToDidKey} from '../lib/identity';
export default function IdentityKeyManager({username='demo-contributor',token='',apiUrl=''}){
 const [passphrase,setPassphrase]=useState(''),[identity,setIdentity]=useState(null),[status,setStatus]=useState(''),[busy,setBusy]=useState(false),[file,setFile]=useState(null);
 async function run(fn){setBusy(true);setStatus('');try{await fn();}catch(e){setStatus(e.message);}finally{setBusy(false);}}
 const button={padding:'8px 12px',borderRadius:6,border:'1px solid rgba(0,242,254,.35)',background:'rgba(0,242,254,.08)',color:'#00f2fe',cursor:'pointer'};
 return <section style={{background:'rgba(255,255,255,.03)',border:'1px solid rgba(0,242,254,.2)',borderRadius:12,padding:20,marginBottom:24}}>
  <h3 style={{marginTop:0,color:'#00f2fe'}}>Secure identity key management · DID-02</h3>
  <p style={{color:'#9ca3af',fontSize:13}}>Your passphrase encrypts your private key in this browser. It is never sent to Kinetic. Store an encrypted backup safely; if both your passphrase and backup are lost, the key cannot be recovered.</p>
  <label htmlFor='vault-passphrase' style={{display:'block',fontSize:13,marginBottom:6}}>Vault / backup passphrase (12+ characters)</label>
  <input id='vault-passphrase' type='password' autoComplete='new-password' value={passphrase} onChange={e=>setPassphrase(e.target.value)} style={{width:'100%',boxSizing:'border-box',padding:10,borderRadius:6,marginBottom:12}}/>
  <div style={{display:'flex',flexWrap:'wrap',gap:8}}>
   <button style={button} disabled={busy||passphrase.length<12} onClick={()=>run(async()=>{setIdentity(await unlockContributorKey(username,passphrase));setStatus('Key vault unlocked.');})}>Unlock / create vault</button>
   <button style={button} disabled={busy||!identity} onClick={()=>run(async()=>{await exportEncryptedKeyBackup(username,passphrase);setStatus('Encrypted backup exported.');})}>Export encrypted backup</button>
   <button style={button} disabled={busy||!identity||!token} onClick={()=>run(async()=>{const r=await rotateContributorKey(username,passphrase,token,apiUrl);setIdentity(await unlockContributorKey(username,passphrase));setStatus('Key rotated. New DID: '+r.did);})}>Rotate key</button>
   <button style={button} disabled={busy||!identity||!token} onClick={()=>run(async()=>{await revokeContributorKey(username,passphrase,token,apiUrl);setIdentity(null);setStatus('Active DID key revoked.');})}>Revoke key</button>
  </div>
  <div style={{marginTop:12}}><label style={{fontSize:13}}>Recover from encrypted backup </label><input type='file' accept='.json,application/json' onChange={e=>setFile(e.target.files?.[0]||null)}/> <button style={button} disabled={busy||!file||passphrase.length<12} onClick={()=>run(async()=>{setIdentity(await importEncryptedKeyBackup(file,username,passphrase));setStatus('Encrypted backup restored locally.');})}>Restore backup</button></div>
  {identity&&<p style={{color:'#10b981',fontSize:12,overflowWrap:'anywhere'}}>Unlocked DID: {publicKeyToDidKey(identity.publicKey)}</p>}
  {status&&<p role='status' style={{color:'#d1d5db',fontSize:13}}>{status}</p>}
 </section>;
}
