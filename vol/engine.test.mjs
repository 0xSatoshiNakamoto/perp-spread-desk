import * as E from './engine.js';
import fs from 'node:fs';
// Reads the seed data that ships in the repo, so the reference values below stay checkable.
const load=t=>JSON.parse(fs.readFileSync(new URL(`./data/${t}.json`, import.meta.url),'utf8'));
const bars=t=>load(t).rows.map(r=>({d:r[0],o:r[1],h:r[2],l:r[3],c:r[4]}));
const pc=v=>isFinite(v)?(v*100).toFixed(2)+'%':'  n/a ';
let fails=0;
function near(label,got,want,tol){ const ok=Math.abs(got-want)<=tol;
  if(!ok){fails++;console.log('  FAIL',label,'got',got,'want',want);} return ok; }

console.log('=== estimators vs python reference ===');
const REF={ // from ref.py
 SLV:{60:[48.68,49.45,23.95,23.90,23.95,47.55],250:[67.32,67.22,38.08,38.99,40.01,65.71]},
 BB :{60:[74.79,74.54,63.00,60.97,59.42,71.09],250:[67.07,67.18,60.03,59.71,59.32,68.62]},
 TSLA:{60:[56.68,56.22,37.29,37.37,37.56,53.20]},
 COIN:{60:[72.81,73.81,58.25,58.76,58.60,76.67]},
 GLD:{60:[27.31,27.40,13.99,13.82,13.83,26.05]}};
const NAMES=['Close-to-close','Zero-mean','Parkinson','Garman-Klass','Rogers-Satchell','Yang-Zhang'];
for(const t of Object.keys(REF)){
  const S=E.derive(bars(t));
  for(const w of Object.keys(REF[t])){
    const e=E.estimators(S,+w);
    const got=NAMES.map(n=>e[n]*100);
    const ok=NAMES.every((n,i)=>near(`${t} w${w} ${n}`,got[i],REF[t][w][i],0.02));
    console.log(` ${t.padEnd(5)} w=${String(w).padEnd(4)} ${got.map(v=>pc(v/100)).join(' ')} ${ok?'OK':'<-- MISMATCH'}`);
  }
}
console.log('\n=== EWMA / k ===');
for(const t of ['SLV','GLD','TSLA','COIN','BB']){
  const S=E.derive(bars(t)); const w=E.ewma(S,0.94);
  console.log(` ${t.padEnd(5)} EWMA ${pc(w.sigma)}  k@60 ${E.estimators(S,60)._k.toFixed(4)}`);
}
near('EWMA SLV',E.ewma(E.derive(bars('SLV')),0.94).sigma*100,56.90,0.02);
near('EWMA BB', E.ewma(E.derive(bars('BB')),0.94).sigma*100,72.04,0.02);

console.log('\n=== GARCH(1,1) vs python reference ===');
const GREF={SLV:[0.0607,0.9353,57.09,52.16],GLD:[0.1030,0.8810,31.61,22.19],
            TSLA:[0.0244,0.9607,61.92,59.50],COIN:[0.0804,0.8431,89.51,86.27],
            BB:[0.0440,0.8992,64.27,59.36]};
for(const t of Object.keys(GREF)){
  const g=E.fitGarch(E.derive(bars(t)));
  console.log(` ${t.padEnd(5)} a=${g.alpha.toFixed(4)} b=${g.beta.toFixed(4)} a+b=${g.persist.toFixed(4)}`+
    ` hl=${g.halflife.toFixed(1)}d next=${pc(g.sigmaNext)} LR=${pc(g.sigmaLR)}`+
    `  term 21/63/126/252: ${[21,63,126,252].map(h=>pc(E.garchAvgSigma(g,h))).join(' ')}`);
  near(t+' alpha',g.alpha,GREF[t][0],0.004);
  near(t+' beta', g.beta, GREF[t][1],0.004);
  near(t+' signext',g.sigmaNext*100,GREF[t][2],0.30);
  near(t+' sigLR', g.sigmaLR*100, GREF[t][3],0.60);
}

console.log('\n=== Black-Scholes & Greeks sanity ===');
const p=E.bsPrice(100,100,0.25,0.04,0,0.40,true);
near('BS atm call',p,8.433319,1e-4); console.log(' BS(100,100,.25,4%,40%) =',p.toFixed(6),'(python 8.433319)');
// put-call parity
const c=E.bsPrice(100,110,0.5,0.04,0.02,0.35,true), pu=E.bsPrice(100,110,0.5,0.04,0.02,0.35,false);
near('parity',c-pu,100*Math.exp(-0.02*0.5)-110*Math.exp(-0.04*0.5),1e-9);
console.log(' parity C-P =',(c-pu).toFixed(10),'vs',(100*Math.exp(-0.01)-110*Math.exp(-0.02)).toFixed(10));
// greeks vs finite differences
const g=E.greeks(100,105,0.3,0.04,0.01,0.45,true), h=1e-5;
const fd=(f,x)=>(f(x+h)-f(x-h))/(2*h);
const dD=fd(s=>E.bsPrice(s,105,0.3,0.04,0.01,0.45,true),100);
const dV=fd(v=>E.bsPrice(100,105,0.3,0.04,0.01,v,true),0.45);
const dT=-fd(t=>E.bsPrice(100,105,t,0.04,0.01,0.45,true),0.3);
const dR=fd(r=>E.bsPrice(100,105,0.3,r,0.01,0.45,true),0.04);
const dG=fd(s=>E.greeks(s,105,0.3,0.04,0.01,0.45,true).delta,100);
console.log(' delta',g.delta.toFixed(6),'fd',dD.toFixed(6)); near('delta',g.delta,dD,1e-5);
console.log(' gamma',g.gamma.toFixed(6),'fd',dG.toFixed(6)); near('gamma',g.gamma,dG,1e-5);
console.log(' vega ',g.vega.toFixed(5),'fd',dV.toFixed(5));  near('vega',g.vega,dV,1e-3);
console.log(' thetaY',g.thetaY.toFixed(5),'fd',dT.toFixed(5));near('theta',g.thetaY,dT,1e-3);
console.log(' rho  ',g.rho.toFixed(5),'fd',dR.toFixed(5));   near('rho',g.rho,dR,1e-3);
const dVanna=fd(v=>E.greeks(100,105,0.3,0.04,0.01,v,true).delta,0.45);
console.log(' vanna',g.vanna.toFixed(6),'fd',dVanna.toFixed(6)); near('vanna',g.vanna,dVanna,1e-4);
const dVolga=fd(v=>E.greeks(100,105,0.3,0.04,0.01,v,true).vega,0.45);
console.log(' volga',g.volga.toFixed(4),'fd',dVolga.toFixed(4)); near('volga',g.volga,dVolga,1e-2);

console.log('\n=== implied vol round-trip ===');
for(const K of [70,90,100,110,140]) for(const s of [0.15,0.45,1.2]){
  const px=E.bsPrice(100,K,0.4,0.03,0.01,s,true);
  const iv=E.impliedVol(100,K,0.4,0.03,0.01,px,true);
  near(`iv K${K} s${s}`,iv,s,1e-6);
}
console.log(' all round-trips within 1e-6');

console.log('\n=== Gram-Charlier ===');
near('GC zero-moments = BS',E.gramCharlierPrice(100,100,0.25,0.04,0,0.40,0,0,true),p,1e-12);
console.log(' GC(g1=0,g2=0) - BS =',(E.gramCharlierPrice(100,100,0.25,0.04,0,0.40,0,0,true)-p).toExponential(2));
const gc=E.gramCharlierPrice(100,110,0.25,0.04,0,0.40,-0.3,0.5,true);
const gp=E.gramCharlierPrice(100,110,0.25,0.04,0,0.40,-0.3,0.5,false);
near('GC parity',gc-gp,100-110*Math.exp(-0.01),1e-9);
console.log(' GC parity diff =',Math.abs((gc-gp)-(100-110*Math.exp(-0.01))).toExponential(2));

console.log('\n=== anchored smile (SLV, 63d, term sigma 50%) ===');
{
  const S=E.derive(bars('SLV')), dg=E.diagnostics(S,E.ewma(S,0.94).path);
  console.log(` measured daily skew ${dg.skew.toFixed(2)}  excess kurtosis ${dg.exKurt.toFixed(2)}`+
              `  standardized ${dg.exKurtStd.toFixed(2)}`);
  const sm=E.smile(39.32,63/252,63,0.04,0,0.50,dg.skew,dg.exKurt,[28,32,36,39.32,43,47,52]);
  for(const s of sm) console.log(`  K ${String(s.K).padStart(6)}  k=${s.logMoneyness.toFixed(3).padStart(7)}  px ${s.price.toFixed(4).padStart(8)}  iv ${pc(s.iv)}`);
  const atm=E.smile(39.32,63/252,63,0.04,0,0.50,dg.skew,dg.exKurt,[39.32*Math.exp(0.04*63/252)])[0];
  console.log('  ATM-forward iv =',pc(atm.iv),'(anchored target 50.00%)');
  near('anchor',atm.iv*100,50,0.05);
  // monotonicity + convexity in strike (no static arbitrage)
  const Ks=[]; for(let k=20;k<=70;k+=0.5) Ks.push(k);
  const sm2=E.smile(39.32,63/252,63,0.04,0,0.50,dg.skew,dg.exKurt,Ks);
  let monoBad=0,convBad=0;
  for(let i=1;i<sm2.length;i++) if(sm2[i].price>sm2[i-1].price+1e-9) monoBad++;
  for(let i=1;i<sm2.length-1;i++) if(sm2[i-1].price-2*sm2[i].price+sm2[i+1].price< -1e-7) convBad++;
  console.log(`  arbitrage checks over K∈[20,70]: monotonicity violations ${monoBad}, convexity violations ${convBad}`);
  if(monoBad||convBad) fails++;
}

console.log('\n=== clocks ===');
console.log(' ',JSON.stringify(E.timeToExpiry('2026-12-14','2027-03-19','calendar')));
console.log(' ',JSON.stringify(E.timeToExpiry('2026-12-14','2027-03-19','trading')));
console.log(' ',JSON.stringify(E.timeToExpiry('2026-12-14','2027-03-19','voltime',['2027-01-28'])));

console.log(fails?`\n*** ${fails} FAILURES ***`:'\n*** ALL CHECKS PASSED ***');

if(fails) process.exitCode = 1;
